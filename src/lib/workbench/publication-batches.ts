import {createHash} from 'node:crypto';
import {query} from '../db';
import {requireOwner} from './auth';
import {ensureWorkbenchSchema} from './schema';
import {WorkbenchError} from './errors';
import {createRecord,getRecord,updateRecord} from './records';
import {canonical} from './idempotency-canonical';
import {assertNewWechatTheme,assertWechatContentPreserved,freezeVariant,preparePublication,publicationPlatform,wechatFormatGuard} from './publishing';
import {formatPlatform} from '../platform-format';
import {zonedInput,zonedInputToUTC} from './zoned-time';
import {validateXRender} from './x-render-server';
import {assertXRenderImportReview} from './x-render-review';
import {captureWechatMedia} from './wechat-media-guard';
import type {Actor,RecordData,WBRecord} from './types';

const digest=(v:unknown)=>createHash('sha256').update(canonical(v)).digest('hex');
const text=(v:unknown)=>typeof v==='string'?v:'';
const id=(v:unknown):v is string=>typeof v==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/.test(v);
const actions=['manual','draft','publish','schedule'] as const;
type BatchRow={rowId:string;projectId:string;projectRevision:number;variantId:string;variantRevision:number;accountId:string;accountRevision:number;accountName:string;platform:string;action:string;scheduledAt:string|null;scheduleTimezone:string|null;scheduleLocalTime:string|null;scheduleInputProvided:boolean;scheduleDisambiguation?:string;connectorId:string;connectorRevision:number;snapshot:RecordData;snapshotHash:string;wechatFormatGuard?:unknown;wechatMediaGuard?:unknown;wechatMediaStatus?:string;issues:unknown[];status:string;taskId:string;taskStatus?:string;message?:string};
const rowsOf=(batch:WBRecord):BatchRow[]=>Array.isArray(batch.data.rows)?batch.data.rows as BatchRow[]:[];
function view(batch:WBRecord){return {id:batch.id,revision:batch.revision,projectId:batch.data.projectId,rows:rowsOf(batch),executionDisabled:batch.data.executionDisabled===true,createdAt:batch.createdAt,updatedAt:batch.updatedAt};}
function checkedBatch(batch:WBRecord,actor:Actor){if(batch.data._publicationBatchTrusted!==true||batch.data._publicationBatchOwner!==actor.id||batch.data.executionDisabled===true)throw new WorkbenchError(409,'此批次不能执行，请重新准备。','batch_not_executable');return batch;}
async function lookup(actor:Actor,batchId:string){requireOwner(actor);if(!id(batchId))throw new WorkbenchError(400,'批次标识无效。','invalid_batch');return checkedBatch(await getRecord('publicationBatches',batchId,actor),actor);}
function classifyTask(task:WBRecord){
  const taskStatus=text(task.data.status),terminalFailure=['failed','cancelled'].includes(taskStatus);
  const calls=Array.isArray(task.data.calls)?task.data.calls:[],partial=Array.isArray(task.data.partialResults)?task.data.partialResults:[],uploads=task.data.uploads;
  const sideEffects=terminalFailure&&(partial.length>0||!!task.data.remoteId||!!task.data.remoteDraftId||!!task.data.remoteWriteStartedAt&&task.data.remoteWriteOutcome!=='rejected'||!!uploads&&typeof uploads==='object'&&Object.keys(uploads).length>0||calls.some((call:any)=>!['not_sent','rejected'].includes(call?.status)));
  const uncertain=!['manual','scheduled','draft','published','failed','cancelled'].includes(taskStatus)||task.data.requiresVerification===true||sideEffects;
  return {taskStatus,status:uncertain?'uncertain':terminalFailure?'failed':'complete'};
}
function matchesTask(row:BatchRow,task:WBRecord){return task.data.type==='publish'&&task.data._publicationTrusted===true&&task.data.executionDisabled!==true&&task.id===row.taskId&&task.data.publicationIdentity===row.taskId.slice('publication-'.length)&&task.data.variantId===row.variantId&&Number(task.data.variantRevision)===row.variantRevision&&task.data.accountId===row.accountId&&(task.data.connectorId||'')===row.connectorId&&Number(task.data.connectorRevision||0)===row.connectorRevision&&task.data.snapshotHash===row.snapshotHash&&(!Object.prototype.hasOwnProperty.call(row,'wechatFormatGuard')||canonical(task.data.wechatFormatGuard)===canonical(row.wechatFormatGuard))&&(!Object.hasOwn(row,'wechatMediaGuard')||canonical(task.data.wechatMediaGuard)===canonical(row.wechatMediaGuard))&&task.data.action===(row.action==='schedule'?'publish':row.action)&&(task.data.scheduledAt||null)===(row.scheduledAt||null);}

