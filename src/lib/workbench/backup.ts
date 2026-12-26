import {createHash,randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {query,withTransaction} from '../db';
import {requireOwner} from './auth';
import {ensureWorkbenchSchema} from './schema';
import {WorkbenchError} from './errors';
import {validateRecordData,validateRecordReferences} from './records';
import {separateSecrets} from './secrets';
import {isRecordKind,type Actor,type RecordData,type RecordKind} from './types';
import {lockMetricMutations,metricSourceCandidate} from './metric-source-guard';

const MAX_BYTES=25_000_000,MAX_RECORDS=20_000,MAX_ISSUES=300;
const order:RecordKind[]=['accounts','articles','sources','topics','projects','variants','metrics','tasks','connectors','models','search','assets','analyses','formatPresets','publicationBatches'];
type BackupRecord={id:string;kind:RecordKind;data:RecordData;revision:number;createdAt:string;updatedAt:string};
type Issue={severity:'error'|'warning';code:string;message:string;kind?:RecordKind;id?:string;path?:string};
type Existing={id:string;kind:RecordKind;data:RecordData;revision:number;deleted_at:Date|string|null};
type Reader={query:PoolClient['query']};
type Plan={items:BackupRecord[];existing:Map<string,Existing>;create:BackupRecord[];previewHash:string;canRestore:boolean;issues:Issue[];issueCount:number;summary:{total:number;willCreate:number;skipped:number;conflicts:number;invalid:number;missingReferences:number;missingSources:number;secretsRemoved:number;publicationDisabled:number}};
const canonical=(value:unknown):string=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':value&&typeof value==='object'?'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical((value as RecordData)[key])).join(',')+'}':JSON.stringify(value);
const digest=(value:unknown)=>createHash('sha256').update(canonical(value)).digest('hex');
const validId=(value:unknown):value is string=>typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/.test(value);
const timestamp=(value:unknown)=>{if(typeof value!=='string'||!Number.isFinite(Date.parse(value)))throw new WorkbenchError(400,'记录时间无效。','invalid_backup_record');return new Date(value).toISOString();};

function envelope(input:unknown):Record<string,unknown>{
  if(!input||typeof input!=='object'||Array.isArray(input))throw new WorkbenchError(400,'请选择工作台 JSON 备份。','invalid_backup');
  const candidate=(input as RecordData).backup??input;
  let raw:string;try{raw=JSON.stringify(candidate);}catch{throw new WorkbenchError(400,'备份不是有效 JSON。','invalid_backup');}
  if(Buffer.byteLength(raw)>MAX_BYTES)throw new WorkbenchError(413,'备份超过25MB上限。','backup_too_large');
  const value=JSON.parse(raw);
  if(!value||typeof value!=='object'||value.version!==1||!value.records||typeof value.records!=='object'||Array.isArray(value.records))throw new WorkbenchError(400,'备份需采用 version:1、records:{类型:记录数组} 格式。','invalid_backup');
  if(Object.keys(value.records).some(key=>!isRecordKind(key)))throw new WorkbenchError(400,'备份包含不支持的类型；不能导入所有者、会话或客户端凭据。','unsupported_backup_kind');
  return value;
}

