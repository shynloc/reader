import {createHash,randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {query,withTransaction} from '../db';
import {assertScope,requireOwner} from './auth';
import {ensureWorkbenchSchema} from './schema';
import {WorkbenchError} from './errors';
import {decryptSecrets,encryptSecrets,separateSecrets} from './secrets';
import {isRecordKind,type Actor,type RecordData,type RecordKind,type WBRecord} from './types';
import {projectArticleSources} from './article-provenance';
import {normalizeWechatPreset} from './wechat-preset';
import {canonical} from './idempotency-canonical';
import {assertNoArchivedMetricSource,assertUnoccupiedMetricSource,lockMetricMutations,metricSourceCandidate,sameMetricSource} from './metric-source-guard';
import {metricProofInstallation,updateMetricInputProofs,verifyMetricInputProofs} from './metric-input-proof';

type Row={id:string;kind:RecordKind;data:RecordData;revision:number;created_at:Date|string;updated_at:Date|string;secret_names?:string[]};
type Options={id?:string;idempotencyKey?:string;secrets?:unknown;allowPublicationMutation?:boolean;allowPublicationBatchMutation?:boolean;rejectIdempotencyReplay?:boolean;expectedReferences?:Array<{id:string;kind:RecordKind;revision:number}>;topicProjectGuard?:{topicId:string;revision:number;reused?:boolean};articleTopicGuard?:{articleId:string;revision:number;reused?:boolean};fingerprintContext?:unknown;metricInputValues?:Record<string,string>;metricProofAccountRevision?:number;metricImportSource?:{accountId:string;sourceHash:string;sourceRow:number;allowSeparate:boolean;reviewIds:string[]}};
const columns='r.id,r.kind,r.data,r.revision,r.created_at,r.updated_at,COALESCE(s.names,\'[]\'::jsonb) AS secret_names';
const stamp=(value:Date|string)=>value instanceof Date?value.toISOString():value;
function rejectNegativeZero(value:unknown,seen=new WeakSet<object>()){
  if(typeof value==='number'&&Object.is(value,-0))throw new WorkbenchError(400,'负零不能作为数值无损保存，请保留原始文本。','invalid_metric_number');
  if(value&&typeof value==='object'){if(seen.has(value))return;seen.add(value);for(const child of Object.values(value))rejectNegativeZero(child,seen);}
}
const present=(r:Row):WBRecord=>({id:r.id,kind:r.kind,data:r.data,revision:r.revision,createdAt:stamp(r.created_at),updatedAt:stamp(r.updated_at),secretsConfigured:r.secret_names||[]});
async function decorateMetrics(items:WBRecord[],db:Pick<PoolClient,'query'>){
  if(!items.some(item=>item.kind==='metrics'&&item.data._metricInputProof))return items;
  const installation=await metricProofInstallation(db),ids=[...new Set(items.filter(item=>item.kind==='metrics'&&item.data._metricInputProof&&typeof item.data.accountId==='string').map(item=>item.data.accountId as string))],accounts=ids.length?(await db.query<{id:string;revision:number}>("SELECT id,revision FROM wb_records WHERE kind='accounts' AND deleted_at IS NULL AND id=ANY($1::text[])",[ids])).rows:[],revisions=new Map(accounts.map(row=>[row.id,row.revision]));return items.map(item=>{if(item.kind!=='metrics'||!item.data._metricInputProof)return item;const metricInputVerification=verifyMetricInputProofs(item,installation,revisions.get(item.data.accountId as string)??null),{_metricInputProof:_,...data}=item.data;return {...item,data,metricInputVerification};});
}
const reader={query} as unknown as Pick<PoolClient,'query'>;
export async function revalidateMetricInputRecord(item:WBRecord){const result=await query<Row>(`SELECT ${columns} FROM wb_records r LEFT JOIN wb_record_secrets s ON s.record_id=r.id WHERE r.kind='metrics' AND r.id=$1 AND r.revision=$2 AND r.deleted_at IS NULL`,[item.id,item.revision]);return result.rows[0]?(await decorateMetrics([present(result.rows[0])],reader))[0]:{...item,metricInputVerification:undefined};}
export async function projectMetricInputRecords(items:WBRecord[]){return decorateMetrics(items,reader);}
async function proofAccountRevision(client:PoolClient,accountId:unknown){if(typeof accountId!=='string')return null;return (await client.query<{revision:number}>("SELECT revision FROM wb_records WHERE kind='accounts' AND id=$1 AND deleted_at IS NULL FOR SHARE",[accountId])).rows[0]?.revision??null;}
const ownerAccountFields=['agentPublishPolicy','connectorId','platform','handle','username','externalId'] as const;
function protectAccountConfiguration(kind:RecordKind,data:RecordData,actor:Actor,previous:RecordData={}){
  if(kind==='accounts'&&actor.type!=='owner'&&ownerAccountFields.some(field=>JSON.stringify(data[field])!==JSON.stringify(previous[field])))throw new WorkbenchError(403,'账号发布授权、连接器和平台身份只能由所有者配置。','account_config_owner_required');
}
const importedObject=(value:unknown):RecordData|null=>value&&typeof value==='object'&&!Array.isArray(value)?value as RecordData:null;
/** Derived-image review provenance is server controlled, including for Owner PATCH.
 * Any later draft revision invalidates review; ordinary historical imports stay unchanged. */
function protectDerivedImport(kind:RecordKind,data:RecordData,previous?:RecordData){
  if(kind!=='variants')return;
  // A confirmation is minted only by the Owner review service, never supplied
  // through record creation, PATCH, or replacement. Every later revision clears it.
  if(previous&&canonical(data.xRenderReview)!==canonical(previous.xRenderReview))throw new WorkbenchError(403,'派生图片复核证明只能通过专用操作修改。','derived_review_protected');
  delete data.xRenderReview;
  const before=importedObject(previous?.editorImport),after=importedObject(data.editorImport),derivedBefore=before?.derivedReviewRequired===true,derivedAfter=after?.derivedReviewRequired===true;
  if(previous){
    if(derivedBefore&&canonical(after)!==canonical(before)||!derivedBefore&&derivedAfter)throw new WorkbenchError(403,'派生图片复核标记只能通过专用操作修改。','derived_review_protected');
    if(derivedBefore&&before?.requiresMaterials!==true){const next:RecordData={...before,requiresMaterials:true};delete next.materialsReview;data.editorImport=next;}
  }else if(derivedAfter){const next:RecordData={...after,requiresMaterials:true};delete next.materialsReview;data.editorImport=next;}
}
const validId=(id:string)=>/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/.test(id);
function validateKind(kind:string):asserts kind is RecordKind{if(!isRecordKind(kind))throw new WorkbenchError(404,'资源类型不存在。','not_found');}
export function validateRecordData(kind:RecordKind,data:RecordData){
  if(!data||typeof data!=='object'||Array.isArray(data)||Buffer.byteLength(JSON.stringify(data))>1_500_000)throw new WorkbenchError(400,'数据必须是有效对象，且不能超过1.5MB。','invalid_data');
  if(kind==='formatPresets'){try{normalizeWechatPreset(data);}catch(error){throw new WorkbenchError(400,error instanceof Error?error.message:'无效的排版预设。','invalid_format_preset');}}
  const titleRequired=['articles','topics','projects','tasks'].includes(kind),nameRequired=['accounts','sources','models','connectors','search'].includes(kind);
  if(titleRequired&&(typeof data.title!=='string'||!data.title.trim()||data.title.length>1000))throw new WorkbenchError(400,'请填写有效标题。','title_required');
  if(nameRequired&&(typeof data.name!=='string'||!data.name.trim()||data.name.length>300))throw new WorkbenchError(400,'请填写有效名称。','name_required');
  if(kind==='variants'&&(typeof data.projectId!=='string'||!data.projectId||typeof data.platform!=='string'||!data.platform))throw new WorkbenchError(400,'平台稿件需要关联创作项目和平台。','invalid_variant');
  if(kind==='publicationBatches'){
    if(typeof data.projectId!=='string'||!validId(data.projectId)||!Array.isArray(data.rows)||data.rows.length<1||data.rows.length>10)throw new WorkbenchError(400,'批次项目或分发行无效。','invalid_publication_batch');
    const ids=new Set<string>();for(const row of data.rows){
      if(!row||typeof row!=='object'||Array.isArray(row)||typeof row.rowId!=='string'||!/^row-(?:[1-9]|10)$/.test(row.rowId)||ids.has(row.rowId)||typeof row.variantId!=='string'||!validId(row.variantId)||typeof row.accountId!=='string'||!validId(row.accountId))throw new WorkbenchError(400,'批次分发行无效。','invalid_publication_batch');
      ids.add(row.rowId);
    }
  }
  if(kind==='metrics'&&(typeof data.accountId!=='string'||!data.accountId))throw new WorkbenchError(400,'指标需要关联账号。','invalid_metric');
  const optionalId=(field:string)=>{const value=data[field];if(value!==undefined&&value!==null&&value!==''&&(typeof value!=='string'||!validId(value)))throw new WorkbenchError(400,'关联记录标识无效。','invalid_reference');};
  const idList=(field:string,maximum:number)=>{const value=data[field];if(value!==undefined&&(!Array.isArray(value)||value.length>maximum||value.some(id=>typeof id!=='string'||!validId(id))))throw new WorkbenchError(400,'关联记录列表无效。','invalid_reference');};
  if(kind==='metrics')for(const field of ['accountId','taskId','variantId','projectId','sourceAssetId'])optionalId(field);
  if(kind==='analyses'){optionalId('accountId');idList('metricIds',500);}
  if(kind==='topics'){optionalId('analysisId');idList('articleIds',100);idList('accountIds',100);}
  if(kind==='projects'){optionalId('topicId');idList('accountIds',100);}
  if(kind==='tasks'&&data.type!=='publish'){for(const field of ['topicId','projectId','accountId'])optionalId(field);idList('accountIds',100);}
  if(['topics','projects'].includes(kind)||kind==='tasks'&&data.type!=='publish'){optionalId('analysisId');idList('metricIds',500);}
  if(kind==='sources'&&(typeof data.url!=='string'||!/^https?:\/\//i.test(data.url)))throw new WorkbenchError(400,'RSS 来源需要 http/https 地址。','invalid_source');
  if(['models','connectors','search'].includes(kind)){
    for(const [key,value]of Object.entries(data))if(typeof value==='string'&&/(url|endpoint)$/i.test(key)&&/^https?:\/\//i.test(value)){
      let address:URL;try{address=new URL(value);}catch{throw new WorkbenchError(400,'服务地址无效。','invalid_service_url');}
      if(address.username||address.password||[...address.searchParams.keys()].some(name=>/^(key|api[_-]?key|access[_-]?token|token|secret|password)$/i.test(name)))throw new WorkbenchError(400,'服务地址中不能嵌入凭据；请使用独立密钥字段。','credentials_in_service_url');
    }
  }
}
type ReferenceRow={id:string;kind:RecordKind;data:RecordData};
export async function validateRecordReferences(kind:RecordKind,data:RecordData,read:(ids:string[],kind?:RecordKind)=>Promise<ReferenceRow[]>){
  const links:Array<[string,RecordKind]>=[];
  const add=(value:unknown,target:RecordKind)=>{if(value===undefined||value===null||value==='')return;if(typeof value!=='string'||!validId(value))throw new WorkbenchError(400,'关联记录标识无效。','invalid_reference');links.push([value,target]);};
  if(kind==='topics'){if(data.articleIds!==undefined){if(!Array.isArray(data.articleIds)||data.articleIds.length>100)throw new WorkbenchError(400,'选题材料列表无效。','invalid_reference');for(const id of data.articleIds)add(id,'articles');}add(data.analysisId,'analyses');}
  if(kind==='projects')add(data.topicId,'topics');
  if(kind==='variants'){add(data.projectId,'projects');add(data.accountId,'accounts');}
  if(kind==='metrics'){add(data.accountId,'accounts');add(data.taskId,'tasks');add(data.variantId,'variants');add(data.projectId,'projects');add(data.sourceAssetId,'assets');}
  if(kind==='analyses'){add(data.accountId,'accounts');if(Array.isArray(data.metricIds))for(const id of data.metricIds)add(id,'metrics');}
  const ordinaryTask=kind==='tasks'&&data.type!=='publish';
  if(['topics','projects'].includes(kind)||ordinaryTask){add(data.analysisId,'analyses');if(Array.isArray(data.metricIds))for(const id of data.metricIds)add(id,'metrics');}
  if(ordinaryTask){add(data.topicId,'topics');add(data.projectId,'projects');add(data.accountId,'accounts');}
  if((['topics','projects'].includes(kind)||ordinaryTask)&&data.accountIds!==undefined){if(!Array.isArray(data.accountIds)||data.accountIds.length>100)throw new WorkbenchError(400,'账号列表无效。','invalid_reference');for(const id of data.accountIds)add(id,'accounts');}
  if(!links.length)return;
  type Reference=ReferenceRow;
  // Read only relationship fields, not linked content or secrets. Validation does
  // not grant the writer any read scope and never returns these internal rows.
  const rows=await read([...new Set(links.map(([id])=>id))]),cache=new Map(rows.map(row=>[row.kind+':'+row.id,row]));
  const missing=(id:string,target:RecordKind)=>new WorkbenchError(400,'引用的材料、内容、项目或账号不存在。','missing_reference',{id,kind:target});
  for(const [id,target]of links)if(!cache.has(target+':'+id))throw missing(id,target);
  const linked=(field:string,target:RecordKind)=>typeof data[field]==='string'&&data[field]?cache.get(target+':'+data[field]):undefined;
  const load=async(id:unknown,target:RecordKind)=>{
    if(typeof id!=='string'||!validId(id))throw new WorkbenchError(400,'关联内容缺少可核对的来源项目。','reference_mismatch');
    let row=cache.get(target+':'+id);
    if(!row){const found=await read([id],target);row=found[0];if(!row)throw missing(id,target);cache.set(target+':'+id,row);}return row;
  };
  const mismatch=()=>new WorkbenchError(400,'所选内容关联互相矛盾，请重新核对发布任务、平台稿与项目。','reference_mismatch');
  const accountMismatch=()=>new WorkbenchError(400,'所选内容与指标或任务的目标账号不一致。','reference_account_mismatch');
  const projectAccount=(project:Reference|undefined,accountIds:string[])=>{const allowed=project?.data.accountIds;if(Array.isArray(allowed)&&allowed.length&&accountIds.some(id=>!allowed.includes(id)))throw accountMismatch();};
  if(kind==='metrics'){
    const accountId=data.accountId as string,task=linked('taskId','tasks'),variant=linked('variantId','variants'),project=linked('projectId','projects');
    if(task){if(task.data.type!=='publish')throw new WorkbenchError(400,'内容指标只能关联真实发布任务，普通运营待办不是发布内容。','invalid_metric_task');if(task.data.accountId!==accountId)throw accountMismatch();}
    if(variant?.data.accountId&&variant.data.accountId!==accountId)throw accountMismatch();
    projectAccount(project,[accountId]);
    if(task&&variant&&task.data.variantId!==variant.id)throw mismatch();
    if(variant&&project&&variant.data.projectId!==project.id)throw mismatch();
    if(task&&project){
      if(task.data.projectId&&task.data.projectId!==project.id)throw mismatch();
      if(task.data.variantId){const taskVariant=await load(task.data.variantId,'variants');if(taskVariant.data.projectId!==project.id)throw mismatch();}
      else if(task.data.projectId!==project.id)throw mismatch();
    }
  }
  if(kind==='analyses'&&data.accountId&&Array.isArray(data.metricIds))for(const id of data.metricIds){const metric=cache.get('metrics:'+id);if(metric?.data.accountId!==data.accountId)throw accountMismatch();}
  if(ordinaryTask){
    const project=linked('projectId','projects'),topic=linked('topicId','topics'),accountId=typeof data.accountId==='string'?data.accountId:'',accountIds=Array.isArray(data.accountIds)?data.accountIds as string[]:[];
    if(accountId&&accountIds.length&&!accountIds.includes(accountId))throw accountMismatch();
    if(project&&topic&&project.data.topicId&&project.data.topicId!==topic.id)throw mismatch();
    projectAccount(project,[...new Set([accountId,...accountIds].filter(Boolean))]);
  }
}
async function references(kind:RecordKind,data:RecordData,client:PoolClient){
 const lookup='SELECT id,kind,jsonb_build_object(\'type\',data->\'type\',\'accountId\',data->\'accountId\',\'accountIds\',data->\'accountIds\',\'projectId\',data->\'projectId\',\'variantId\',data->\'variantId\',\'topicId\',data->\'topicId\') AS data FROM wb_records WHERE deleted_at IS NULL';
 return validateRecordReferences(kind,data,async(ids,target)=>(await client.query<ReferenceRow>(lookup+' AND id=ANY($1::text[]) AND ($2::text IS NULL OR kind=$2) FOR SHARE',[ids,target||null])).rows);
}
async function auditRow(client:PoolClient,actor:Actor,action:string,kind:RecordKind,id:string,details:RecordData={}){await client.query('INSERT INTO wb_audit(id,actor_id,actor_type,actor_name,action,resource_kind,resource_id,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)',[randomUUID(),actor.id,actor.type,actor.name,action,kind,id,JSON.stringify(details)]);}
function permission(actor:Actor,kind:RecordKind,write=false){validateKind(kind);if(kind==='publicationBatches')requireOwner(actor);assertScope(actor,`${kind}:${write?'write':'read'}`);if(write&&['models','connectors','search'].includes(kind))requireOwner(actor);}
export async function listRecords(kind:RecordKind,actor:Actor,options:{limit?:number;offset?:number;q?:string;includeDeleted?:boolean}={}):Promise<WBRecord[]>{
  permission(actor,kind);await ensureWorkbenchSchema();if(options.includeDeleted)requireOwner(actor);
  const result=await query<Row>(`SELECT ${columns} FROM wb_records r LEFT JOIN wb_record_secrets s ON s.record_id=r.id WHERE r.kind=$1 ${options.includeDeleted?'':'AND r.deleted_at IS NULL'} AND ($2::text='' OR (CASE WHEN r.kind='metrics' THEN r.data-'_metricInputProof' ELSE r.data END)::text ILIKE $2) ORDER BY r.updated_at DESC,r.id LIMIT $3 OFFSET $4`,[kind,options.q?`%${options.q.slice(0,200)}%`:'',Math.min(Math.max(options.limit??500,1),2000),Math.max(options.offset??0,0)]);return projectArticleSources(await decorateMetrics(result.rows.map(present),reader),actor);
}
/** Stable-ID traversal for the interactive workbench. The cursor avoids moving rows
 * across pages when updated_at changes. Multiple requests are not a DB snapshot. */
export async function scanRecords(kind:RecordKind,actor:Actor,options:{limit:number;after:string}):Promise<WBRecord[]>{
  permission(actor,kind);await ensureWorkbenchSchema();if(!Number.isInteger(options.limit)||options.limit<1||options.limit>500||typeof options.after!=='string'||options.after!==''&&!validId(options.after))throw new WorkbenchError(400,'分页游标无效。','invalid_pagination');
  const result=await query<Row>(`SELECT ${columns} FROM wb_records r LEFT JOIN wb_record_secrets s ON s.record_id=r.id WHERE r.kind=$1 AND r.deleted_at IS NULL AND r.id COLLATE "C">$2 COLLATE "C" ORDER BY r.id COLLATE "C" LIMIT $3`,[kind,options.after,options.limit]);return projectArticleSources(await decorateMetrics(result.rows.map(present),reader),actor);
}
/** Low-memory change detector. It flags changed record identity/revision/timestamp
 * between requests; a matching fingerprint is not a transactional snapshot proof. */
export async function getRecordScanVersions(actor:Actor){
  await ensureWorkbenchSchema();const rows=(await query<{kind:RecordKind;count:string;fingerprint:string}>(`SELECT kind,COUNT(*)::text AS count,COALESCE(SUM(hashtextextended(id||':'||revision::text||':'||updated_at::text,0)::numeric),0)::text AS fingerprint FROM wb_records WHERE deleted_at IS NULL GROUP BY kind`)).rows;
  const versions=Object.fromEntries(rows.filter(row=>actor.type==='owner'||row.kind!=='publicationBatches'&&(actor.scopes.includes(`${row.kind}:read`)||actor.scopes.includes('*'))).map(row=>[row.kind,{count:Number(row.count),fingerprint:row.fingerprint}]));
  if(versions.articles){const [origins]=(await query<{count:string;fingerprint:string}>(`SELECT COUNT(*)::text AS count,COALESCE(SUM(hashtextextended(k.key||':'||COALESCE(k.article_id,'')||':'||k.source_id||':'||k.details::text,0)::numeric),0)::text AS fingerprint FROM wb_article_ingest_keys k JOIN wb_records r ON r.id=k.article_id AND r.kind='articles' AND r.deleted_at IS NULL WHERE k.kind='origin'`)).rows;versions.articles.fingerprint+=':'+origins.count+':'+origins.fingerprint;}
  return versions;
}
export async function getRecord(kind:RecordKind,id:string,actor:Actor):Promise<WBRecord>{
  permission(actor,kind);await ensureWorkbenchSchema();const result=await query<Row>(`SELECT ${columns} FROM wb_records r LEFT JOIN wb_record_secrets s ON s.record_id=r.id WHERE r.kind=$1 AND r.id=$2 AND r.deleted_at IS NULL`,[kind,id]);if(!result.rows[0])throw new WorkbenchError(404,'记录不存在。','not_found');return (await projectArticleSources(await decorateMetrics([present(result.rows[0])],reader),actor))[0];
}
async function saveSecrets(client:PoolClient,id:string,changes:Record<string,string|null>){
  if(!Object.keys(changes).length)return;
  const old=await client.query('SELECT encrypted FROM wb_record_secrets WHERE record_id=$1',[id]);
  const values=old.rows[0]?decryptSecrets(old.rows[0].encrypted):{};
  for(const [key,value]of Object.entries(changes)){if(value===null||value==='')delete values[key];else values[key]=value;}
  const names=Object.keys(values).sort();
  if(!names.length){await client.query('DELETE FROM wb_record_secrets WHERE record_id=$1',[id]);return;}
  await client.query('INSERT INTO wb_record_secrets(record_id,encrypted,names) VALUES($1,$2,$3::jsonb) ON CONFLICT(record_id) DO UPDATE SET encrypted=EXCLUDED.encrypted,names=EXCLUDED.names,updated_at=NOW()',[id,encryptSecrets(values),JSON.stringify(names)]);
}
async function insideRecord(client:PoolClient,id:string){const result=await client.query<Row>(`SELECT ${columns} FROM wb_records r LEFT JOIN wb_record_secrets s ON s.record_id=r.id WHERE r.id=$1`,[id]);return (await decorateMetrics([present(result.rows[0])],client))[0];}
async function existingArticleTopic(client:PoolClient,articleId:string,revision:number){
  const article=await client.query<{revision:number}>("SELECT revision FROM wb_records WHERE id=$1 AND kind='articles' AND deleted_at IS NULL FOR UPDATE",[articleId]);
  if(!article.rows[0]||article.rows[0].revision!==revision)throw new WorkbenchError(409,'素材已变化或不存在，请刷新后重新核对。','revision_conflict');
  const existing=await client.query<{id:string}>("SELECT id FROM wb_records WHERE kind='topics' AND deleted_at IS NULL AND jsonb_typeof(data->'articleIds')='array' AND data->'articleIds' @> jsonb_build_array($1::text) ORDER BY id LIMIT 2 FOR SHARE",[articleId]);
  if(existing.rows.length>1)throw new WorkbenchError(409,'这条素材关联多个选题，请到选题中心选择。','multiple_article_topics');
  return existing.rows.length?insideRecord(client,existing.rows[0].id):null;
}
/** Check under the article lock; callers must recheck within creation. */
export async function findArticleTopic(articleId:string,revision:number,actor:Actor){
  permission(actor,'articles');permission(actor,'topics');await ensureWorkbenchSchema();
  if(!validId(articleId)||!Number.isSafeInteger(revision)||revision<1)throw new WorkbenchError(400,'素材关联条件无效。','invalid_reference');
  return withTransaction(client=>existingArticleTopic(client,articleId,revision));
}
async function existingTopicProject(client:PoolClient,topicId:string,revision:number){
  const topic=await client.query<{revision:number}>("SELECT revision FROM wb_records WHERE id=$1 AND kind='topics' AND deleted_at IS NULL FOR UPDATE",[topicId]);
  if(!topic.rows[0]||topic.rows[0].revision!==revision)throw new WorkbenchError(409,'选题已变化或不存在，请重新读取后再开始创作。','revision_conflict');
  const existing=await client.query<{id:string}>("SELECT id FROM wb_records WHERE kind='projects' AND deleted_at IS NULL AND data->>'topicId'=$1 ORDER BY id LIMIT 2 FOR SHARE",[topicId]);
  if(existing.rows.length>1)throw new WorkbenchError(409,'此选题关联多个创作项目，请人工选择现有项目。','multiple_topic_projects');
  return existing.rows.length?insideRecord(client,existing.rows[0].id):null;
}
/** Check the shared action under the topic lock; a caller must recheck at insertion. */
export async function findTopicProject(topicId:string,revision:number,actor:Actor){
  permission(actor,'topics');permission(actor,'projects');await ensureWorkbenchSchema();
  if(!validId(topicId)||!Number.isSafeInteger(revision)||revision<1)throw new WorkbenchError(400,'选题创建条件无效。','invalid_reference');
  return withTransaction(client=>existingTopicProject(client,topicId,revision));
}
async function insideReceipt(client:PoolClient,item:WBRecord){const result=await client.query<Row>(`SELECT ${columns} FROM wb_records r LEFT JOIN wb_record_secrets s ON s.record_id=r.id WHERE r.kind='metrics' AND r.id=$1 AND r.revision=$2 AND r.deleted_at IS NULL`,[item.id,item.revision]);return result.rows[0]?(await decorateMetrics([present(result.rows[0])],client))[0]:{...item,metricInputVerification:undefined};}
/** Service preconditions; callers exposing them must validate the allowed kinds and shape. */
async function expectedReferences(client:PoolClient,expected:NonNullable<Options['expectedReferences']>){
  if(expected.length>501||expected.some(item=>!validId(item.id)||!isRecordKind(item.kind)||!Number.isInteger(item.revision)||item.revision<1))throw new WorkbenchError(400,'来源修订条件无效。','invalid_reference');
  if(!expected.length)return;
  const rows=(await client.query<{id:string;kind:RecordKind;revision:number}>('SELECT id,kind,revision FROM wb_records WHERE id=ANY($1::text[]) AND deleted_at IS NULL ORDER BY id FOR SHARE',[[...new Set(expected.map(item=>item.id))]])).rows;
  for(const item of expected){const current=rows.find(row=>row.id===item.id&&row.kind===item.kind);if(!current||current.revision!==item.revision)throw new WorkbenchError(409,'关联来源已变化，请重新读取并核对后再操作。','revision_conflict',{id:item.id,kind:item.kind,expectedRevision:item.revision,currentRevision:current?.revision??null});}
}
export async function createRecord(kind:RecordKind,data:RecordData,actor:Actor,options:Options={}):Promise<WBRecord>{
  permission(actor,kind,true);await ensureWorkbenchSchema();const separated=separateSecrets(data,options.secrets);validateRecordData(kind,separated.data);
  if(kind==='metrics'){if(Object.hasOwn(separated.data,'_metricInputProof'))throw new WorkbenchError(403,'输入无损证明只能通过专用更正操作生成。','metric_evidence_immutable');separated.data.metricUnverifiedAfterCreate=true;rejectNegativeZero(separated.data.values);rejectNegativeZero(separated.data.metrics);}
  if(kind==='publicationBatches'){
    if(!options.allowPublicationBatchMutation)throw new WorkbenchError(403,'批次必须通过专用分发流程创建。','publication_batch_required');
    separated.data._publicationBatchTrusted=true;separated.data._publicationBatchOwner=actor.id;
  }
  protectDerivedImport(kind,separated.data);
  protectAccountConfiguration(kind,separated.data,actor);
  if(kind==='tasks'&&separated.data.type==='publish'){
    if(!options.allowPublicationMutation)throw new WorkbenchError(403,'发布任务必须通过发布预检与确认流程创建。','publication_prepare_required');
    separated.data._publicationTrusted=true;
    separated.data._publicationPreparedBy=actor.id;
    separated.data._publicationPreparedAt=new Date().toISOString();
  }
  if(actor.type!=='owner'&&Object.keys(separated.secrets).length)throw new WorkbenchError(403,'Agent 不能写入平台或模型密钥。','owner_required');
  const id=options.id||randomUUID();if(!validId(id))throw new WorkbenchError(400,'记录标识无效。','invalid_id');
  const key=options.idempotencyKey;if(key&&(key.length<8||key.length>200))throw new WorkbenchError(400,'幂等键需要8至200个字符。','invalid_idempotency_key');
  const operation=`records.create:${kind}`,fingerprint=createHash('sha256').update(canonical({data,secretChanges:options.secrets??null,...(options.fingerprintContext!==undefined?{context:options.fingerprintContext}:{}),...(options.metricInputValues?{metricInputValues:options.metricInputValues,metricProofAccountRevision:options.metricProofAccountRevision??null}:{})})).digest('hex');
  try{return await withTransaction(async client=>{
    if(kind==='metrics')await lockMetricMutations(client);
    // Serialize only the shared one-click article-to-topic action. Explicit
    // generic topic creation remains available for distinct editorial angles.
    if(options.articleTopicGuard){
      const guard=options.articleTopicGuard;
      if(kind!=='topics'||!Array.isArray(separated.data.articleIds)||separated.data.articleIds.length!==1||separated.data.articleIds[0]!==guard.articleId||!validId(guard.articleId)||!Number.isSafeInteger(guard.revision)||guard.revision<1)throw new WorkbenchError(400,'素材关联条件无效。','invalid_reference');
      const existing=await existingArticleTopic(client,guard.articleId,guard.revision);
      if(existing){guard.reused=true;return existing;}
    }
    // Serialize the shared topic-to-project action across owners and agents.
    // Generic project creation is intentionally not prohibited by this guard.
    if(options.topicProjectGuard){
      const guard=options.topicProjectGuard;
      if(kind!=='projects'||separated.data.topicId!==guard.topicId||!validId(guard.topicId)||!Number.isSafeInteger(guard.revision)||guard.revision<1)throw new WorkbenchError(400,'选题创建条件无效。','invalid_reference');
      const existing=await existingTopicProject(client,guard.topicId,guard.revision);
      if(existing){guard.reused=true;return existing;}
      if(options.expectedReferences)await expectedReferences(client,options.expectedReferences);
    }
    if(key){
      const reservation=await client.query('INSERT INTO wb_idempotency(actor_id,operation,key,fingerprint) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING key',[actor.id,operation,key,fingerprint]);
      if(!reservation.rows.length){const existing=await client.query('SELECT fingerprint,result FROM wb_idempotency WHERE actor_id=$1 AND operation=$2 AND key=$3',[actor.id,operation,key]);const entry=existing.rows[0];if(entry.fingerprint!==fingerprint)throw new WorkbenchError(409,'此幂等键已用于不同内容。','idempotency_conflict');if(options.rejectIdempotencyReplay)throw new WorkbenchError(409,'记录标识已经存在。','record_exists');const saved=entry.result as WBRecord;return kind==='metrics'?await insideReceipt(client,saved):saved;}
    }
    if(options.expectedReferences&&!options.topicProjectGuard)await expectedReferences(client,options.expectedReferences);
    await references(kind,separated.data,client);
    if(options.metricImportSource){
      const source=options.metricImportSource;if(kind!=='metrics'||source.accountId!==separated.data.accountId||!/^[a-f0-9]{64}$/.test(source.sourceHash)||!Number.isSafeInteger(source.sourceRow)||source.sourceRow<1||source.sourceRow>1000)throw new WorkbenchError(400,'指标来源标识无效，请重新预览。','invalid_metric_import_source');
      await assertNoArchivedMetricSource(client,{accountId:source.accountId,hash:source.sourceHash,row:source.sourceRow});
      const existing=await client.query<{id:string}>("SELECT id FROM wb_records WHERE kind='metrics' AND deleted_at IS NULL AND data->>'accountId'=$1 AND data->>'importSourceTextHash'=$2 AND data->>'importSourceRow'=$3 ORDER BY id LIMIT 101",[source.accountId,source.sourceHash,String(source.sourceRow)]);
      if(existing.rows.length>100)throw new WorkbenchError(409,'同一来源记录过多，无法完整核对，请先整理数据。','metric_import_source_changed');
      if(!source.allowSeparate&&existing.rows.length)throw new WorkbenchError(409,'同一来源文件行已有记录，请刷新并核对后决定是否另存。','metric_import_source_conflict');
      if(source.allowSeparate&&(!existing.rows.length||existing.rows.some(row=>!source.reviewIds.includes(row.id))))throw new WorkbenchError(409,'待核对的来源记录已变化或尚未完整载入，请重新预览。','metric_import_source_changed');
      const sourceKey=createHash('sha256').update(canonical({accountId:source.accountId,sourceHash:source.sourceHash,sourceRow:source.sourceRow,existingIds:existing.rows.map(row=>row.id)})).digest('hex');
      const reserved=await client.query("INSERT INTO wb_idempotency(actor_id,operation,key,fingerprint) VALUES($1,'records.metrics.import-source-v2',$2,$3) ON CONFLICT DO NOTHING RETURNING key",[actor.id,sourceKey,sourceKey]);
      if(!reserved.rows.length)throw new WorkbenchError(409,'同一来源文件行已有处理回执，请刷新核对；未新增记录。','metric_import_source_conflict');
    }else if(kind==='metrics')await assertUnoccupiedMetricSource(client,metricSourceCandidate(separated.data));
    if(options.metricInputValues&&Object.keys(options.metricInputValues).length){if(kind!=='metrics'||!Number.isSafeInteger(options.metricProofAccountRevision)||Number(options.metricProofAccountRevision)<1)throw new WorkbenchError(400,'数字声明需要已核对的账号修订。','invalid_metric_input_proof');const installation=await metricProofInstallation(client,true),accountRevision=await proofAccountRevision(client,separated.data.accountId);if(accountRevision!==options.metricProofAccountRevision)throw new WorkbenchError(409,'账号已变化，请重新核对账号后声明。','revision_conflict');const state=updateMetricInputProofs(id,1,{},separated.data,actor,installation,accountRevision,options.metricInputValues,new Set());if(state)separated.data._metricInputProof=state;}
    await client.query('INSERT INTO wb_records(id,kind,data) VALUES($1,$2,$3::jsonb)',[id,kind,JSON.stringify(separated.data)]);
    await saveSecrets(client,id,separated.secrets);
    await client.query('INSERT INTO wb_record_versions(record_id,revision,data,actor_id) VALUES($1,1,$2::jsonb,$3)',[id,JSON.stringify(separated.data),actor.id]);
    await auditRow(client,actor,'record.created',kind,id);
    const item=await insideRecord(client,id);if(key)await client.query('UPDATE wb_idempotency SET result=$4::jsonb WHERE actor_id=$1 AND operation=$2 AND key=$3',[actor.id,operation,key,JSON.stringify(item)]);return item;
  });}catch(error){if((error as {code?:string}).code==='23505')throw new WorkbenchError(409,'记录标识已经存在。','record_exists');throw error;}
}
export async function updateRecord(kind:RecordKind,id:string,data:RecordData,revision:number,actor:Actor,options:{secrets?:unknown;replace?:boolean;allowPublicationMutation?:boolean;allowPublicationBatchMutation?:boolean;allowMetricCorrection?:boolean;metricInputValues?:Record<string,string>;metricProofAccountRevision?:number;metricInputInvalidatedKeys?:string[];metricCorrectionRequest?:{key:string;fingerprint:string}}={}):Promise<WBRecord>{
  permission(actor,kind,true);await ensureWorkbenchSchema();if(!Number.isInteger(revision)||revision<1)throw new WorkbenchError(400,'请提供记录的当前修订号。','revision_required');
  if(kind==='publicationBatches'&&!options.allowPublicationBatchMutation)throw new WorkbenchError(403,'批次只能通过专用分发流程修改。','publication_batch_required');
  const separated=separateSecrets(data,options.secrets);if(actor.type!=='owner'&&Object.keys(separated.secrets).length)throw new WorkbenchError(403,'Agent 不能写入平台或模型密钥。','owner_required');
  if(kind==='metrics'){rejectNegativeZero(separated.data.values);rejectNegativeZero(separated.data.metrics);}
  return withTransaction(async client=>{
    if(kind==='metrics')await lockMetricMutations(client);
    const receipt=options.metricCorrectionRequest,operation='metrics.correction:'+id;
    if(receipt){if(kind!=='metrics'||!options.allowMetricCorrection||receipt.key.length<8||receipt.key.length>200||!/^[a-f0-9]{64}$/.test(receipt.fingerprint))throw new WorkbenchError(400,'更正请求标识无效。','invalid_idempotency_key');const reservation=await client.query('INSERT INTO wb_idempotency(actor_id,operation,key,fingerprint) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING key',[actor.id,operation,receipt.key,receipt.fingerprint]);if(!reservation.rows.length){const previous=(await client.query('SELECT fingerprint,result FROM wb_idempotency WHERE actor_id=$1 AND operation=$2 AND key=$3',[actor.id,operation,receipt.key])).rows[0];if(previous.fingerprint!==receipt.fingerprint)throw new WorkbenchError(409,'此幂等键已用于不同更正。','idempotency_conflict');return insideReceipt(client,previous.result as WBRecord);}}
    const old=await client.query<Row>('SELECT * FROM wb_records WHERE id=$1 AND kind=$2 AND deleted_at IS NULL FOR UPDATE',[id,kind]);const row=old.rows[0];if(!row)throw new WorkbenchError(404,'记录不存在。','not_found');if(row.revision!==revision)throw new WorkbenchError(409,'内容已被其他操作更新，请刷新后重试。','revision_conflict',{currentRevision:row.revision});
    const merged=options.replace?separated.data:{...row.data,...separated.data};protectDerivedImport(kind,merged,row.data);validateRecordData(kind,merged);protectAccountConfiguration(kind,merged,actor,row.data);
    if(kind==='metrics'){
      if(Object.hasOwn(separated.data,'_metricInputProof'))throw new WorkbenchError(403,'输入无损证明只能通过专用更正操作生成。','metric_evidence_immutable');
      if(options.replace)for(const field of ['_metricInputProof','metricUnverifiedAfterCreate','metricUnverifiedAfterRestore'])if(!Object.hasOwn(merged,field)&&Object.hasOwn(row.data,field))merged[field]=row.data[field];
      for(const field of ['origin','rawSource','importFingerprintVersion','sourceNumberTokens','sourceNumberTokensBasis','priorSourceNumberTokens','correction','_metricInputProof','metricUnverifiedAfterCreate','metricUnverifiedAfterRestore'])if(!(field==='correction'&&options.allowMetricCorrection)&&JSON.stringify(row.data[field])!==JSON.stringify(merged[field]))throw new WorkbenchError(403,'指标原始来源和更正记录不可通过通用接口改写。','metric_evidence_immutable');
      if(Object.hasOwn(separated.data,'metricUnverifiedAfterUpdate')&&separated.data.metricUnverifiedAfterUpdate!==row.data.metricUnverifiedAfterUpdate)throw new WorkbenchError(403,'指标数值核验状态不能由通用接口指定。','metric_evidence_immutable');
      if(row.data.metricUnverifiedAfterUpdate!==undefined&&row.data.metricUnverifiedAfterUpdate!==null&&row.data.metricUnverifiedAfterUpdate!==false||!options.allowMetricCorrection&&(['values','metrics'].some(field=>Object.hasOwn(separated.data,field))||['metricPrecision','approximate'].some(field=>JSON.stringify(row.data[field])!==JSON.stringify(merged[field]))))merged.metricUnverifiedAfterUpdate=true;
      if(options.metricInputValues&&!options.allowMetricCorrection)throw new WorkbenchError(403,'输入证明只能由专用更正操作创建。','metric_evidence_immutable');
      const inputs=options.metricInputValues||{},installation=Object.keys(inputs).length?await metricProofInstallation(client,true):null,accountRevision=Object.keys(inputs).length?await proofAccountRevision(client,merged.accountId):null,invalidated=!options.allowMetricCorrection&&['values','metrics'].some(field=>Object.hasOwn(separated.data,field))?'all':new Set(options.metricInputInvalidatedKeys||[]);
      if(Object.keys(inputs).length&&(!Number.isSafeInteger(options.metricProofAccountRevision)||Number(options.metricProofAccountRevision)<1||accountRevision!==options.metricProofAccountRevision))throw new WorkbenchError(409,'账号已变化或尚未核对，请重新读取账号后声明。','revision_conflict');
      if(row.data._metricInputProof||Object.keys(inputs).length){const state=updateMetricInputProofs(id,revision+1,row.data,merged,actor,installation,accountRevision,inputs,invalidated);if(state)merged._metricInputProof=state;else delete merged._metricInputProof;}
    }
    if(kind==='metrics'){const previous=metricSourceCandidate(row.data),next=metricSourceCandidate(merged);if(previous&&(!sameMetricSource(previous,next)||['accountId','importSourceTextHash','importSourceRow'].some(field=>row.data[field]!==merged[field])))throw new WorkbenchError(409,'已记录的指标来源不能通过通用编辑清除或改写；请保留来源后再保存。','metric_import_source_invalidated');if(next&&!sameMetricSource(previous,next))await assertUnoccupiedMetricSource(client,next,id);}
    if(kind==='publicationBatches'&&(row.data._publicationBatchTrusted!==true||row.data._publicationBatchOwner!==actor.id||merged._publicationBatchTrusted!==true||merged._publicationBatchOwner!==actor.id||row.data.executionDisabled===true))throw new WorkbenchError(409,'此批次不能执行，请重新准备。','publication_batch_untrusted');
    if(kind==='tasks'&&(row.data.type==='publish'||merged.type==='publish')&&!options.allowPublicationMutation){
      const editable=new Set(['title','note','notes','description','tags']);
      const fields=new Set([...Object.keys(row.data),...Object.keys(merged)]);
      if([...fields].some(field=>!editable.has(field)&&JSON.stringify(row.data[field])!==JSON.stringify(merged[field])))throw new WorkbenchError(403,'发布快照、目标和执行状态只能通过专用发布操作修改。','publication_task_immutable');
    }
    await references(kind,merged,client);
    await client.query('UPDATE wb_records SET data=$3::jsonb,revision=revision+1,updated_at=NOW() WHERE id=$1 AND revision=$2',[id,revision,JSON.stringify(merged)]);
    await saveSecrets(client,id,separated.secrets);
    await client.query('INSERT INTO wb_record_versions(record_id,revision,data,actor_id) VALUES($1,$2,$3::jsonb,$4)',[id,revision+1,JSON.stringify(merged),actor.id]);
    await auditRow(client,actor,'record.updated',kind,id,{revision:revision+1});const item=await insideRecord(client,id);if(receipt)await client.query('UPDATE wb_idempotency SET result=$4::jsonb WHERE actor_id=$1 AND operation=$2 AND key=$3',[actor.id,operation,receipt.key,JSON.stringify(item)]);return item;
  });
}
export async function deleteRecord(kind:RecordKind,id:string,revision:number,actor:Actor){
  permission(actor,kind,true);await ensureWorkbenchSchema();if(!Number.isInteger(revision)||revision<1)throw new WorkbenchError(400,'删除需要当前修订号。','revision_required');
  if(kind==='publicationBatches')throw new WorkbenchError(403,'批次不能通过通用记录接口删除。','publication_batch_required');
  await withTransaction(async client=>{
    if(kind==='metrics')await lockMetricMutations(client);
    if(kind==='tasks'){
      const existing=await client.query<{data:RecordData}>('SELECT data FROM wb_records WHERE id=$1 AND kind=$2 AND deleted_at IS NULL FOR UPDATE',[id,kind]);
      if(existing.rows[0]?.data.type==='publish')throw new WorkbenchError(403,'发布任务不能直接归档；请通过专用发布操作取消或核验结果。','publication_action_required');
    }
    const result=await client.query('UPDATE wb_records SET deleted_at=NOW(),updated_at=NOW(),revision=revision+1 WHERE id=$1 AND kind=$2 AND revision=$3 AND deleted_at IS NULL RETURNING id',[id,kind,revision]);
    if(!result.rows.length){const old=await client.query('SELECT revision FROM wb_records WHERE id=$1 AND kind=$2 AND deleted_at IS NULL',[id,kind]);if(old.rows.length)throw new WorkbenchError(409,'内容已更新，请刷新后重试。','revision_conflict');throw new WorkbenchError(404,'记录不存在。','not_found');}
    await auditRow(client,actor,'record.archived',kind,id,{revision:revision+1});
  });
}
export async function getHistory(kind:RecordKind,id:string,actor:Actor){await getRecord(kind,id,actor);const rows=(await query<{revision:number;data:RecordData;actorId:string;createdAt:Date|string}>('SELECT revision,data,actor_id AS "actorId",created_at AS "createdAt" FROM wb_record_versions WHERE record_id=$1 ORDER BY revision DESC LIMIT 100',[id])).rows;return kind==='metrics'?rows.map(row=>{const {_metricInputProof:_,...data}=row.data;return {...row,data};}):rows;}
export async function getRecordSecrets(kind:RecordKind,id:string):Promise<Record<string,string>>{
  // Server-internal only. Callers must authorize the business action before resolving credentials.
  await ensureWorkbenchSchema();const result=await query('SELECT s.encrypted FROM wb_record_secrets s JOIN wb_records r ON r.id=s.record_id WHERE r.id=$1 AND r.kind=$2 AND r.deleted_at IS NULL',[id,kind]);return result.rows[0]?decryptSecrets(result.rows[0].encrypted):{};
}
export async function getCounts(actor:Actor){await ensureWorkbenchSchema();const rows=(await query<{kind:RecordKind;count:string}>('SELECT kind,COUNT(*)::text AS count FROM wb_records WHERE deleted_at IS NULL GROUP BY kind')).rows;return Object.fromEntries(rows.filter(row=>actor.type==='owner'||row.kind!=='publicationBatches'&&actor.scopes.includes(`${row.kind}:read`)).map(row=>[row.kind,Number(row.count)]));}