/** Persist a non-executable, local-only snapshot. Never contacts a connector. */
export async function preparePublicationBatch(actor:Actor,body:RecordData){
  requireOwner(actor);const projectId=body.projectId,key=body.idempotencyKey;
  if(!id(projectId)||typeof key!=='string'||key.length<8||key.length>200||!Array.isArray(body.rows)||body.rows.length<1||body.rows.length>10)throw new WorkbenchError(400,'请选择项目和 1 至 10 项平台稿，并提供有效幂等键。','invalid_batch');
  const normalized=body.rows.map((value:unknown)=>{if(!value||typeof value!=='object'||Array.isArray(value))throw new WorkbenchError(400,'批次内容无效。','invalid_batch');const r=value as RecordData;if(!id(r.variantId)||!id(r.accountId)||!Number.isInteger(r.revision)||Number(r.revision)<1||!actions.includes(r.action as typeof actions[number]))throw new WorkbenchError(400,'稿件、账号、修订或动作无效。','invalid_batch');return {variantId:r.variantId as string,revision:Number(r.revision),accountId:r.accountId as string,action:r.action as string,scheduledAt:text(r.scheduledAt),scheduleLocalTime:text(r.scheduleLocalTime),scheduleDisambiguation:text(r.scheduleDisambiguation)};});
  const requestHash=digest({projectId,rows:normalized}),batchId='publication-batch-'+digest({actor:actor.id,key});
  try{const existing=await lookup(actor,batchId);if(existing.data.requestHash!==requestHash)throw new WorkbenchError(409,'此幂等键已用于不同批次。','idempotency_conflict');return {batch:view(existing)};}catch(e){if(!(e instanceof WorkbenchError)||e.status!==404)throw e;}
  const project=await getRecord('projects',projectId,actor),rows:BatchRow[]=[],refs:Array<{id:string;kind:'projects'|'variants'|'accounts'|'connectors';revision:number}>=[{id:project.id,kind:'projects',revision:project.revision}],seen=new Set<string>();
  for(const [index,input] of normalized.entries()){
    const variant=await getRecord('variants',input.variantId,actor),account=await getRecord('accounts',input.accountId,actor);
    if(variant.revision!==input.revision||variant.data.projectId!==projectId)throw new WorkbenchError(409,'稿件修订或所属项目已变化，请刷新。','revision_conflict');
    const imported=variant.data.editorImport;if(input.action!=='manual'&&imported&&typeof imported==='object'&&!Array.isArray(imported)&&(imported as RecordData).requiresMaterials===true)throw new WorkbenchError(409,'此平台稿仍有迁入素材待补或待复核；请先在创作中心处理，或选择人工发布待办。','publication_materials_required');
    if(account.data.enabled===false)throw new WorkbenchError(409,'目标账号已停用。','account_disabled');
    const platform=publicationPlatform(variant.data.platform),accountPlatform=publicationPlatform(account.data.platform);
    if(accountPlatform&&accountPlatform!==platform&&!(accountPlatform==='x_post'&&platform.startsWith('x_'))&&!(platform==='manual'&&input.action==='manual'))throw new WorkbenchError(409,'稿件平台与目标账号不一致。','platform_mismatch');
    let scheduledAt:string|null=null,scheduleTimezone:string|null=null,scheduleLocalTime:string|null=null;
    if(input.action==='schedule'){
      if(input.scheduleDisambiguation&&(!input.scheduleLocalTime||!['earlier','later'].includes(input.scheduleDisambiguation)))throw new WorkbenchError(400,'排期时间选择无效。','invalid_schedule');
      const date=new Date(input.scheduledAt);if(!Number.isFinite(date.getTime())||date.getTime()<=Date.now())throw new WorkbenchError(400,'请选择有效的未来排期。','invalid_schedule');scheduledAt=date.toISOString();
      try{scheduleTimezone=text(account.data.timezone)||'UTC';scheduleLocalTime=zonedInput(scheduledAt,scheduleTimezone);if(input.scheduleLocalTime&&zonedInputToUTC(input.scheduleLocalTime,scheduleTimezone,input.scheduleDisambiguation==='earlier'?'earlier':input.scheduleDisambiguation==='later'?'later':undefined)!==scheduledAt)throw Error('当地时间与执行时间不一致。');}catch(e){throw new WorkbenchError(400,e instanceof Error?e.message:'账号时区无效。','invalid_schedule');}
    }else if(input.scheduledAt||input.scheduleLocalTime||input.scheduleDisambiguation)throw new WorkbenchError(400,'非排期动作不能带排期时间。','invalid_schedule');
    const duplicate=digest({variantId:variant.id,revision:variant.revision,accountId:account.id,action:input.action,scheduledAt});if(seen.has(duplicate))throw new WorkbenchError(400,'同一批次中存在重复项目。','duplicate_batch_row');seen.add(duplicate);
    let connector:WBRecord|undefined;if(input.action!=='manual'){const connectorId=text(account.data.connectorId);if(!connectorId)throw new WorkbenchError(409,'账号尚未关联发布连接器。','connector_not_configured');connector=await getRecord('connectors',connectorId,actor);if(connector.data.enabled===false)throw new WorkbenchError(409,'发布连接器已停用。','connector_disabled');}
    assertNewWechatTheme(platform,variant.data.theme);
    const frozen=freezeVariant(variant,account) as RecordData;
    if(platform==='x_article'&&input.action!=='manual'){assertXRenderImportReview(variant);const validated=await validateXRender(text(frozen.body),variant.data.xRender);if(validated.mapping)frozen.xRender=validated.mapping;}
    const formatted=formatPlatform(frozen as Parameters<typeof formatPlatform>[0]);if(input.action!=='manual'&&formatted.issues.some(x=>x.severity==='error'))throw new WorkbenchError(400,'稿件未通过平台格式检查。','invalid_platform_content');
    assertWechatContentPreserved(frozen as Parameters<typeof formatPlatform>[0],formatted.html,input.action!=='manual');
    const mediaGuard=platform==='wechat'&&input.action!=='manual'?(await captureWechatMedia(frozen as Parameters<typeof formatPlatform>[0],formatted.html)).guard:undefined;
    refs.push({id:variant.id,kind:'variants',revision:variant.revision},{id:account.id,kind:'accounts',revision:account.revision},...(connector?[{id:connector.id,kind:'connectors' as const,revision:connector.revision}]:[]));
    const effectiveAction=input.action==='schedule'?'publish':input.action,taskId='publication-'+digest({variantId:variant.id,revision:variant.revision,accountId:account.id,action:input.action,effectiveAction,scheduledAt});
    rows.push({rowId:'row-'+(index+1),projectId,projectRevision:project.revision,variantId:variant.id,variantRevision:variant.revision,accountId:account.id,accountRevision:account.revision,accountName:text(account.data.name),platform,action:input.action,scheduledAt,scheduleTimezone,scheduleLocalTime,scheduleInputProvided:!!input.scheduleLocalTime,...(input.scheduleDisambiguation?{scheduleDisambiguation:input.scheduleDisambiguation}:{}),connectorId:connector?.id||'',connectorRevision:connector?.revision||0,snapshot:frozen,snapshotHash:digest(frozen),...(platform==='wechat'?{wechatFormatGuard:wechatFormatGuard(frozen as Parameters<typeof formatPlatform>[0],formatted),...(mediaGuard?{wechatMediaGuard:mediaGuard}:{wechatMediaStatus:'manual-unfrozen'})}:{}),issues:formatted.issues,status:'prepared',taskId});
  }
  const data={projectId,projectRevision:project.revision,requestHash,rows,_publicationBatchTrusted:true,_publicationBatchOwner:actor.id};if(Buffer.byteLength(JSON.stringify(data))>1_200_000)throw new WorkbenchError(413,'批次内容超过上限，请拆分。','batch_too_large');
  try{return {batch:view(await createRecord('publicationBatches',data,actor,{id:batchId,allowPublicationBatchMutation:true,expectedReferences:refs}))};}catch(e){if(!(e instanceof WorkbenchError)||e.code!=='record_exists')throw e;const existing=await lookup(actor,batchId);if(existing.data.requestHash!==requestHash)throw new WorkbenchError(409,'此幂等键已用于不同批次。','idempotency_conflict');return {batch:view(existing)};}
}
export async function getPublicationBatch(actor:Actor,batchId:string){requireOwner(actor);if(!id(batchId))throw new WorkbenchError(400,'批次标识无效。','invalid_batch');const batch=await getRecord('publicationBatches',batchId,actor);if(batch.data.executionDisabled!==true)checkedBatch(batch,actor);return {batch:view(batch)};}
export async function listPublicationBatches(actor:Actor,projectId:string){
  requireOwner(actor);if(!id(projectId))throw new WorkbenchError(400,'项目标识无效。','invalid_batch');await ensureWorkbenchSchema();
  const found=await query<{id:string;revision:number;created_at:Date|string;updated_at:Date|string;disabled:boolean;rows:Array<{rowId:string;status:string}>}>(`SELECT r.id,r.revision,r.created_at,r.updated_at,COALESCE(r.data->>'executionDisabled','false')='true' AS disabled,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('rowId',item->'rowId','status',item->'status') ORDER BY ordinal) FROM jsonb_array_elements(r.data->'rows') WITH ORDINALITY AS e(item,ordinal)),'[]'::jsonb) AS rows
    FROM wb_records r WHERE r.kind='publicationBatches' AND r.deleted_at IS NULL AND r.data->>'projectId'=$1 AND (r.data->>'_publicationBatchOwner'=$2 OR r.data->>'executionDisabled'='true') ORDER BY r.updated_at DESC,r.id DESC LIMIT 50`,[projectId,actor.id]);
  const stamp=(value:Date|string)=>value instanceof Date?value.toISOString():value;return {batches:found.rows.map(row=>({id:row.id,revision:row.revision,projectId,rows:row.rows,executionDisabled:row.disabled,createdAt:stamp(row.created_at),updatedAt:stamp(row.updated_at)}))};
}