/** Restores content and references, never old execution privileges or remote connection verification. */
function disableExecution(kind:RecordKind,original:RecordData){
  const data={...original};let changed=false,metricEvidenceDowngraded=false;
  if(kind==='metrics'){
    const scrub=(value:unknown):unknown=>Array.isArray(value)?value.map(scrub):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).filter(([key])=>key!=='signature'&&key!=='signatures'&&!key.startsWith('_')).map(([key,nested])=>[key,scrub(nested)])):value;
    if(data._metricInputProof!==undefined){data.restoredMetricInputDeclaration={unverified:true,claims:scrub(data._metricInputProof)};delete data._metricInputProof;metricEvidenceDowngraded=true;}
    else if(data.restoredMetricInputDeclaration!==undefined)data.restoredMetricInputDeclaration=scrub(data.restoredMetricInputDeclaration);
    data.metricUnverifiedAfterRestore=true;
  }
  for(const field of Object.keys(data))if(field.startsWith('_publication')){delete data[field];changed=true;}
  if(kind==='publicationBatches'){
    data.restoredStatus=data.status??null;data.status='restored';data.executionDisabled=true;data.autoExecute=false;
    data.restoreNote='从备份恢复的分发批次仅供核对，不能启动；请重新准备新批次。';
    if(Array.isArray(data.rows))data.rows=data.rows.map(row=>row&&typeof row==='object'&&!Array.isArray(row)?{...row,restoredStatus:row.status??null,status:'restored',executionDisabled:true}:row);
    changed=true;
  }
  if(kind==='tasks'&&(data.type==='publish'||['queued','scheduled','running','pending','retrying'].includes(String(data.status)))){
    data.restoredStatus=data.status??null;
    data.status='manual';data.executionDisabled=true;data.autoExecute=false;
    data.restoreNote='从备份恢复，仅供人工核对，不自动执行。';
    const scheduling:RecordData={};
    for(const field of ['scheduledAt','scheduledFor','executeAt','nextRunAt','retryAt','runAt'])if(data[field]!==undefined){scheduling[field]=data[field];delete data[field];}
    if(Object.keys(scheduling).length)data.restoredScheduling=scheduling;
    for(const field of ['approved','confirmed','autoPublish','allowAutoPublish'])if(data[field]!==undefined)data[field]=false;
    changed=true;
  }
  if(kind==='variants'&&['published','scheduled','queued','publishing','submitted','running','uncertain'].includes(String(data.status))){data.restoredStatus=data.status;data.status='draft';data.executionDisabled=true;changed=true;}
  if(['connectors','models','search'].includes(kind)){
    data.enabled=false;data.restoreNote='已恢复配置；凭证不在备份内，重新填写并测试后启用。';
    if(kind==='connectors'){data.verified=false;data.connected=false;data.status='unverified';}
  }
  return {data,publicationDisabled:changed,metricEvidenceDowngraded};
}

type Link={id:string;kind:RecordKind;path:string;source?:boolean};
function links(item:BackupRecord):Link[]{
  const result:Link[]=[];
  const single=(key:string,kind:RecordKind,source=false)=>{
    const value=item.data[key];if(value===undefined||value===null||value==='')return;
    if(!validId(value))throw new WorkbenchError(400,'关联记录标识无效。','invalid_reference',{path:key});
    result.push({id:value,kind,path:key,source});
  };
  const many=(key:string,kind:RecordKind,maximum=100)=>{
    const values=item.data[key];if(values===undefined)return;
    if(!Array.isArray(values)||values.length>maximum||values.some(value=>!validId(value)))throw new WorkbenchError(400,'关联记录列表无效。','invalid_reference',{path:key});
    values.forEach(value=>result.push({id:value as string,kind,path:key}));
  };
  if(item.kind==='articles')single('sourceId','sources',true);
  if(item.kind==='topics'){many('articleIds','articles');many('accountIds','accounts');single('analysisId','analyses');}
  if(item.kind==='projects'){single('topicId','topics');many('articleIds','articles');many('accountIds','accounts');}
  if(item.kind==='variants'){single('projectId','projects');single('accountId','accounts');}
  if(item.kind==='metrics'){single('accountId','accounts');single('taskId','tasks');single('variantId','variants');single('projectId','projects');single('sourceAssetId','assets');}
  if(item.kind==='accounts')single('connectorId','connectors');
  if(item.kind==='tasks'){single('variantId','variants');single('accountId','accounts');single('projectId','projects');single('topicId','topics');single('connectorId','connectors');many('accountIds','accounts');}
  if(item.kind==='publicationBatches'){
    single('projectId','projects');
    if(!Array.isArray(item.data.rows)||item.data.rows.length<1||item.data.rows.length>10)throw new WorkbenchError(400,'分发批次的行无效。','invalid_publication_batch');
    item.data.rows.forEach((value,index)=>{
      if(!value||typeof value!=='object'||Array.isArray(value))throw new WorkbenchError(400,'分发批次的行无效。','invalid_publication_batch');
      const row=value as RecordData;for(const [field,kind] of [['variantId','variants'],['accountId','accounts'],['connectorId','connectors']] as const){
        const id=row[field];if(id===undefined||id===null||id===''){if(field==='connectorId')continue;throw new WorkbenchError(400,'分发批次缺少关联记录。','invalid_publication_batch');}
        if(!validId(id))throw new WorkbenchError(400,'分发批次关联记录无效。','invalid_publication_batch');result.push({id,kind,path:`rows.${index}.${field}`});
      }
    });
  }
  if(item.kind==='analyses'){single('accountId','accounts');single('projectId','projects');many('metricIds','metrics',500);}
  if(['topics','projects'].includes(item.kind)||item.kind==='tasks'&&item.data.type!=='publish'){single('analysisId','analyses');many('metricIds','metrics',500);}
  return result;
}