/** Claim one row with CAS before any connector request. Unknown results are never automatically retried. */
export async function startPublicationBatchRow(actor:Actor,batchId:string,rowId:string,body:RecordData){
  requireOwner(actor);if(body.confirmed!==true||!Number.isInteger(body.batchRevision)||Number(body.batchRevision)<1||!/^row-(?:[1-9]|10)$/.test(rowId))throw new WorkbenchError(400,'请明确确认本次操作及批次修订。','invalid_batch_confirmation');
  const batch=await lookup(actor,batchId);if(batch.revision!==body.batchRevision)throw new WorkbenchError(409,'批次已变化，请刷新后重新确认。','revision_conflict');const rows=rowsOf(batch);const current=rows.find(r=>r.rowId===rowId);
  if(!current||current.status!=='prepared'||rows.some(r=>r.status==='starting'))throw new WorkbenchError(409,'此批次项目不可启动，请刷新并核验。','batch_row_not_startable');
  const claimedRows=rows.map(r=>r.rowId===rowId?{...r,status:'starting',message:'正在执行；如连接中断，请先核验任务。'}:r);
  const claimed=await updateRecord('publicationBatches',batch.id,{rows:claimedRows},batch.revision,actor,{allowPublicationBatchMutation:true});
  // Before any connector call, a local stale/missing reference is a definite
  // refusal for this batch. A later race is guarded again in task creation.
  try{
    const [project,variant,account]=await Promise.all([getRecord('projects',current.projectId,actor),getRecord('variants',current.variantId,actor),getRecord('accounts',current.accountId,actor)]);
    if(project.revision!==current.projectRevision||variant.revision!==current.variantRevision||variant.data.projectId!==current.projectId||account.revision!==current.accountRevision)throw new WorkbenchError(409,'批次来源或账号已变化，请重新准备。','batch_reference_changed');
    if(current.connectorId){const connector=await getRecord('connectors',current.connectorId,actor);if(connector.revision!==current.connectorRevision)throw new WorkbenchError(409,'批次连接器已变化，请重新准备。','batch_reference_changed');}
  }catch(error){
    const message=error instanceof WorkbenchError?error.message:'无法读取批次引用，本行未发起外部操作。';
    const failed=claimedRows.map(r=>r.rowId===rowId?{...r,status:'failed',message}:r);
    try{const saved=await updateRecord('publicationBatches',batch.id,{rows:failed},claimed.revision,actor,{allowPublicationBatchMutation:true});return {batch:view(saved),message};}catch{throw new WorkbenchError(503,'本行未发起外部操作，但状态保存失败；请刷新核验。','batch_result_unknown');}
  }
  try{
    const result=await preparePublication(actor,{variantId:current.variantId,revision:current.variantRevision,accountId:current.accountId,action:current.action,...(current.scheduledAt?{scheduledAt:current.scheduledAt,...(current.scheduleInputProvided?{scheduleLocalTime:current.scheduleLocalTime,scheduleDisambiguation:current.scheduleDisambiguation}: {})}: {})},{projectId:current.projectId,projectRevision:current.projectRevision,accountRevision:current.accountRevision,connectorId:current.connectorId,connectorRevision:current.connectorRevision,snapshotHash:current.snapshotHash,...(Object.prototype.hasOwnProperty.call(current,'wechatFormatGuard')?{wechatFormatGuard:current.wechatFormatGuard}:{}),...(Object.hasOwn(current,'wechatMediaGuard')?{wechatMediaGuard:current.wechatMediaGuard}:{})});
    const task=result.item as WBRecord,classified=classifyTask(task),mismatch=!matchesTask(current,task),status=mismatch?'uncertain':classified.status,taskStatus=classified.taskStatus;
    const message=mismatch?'已有同身份任务的连接器或冻结内容不一致，请先在发布管理核验；未再次执行。':text(result.message);
    const finalRows=claimedRows.map(r=>r.rowId===rowId?{...r,status,taskId:task.id,taskStatus,message}:r);
    const done=await updateRecord('publicationBatches',batch.id,{rows:finalRows},claimed.revision,actor,{allowPublicationBatchMutation:true});return {batch:view(done),task,message};
  }catch(error){
    const message=error instanceof WorkbenchError?error.message:'执行结果未确认，请先核验已有任务。';
    try{const finalRows=claimedRows.map(r=>r.rowId===rowId?{...r,status:'uncertain',message}:r);const done=await updateRecord('publicationBatches',batch.id,{rows:finalRows},claimed.revision,actor,{allowPublicationBatchMutation:true});return {batch:view(done),message};}catch{throw new WorkbenchError(503,'执行结果未确认，请刷新并核验已有任务。','batch_result_unknown');}
  }
}

/** Explicit local reconciliation never invokes a connector and never starts a row. */
export async function reconcilePublicationBatchRow(actor:Actor,batchId:string,rowId:string,body:RecordData){
  requireOwner(actor);if(body.confirmed!==true||!Number.isInteger(body.batchRevision)||Number(body.batchRevision)<1||!/^row-(?:[1-9]|10)$/.test(rowId))throw new WorkbenchError(400,'请明确确认核验及批次修订。','invalid_batch_confirmation');
  const batch=await lookup(actor,batchId);if(batch.revision!==body.batchRevision)throw new WorkbenchError(409,'批次已变化，请刷新后重新确认。','revision_conflict');const rows=rowsOf(batch),row=rows.find(item=>item.rowId===rowId);
  if(!row||!['prepared','starting','uncertain'].includes(row.status))throw new WorkbenchError(409,'此行无待核验操作。','batch_row_not_reconcilable');
  let task:WBRecord|undefined;try{task=await getRecord('tasks',row.taskId,actor);}catch(error){if(!(error instanceof WorkbenchError)||error.status!==404)throw error;}
  let status='uncertain',taskStatus='',message='尚未找到可核验的任务；原请求仍可能继续，请勿重复提交。';
  if(task&&matchesTask(row,task)){const result=classifyTask(task);status=result.status;taskStatus=result.taskStatus;message=status==='uncertain'?'任务仍在执行或结果不确定，请继续在发布管理核验。':status==='failed'?'任务已明确失败或取消；未自动重试。':'已读取到该任务的当前状态，未再次执行。';}
  else if(task){message='发现同标识但来源不一致的任务，请在发布管理人工核验；未再次执行。';}
  const next=rows.map(item=>item.rowId===rowId?{...item,status,...(taskStatus?{taskStatus}:{}),message}:item);
  const saved=await updateRecord('publicationBatches',batch.id,{rows:next},batch.revision,actor,{allowPublicationBatchMutation:true});return {batch:view(saved),...(task?{task}:{}),message};
}