async function compile(input:unknown,db:Reader):Promise<Plan>{
  const backup=envelope(input),rows=backup.records as Record<string,unknown>;
  const items:BackupRecord[]=[],issues:Issue[]=[],seen=new Map<string,BackupRecord>(),references=new Map<string,Link[]>();
  const summary={total:0,willCreate:0,skipped:0,conflicts:0,invalid:0,missingReferences:0,missingSources:0,secretsRemoved:0,publicationDisabled:0};
  let issueCount=0;
  const issue=(value:Issue)=>{issueCount++;if(value.severity==='error')summary.invalid++;if(issues.length<MAX_ISSUES)issues.push(value);};
  for(const kind of order){
    const values=rows[kind];if(values===undefined)continue;
    if(!Array.isArray(values))throw new WorkbenchError(400,'每个备份类型必须是记录数组。','invalid_backup');
    summary.total+=values.length;if(summary.total>MAX_RECORDS)throw new WorkbenchError(413,'备份超过20,000条记录上限。','backup_too_many_records');
    for(const raw of values){
      let itemId:string|undefined;
      try{
        if(!raw||typeof raw!=='object'||Array.isArray(raw)||!validId(raw.id))throw new WorkbenchError(400,'记录标识无效。','invalid_backup_record');
        itemId=raw.id;
        if(raw.kind!==undefined&&raw.kind!==kind)throw new WorkbenchError(400,'记录类型与所在数组不一致。','invalid_backup_record');
        if(!raw.data||typeof raw.data!=='object'||Array.isArray(raw.data))throw new WorkbenchError(400,'记录缺少正文数据。','invalid_backup_record');
        if(!Number.isInteger(raw.revision)||raw.revision<1||raw.revision>2147483646)throw new WorkbenchError(400,'记录修订号无效。','invalid_backup_record');
        const separated=separateSecrets(raw.data);
        const secretPaths=Object.keys(separated.secrets);summary.secretsRemoved+=secretPaths.length;
        if(secretPaths.length)issue({severity:'warning',code:'secrets_removed',message:'已移除备份内的凭证字段，恢复后需重新配置。',kind,id:itemId});
        if(raw.secrets!==undefined||raw.encrypted!==undefined)issue({severity:'warning',code:'credentials_ignored',message:'备份中的外部凭证内容不会导入。',kind,id:itemId});
        const normalized=disableExecution(kind,separated.data);if(normalized.publicationDisabled)summary.publicationDisabled++;
        if(kind==='metrics')issue({severity:'warning',code:'metric_evidence_restored_unverified',message:'备份指标和其中的输入声明尚未独立核验；恢复后标记为未核实。',kind,id:itemId});
        if(kind==='variants'&&(normalized.data.xRender!=null||normalized.data.xRenderReview!=null||(normalized.data.editorImport&&typeof normalized.data.editorImport==='object'&&!Array.isArray(normalized.data.editorImport)&&(normalized.data.editorImport as RecordData).derivedReviewRequired===true))){
          delete normalized.data.xRenderReview;
          const source=normalized.data.editorImport;if(source&&typeof source==='object'&&!Array.isArray(source)&&(source as RecordData).derivedReviewRequired===true){const reset:RecordData={...(source as RecordData),requiresMaterials:true};delete reset.materialsReview;normalized.data.editorImport=reset;}
          issue({severity:'warning',code:'x_render_review_reset',message:'新恢复的 X 派生图片须重新由所有者核对；已有记录保持不变。',kind,id:itemId});
        }
        const item:BackupRecord={id:itemId!,kind,data:normalized.data,revision:raw.revision,createdAt:timestamp(raw.createdAt),updatedAt:timestamp(raw.updatedAt)};
        validateRecordData(kind,item.data);references.set(item.id,links(item));
        if(seen.has(item.id))throw new WorkbenchError(400,'备份包含重复记录标识，无法确定唯一版本。','duplicate_backup_id');
        seen.set(item.id,item);items.push(item);
        if(kind==='articles'&&(!item.data.source||!(item.data.url||item.data.sourceUrl||item.data.source_url))){summary.missingSources++;issue({severity:'warning',code:'missing_source_metadata',message:'资讯缺少来源名称或原文链接，恢复后请核对来源。',kind,id:item.id});}
      }catch(error){issue({severity:'error',code:error instanceof WorkbenchError?error.code:'invalid_backup_record',message:error instanceof WorkbenchError?error.message:'记录结构无效。',kind,...(itemId?{id:itemId}:{})});}
    }
  }
  const needed=new Set(items.map(item=>item.id));for(const entries of references.values())for(const link of entries)needed.add(link.id);
  if(needed.size>50000)throw new WorkbenchError(413,'备份关联数量过多。','backup_too_many_references');
  const existing=new Map<string,Existing>();
  if(needed.size){
    const result=await db.query<Existing>('SELECT id,kind,data,revision,deleted_at FROM wb_records WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE',[[...needed].sort()]);
    for(const row of result.rows)existing.set(row.id,row);
  }
  const create:BackupRecord[]=[];
  for(const item of items){
    const current=existing.get(item.id);
    if(current){
      summary.skipped++;
      if(current.kind!==item.kind){summary.conflicts++;issue({severity:'error',code:'existing_kind_conflict',message:'此标识已被其他类型占用，不覆盖现有记录。',kind:item.kind,id:item.id});}
      else if(current.deleted_at||current.revision!==item.revision||canonical(current.data)!==canonical(item.data)){summary.conflicts++;issue({severity:'warning',code:'existing_record_preserved',message:current.deleted_at?'此记录已经归档，保持归档状态，不自动恢复。':'现有记录不同，保留数据库中的内容与修订号。',kind:item.kind,id:item.id});}
    }else create.push(item);
  }
  const incomplete=new Set<string>();
  for(const item of create)for(const link of references.get(item.id)||[]){
    const current=existing.get(link.id),incoming=seen.get(link.id);
    const valid=current?current.kind===link.kind&&(!current.deleted_at||link.source):incoming?.kind===link.kind;
    if(!valid){
      if(link.source){summary.missingSources++;issue({severity:'warning',code:'missing_source_reference',message:'资讯原订阅来源不在备份或当前库中，将保留原来源标识供核对。',kind:item.kind,id:item.id,path:link.path});}
      else{incomplete.add(item.id);summary.missingReferences++;issue({severity:'error',code:'missing_reference',message:'所需关联记录不在备份或当前有效数据库中。',kind:item.kind,id:item.id,path:link.path});}
    }
  }
  for(const item of create){
    if(incomplete.has(item.id))continue;
    try{await validateRecordReferences(item.kind,item.data,async(ids,kind)=>{
      const absent=ids.filter(id=>!existing.has(id)&&!seen.has(id));
      if(absent.length){const result=await db.query<Existing>('SELECT id,kind,data,revision,deleted_at FROM wb_records WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE',[absent.sort()]);for(const row of result.rows)existing.set(row.id,row);}
      return ids.flatMap(id=>{const current=existing.get(id),incoming=seen.get(id),row=current?current.deleted_at?null:current:incoming;if(!row||kind&&row.kind!==kind)return [];return [{id:row.id,kind:row.kind,data:row.data}];});
    });}catch(error){if(error instanceof WorkbenchError&&error.code==='missing_reference')summary.missingReferences++;issue({severity:'error',code:error instanceof WorkbenchError?error.code:'invalid_reference',message:error instanceof WorkbenchError?error.message:'备份关联校验失败。',kind:item.kind,id:item.id});}
  }
  // Include same-source records with different IDs, including archived rows, in the preview contract.
  // This makes a concurrent metric change invalidate confirmation without changing historical records.
  const metricItems=items.filter(item=>item.kind==='metrics'&&metricSourceCandidate(item.data));
  const wanted=[...new Map(metricItems.map(item=>{const source=metricSourceCandidate(item.data)!;return [canonical(source),source];})).values()].sort((a,b)=>canonical(a).localeCompare(canonical(b)));
  const sourceCandidates:Existing[]=wanted.length?(await db.query<Existing>(`SELECT r.id,r.kind,r.data,r.revision,r.deleted_at FROM wb_records r JOIN jsonb_to_recordset($1::jsonb) AS w("accountId" text,hash text,row integer) ON r.data->>'accountId'=w."accountId" AND r.data->>'importSourceTextHash'=w.hash AND r.data->>'importSourceRow'=w.row::text WHERE r.kind='metrics' ORDER BY r.id LIMIT 20001`,[JSON.stringify(wanted)])).rows:[];
  if(sourceCandidates.length>20000)throw new WorkbenchError(413,'同来源候选过多，无法完整预览，请拆分备份后重试。','backup_source_review_limit');
  const createdIds=new Set(create.map(item=>item.id)),incomingBySource=new Map<string,string[]>(),currentBySource=new Map<string,string[]>();let sourceWarnings=0;
  for(const item of metricItems)if(createdIds.has(item.id)){const key=canonical(metricSourceCandidate(item.data));const group=incomingBySource.get(key)||[];group.push(item.id);incomingBySource.set(key,group);}
  for(const item of sourceCandidates){const source=metricSourceCandidate(item.data);if(source){const key=canonical(source);const group=currentBySource.get(key)||[];group.push(item.id+(item.deleted_at?'（已归档）':''));currentBySource.set(key,group);}}
  for(const source of wanted){
    const key=canonical(source),incoming=(incomingBySource.get(key)||[]).sort(),current=(currentBySource.get(key)||[]).filter(id=>!incoming.includes(id)).sort();
    if(incoming.length&&(incoming.length>1||current.length)){
      if(incoming.length+current.length>100||++sourceWarnings>MAX_ISSUES||issueCount>=MAX_ISSUES)throw new WorkbenchError(413,'同来源候选过多，无法完整展示，请拆分备份后重试。','backup_source_review_limit');
      issue({severity:'warning',code:'metric_source_review',kind:'metrics',id:incoming[0],message:`可能同来源的备份指标：${incoming.join('、')}；当前指标：${current.join('、')||'无'}。来源可能来自旧版且尚未核验，确认恢复将保留这些不同记录，请先核对。`});
    }
  }
  summary.willCreate=create.length;
  const dbState=[...existing.values()].sort((a,b)=>a.id.localeCompare(b.id)).map(row=>({id:row.id,kind:row.kind,revision:row.revision,deleted:!!row.deleted_at,dataHash:digest(row.data)}));
  const sourceState=sourceCandidates.map(row=>({id:row.id,revision:row.revision,deleted:!!row.deleted_at,dataHash:digest(row.data)}));
  const previewHash=digest({schema:'reader-backup-plan.v1',items:items.slice().sort((a,b)=>a.id.localeCompare(b.id)),dbState,summary,issues,...(wanted.length?{metricSourceState:sourceState}:{})});
  return {items,existing,create,previewHash,canRestore:summary.invalid===0,issues,issueCount,summary};
}
function publicPlan(plan:Plan){return {version:1,previewHash:plan.previewHash,canRestore:plan.canRestore,summary:plan.summary,issues:plan.issues,issuesTruncated:plan.issueCount>plan.issues.length,policy:'已有记录全部保留；凭证与身份不恢复；发布执行资格不恢复。'};}
export async function previewBackup(actor:Actor,input:unknown){
  requireOwner(actor);await ensureWorkbenchSchema();
  const value=envelope(input);
  return withTransaction(async client=>{await lockMetricMutations(client);return publicPlan(await compile(value,client));});
}
export async function restoreBackup(actor:Actor,input:unknown){
  requireOwner(actor);await ensureWorkbenchSchema();
  const confirmation=input&&typeof input==='object'&&!Array.isArray(input)?(input as RecordData).previewHash:undefined;
  if(typeof confirmation!=='string'||!/^[a-f0-9]{64}$/.test(confirmation))throw new WorkbenchError(400,'请先预览备份并确认同一份预览摘要。','backup_preview_required');
  const value=envelope(input);
  try{return await withTransaction(async client=>{
    await lockMetricMutations(client);
    const plan=await compile(input,client);
    if(plan.previewHash!==confirmation)throw new WorkbenchError(409,'备份内容或相关数据库记录已变化，请重新预览。','backup_preview_changed');
    if(!plan.canRestore)throw new WorkbenchError(400,'备份仍有无效记录或关联，修正后再恢复。','backup_invalid',{summary:plan.summary,issues:plan.issues});
    for(const item of plan.create){
      await client.query('INSERT INTO wb_records(id,kind,data,revision,created_at,updated_at) VALUES($1,$2,$3::jsonb,$4,$5,$6)',[item.id,item.kind,JSON.stringify(item.data),item.revision,item.createdAt,item.updatedAt]);
      await client.query('INSERT INTO wb_record_versions(record_id,revision,data,actor_id) VALUES($1,$2,$3::jsonb,$4)',[item.id,item.revision,JSON.stringify(item.data),actor.id]);
    }
    await client.query('INSERT INTO wb_audit(id,actor_id,actor_type,actor_name,action,resource_kind,resource_id,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)',[randomUUID(),actor.id,actor.type,actor.name,'backup.restored','backup',plan.previewHash,JSON.stringify({created:plan.create.length,skipped:plan.summary.skipped,secretsRemoved:plan.summary.secretsRemoved,publicationDisabled:plan.summary.publicationDisabled})]);
    return {created:plan.create.length,skipped:plan.summary.skipped,summary:plan.summary,previewHash:plan.previewHash,message:`备份恢复完成：新增 ${plan.create.length} 条，保留已有 ${plan.summary.skipped} 条。`};
  });}catch(error){if((error as {code?:string}).code==='23505')throw new WorkbenchError(409,'记录在恢复期间被创建，请重新预览；本次恢复已全部回滚。','backup_preview_changed');throw error;}
}
