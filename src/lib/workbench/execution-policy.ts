import {createHash,randomBytes,randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {query,withTransaction} from '../db';
import {requireOwner} from './auth';
import {WorkbenchError} from './errors';
import {ensureWorkbenchSchema} from './schema';
import type {Actor} from './types';

export const executionTasks=['collection','summary','creation','analysis'] as const;
export type ExecutionTask=typeof executionTasks[number];
const taskSchema=z.enum(executionTasks),limit=z.number().int().min(0).max(1_000_000_000_000).nullable();
const period=z.object({calls:limit,tokens:limit}).strict();
const taskPolicy=z.object({single:z.object({calls:z.union([z.literal(0),z.literal(1),z.null()]),tokens:limit}).strict(),day:period,month:period}).strict();
const policySchema=z.object({tasks:z.object({collection:taskPolicy,summary:taskPolicy,creation:taskPolicy,analysis:taskPolicy}).strict(),notifications:z.object({failure:z.boolean(),recovery:z.boolean(),inApp:z.boolean()}).strict()}).strict();
export type ExecutionPolicy=z.infer<typeof policySchema>;
export type ExecutionReceipt={id:string;token:string;task:ExecutionTask;resourceId:string;maxTokens:number;reservedTokens:number;policyRevision:number;createdAt:string;dayKey:string;monthKey:string};
type Clock={now?:()=>number};
type Row={id:string;actor_id:string;actor_name:string;task:ExecutionTask;resource_id:string;status:string;reserved_tokens:string|number;actual_tokens:string|number|null;input_tokens:string|number|null;output_tokens:string|number|null;usage_status:string;day_key:string|Date;month_key:string|Date;created_at:string|Date;finished_at:string|Date|null;error_code:string;message:string;overrun:boolean;policy_revision:number;token_hash?:string;finish_fingerprint?:string|null};
const state=globalThis as unknown as {wbExecutionSchema?:Promise<void>};
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const taskNames:Record<ExecutionTask,string>={collection:'采集',summary:'摘要',creation:'创作',analysis:'分析'};
const instant=(clock:Clock={})=>new Date((clock.now||Date.now)()).toISOString();
const keys=(at:string)=>({day:at.slice(0,10),month:at.slice(0,7)+'-01'});
const date=(value:Date|string)=>value instanceof Date?value.toISOString().slice(0,10):value.slice(0,10);
const iso=(value:Date|string|null)=>value?new Date(value).toISOString():null;
const number=(value:string|number|null)=>value===null?null:Number(value);
const canonical=(value:unknown):string=>value&&typeof value==='object'&&!Array.isArray(value)?JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>[key,JSON.parse(canonical(item))]))):JSON.stringify(value);
const safeCode=(value:unknown)=>typeof value==='string'&&/^[a-z][a-z0-9_]{0,79}$/.test(value)?value:'execution_failed';
const safeMessage=(code:string)=>({execution_budget_exceeded:'工作台额度不足，本次远程调用已阻止。',execution_token_bound_required:'需要先声明 token 预留上界，本次远程调用已阻止。',execution_token_overrun:'服务报告的实际 token 超过本次预留，请核对模型配置与用量。',model_not_configured:'模型服务尚未配置。',model_disabled:'模型服务已停用。',search_not_configured:'搜索服务尚未配置。',private_feed_address:'采集来源不符合公开地址要求。',rate_limited:'服务请求受到频率限制。'}[code]||'本次执行未完成，请检查对应服务配置与执行记录。');
function actorRequired(actor:Actor){if(!actor?.id||!['owner','agent'].includes(actor.type))throw new WorkbenchError(401,'执行记账需要已认证身份。','unauthorized');}
export function defaultExecutionPolicy():ExecutionPolicy{return {tasks:Object.fromEntries(executionTasks.map(task=>[task,{single:{calls:null,tokens:null},day:{calls:null,tokens:null},month:{calls:null,tokens:null}}])) as ExecutionPolicy['tasks'],notifications:{failure:true,recovery:true,inApp:true}};}
async function ensure(){
  if(!state.wbExecutionSchema)state.wbExecutionSchema=(async()=>{
    await ensureWorkbenchSchema();await withTransaction(async client=>{
      await client.query('LOCK TABLE wb_records IN SHARE UPDATE EXCLUSIVE MODE');
      await client.query(`CREATE TABLE IF NOT EXISTS wb_execution_policy(id INTEGER PRIMARY KEY CHECK(id=1),data JSONB NOT NULL,revision INTEGER NOT NULL DEFAULT 1,updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
      await client.query('INSERT INTO wb_execution_policy(id,data) VALUES(1,$1::jsonb) ON CONFLICT(id) DO NOTHING',[JSON.stringify(defaultExecutionPolicy())]);
      await client.query(`CREATE TABLE IF NOT EXISTS wb_execution_usage(id TEXT PRIMARY KEY,token_hash TEXT NOT NULL,actor_id TEXT NOT NULL,actor_name TEXT NOT NULL,task TEXT NOT NULL,resource_id TEXT NOT NULL,status TEXT NOT NULL,reserved_tokens BIGINT NOT NULL CHECK(reserved_tokens>=0),actual_tokens BIGINT CHECK(actual_tokens>=0),input_tokens BIGINT CHECK(input_tokens>=0),output_tokens BIGINT CHECK(output_tokens>=0),usage_status TEXT NOT NULL,day_key DATE NOT NULL,month_key DATE NOT NULL,created_at TIMESTAMPTZ NOT NULL,finished_at TIMESTAMPTZ,error_code TEXT NOT NULL DEFAULT '',message TEXT NOT NULL DEFAULT '',overrun BOOLEAN NOT NULL DEFAULT FALSE,policy_revision INTEGER NOT NULL,finish_fingerprint TEXT)`);
      await client.query('CREATE INDEX IF NOT EXISTS idx_wb_execution_day ON wb_execution_usage(task,day_key)');await client.query('CREATE INDEX IF NOT EXISTS idx_wb_execution_month ON wb_execution_usage(task,month_key)');await client.query('CREATE INDEX IF NOT EXISTS idx_wb_execution_created ON wb_execution_usage(created_at DESC,id)');
      await client.query(`CREATE TABLE IF NOT EXISTS wb_execution_notifications(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL UNIQUE,task TEXT NOT NULL,resource_id TEXT NOT NULL,error_code TEXT NOT NULL,status TEXT NOT NULL,first_occurred_at TIMESTAMPTZ NOT NULL,last_occurred_at TIMESTAMPTZ NOT NULL,failure_count INTEGER NOT NULL DEFAULT 1,episode INTEGER NOT NULL DEFAULT 1,recovered_at TIMESTAMPTZ,read_at TIMESTAMPTZ,notified_at TIMESTAMPTZ,message TEXT NOT NULL)`);
    });
  })().catch(error=>{state.wbExecutionSchema=undefined;throw error;});return state.wbExecutionSchema;
}
async function lockedPolicy(client:PoolClient){return (await client.query<{data:ExecutionPolicy;revision:number;updated_at:Date|string}>('SELECT data,revision,updated_at FROM wb_execution_policy WHERE id=1 FOR UPDATE')).rows[0];}
const present=(row:Row)=>({id:row.id,actorId:row.actor_id,actorName:row.actor_name,task:row.task,resourceId:row.resource_id,status:row.status,reservedTokens:Number(row.reserved_tokens),actualTokens:number(row.actual_tokens),inputTokens:number(row.input_tokens),outputTokens:number(row.output_tokens),usageStatus:row.usage_status,dayKey:date(row.day_key),monthKey:date(row.month_key),createdAt:iso(row.created_at),finishedAt:iso(row.finished_at),errorCode:row.error_code||null,message:row.message||null,overrun:row.overrun,policyRevision:row.policy_revision});
export async function getExecutionPolicy(actor:Actor){requireOwner(actor);await ensure();const row=(await query<{data:ExecutionPolicy;revision:number;updated_at:Date|string}>('SELECT data,revision,updated_at FROM wb_execution_policy WHERE id=1')).rows[0];return {policy:row.data,revision:row.revision,updatedAt:iso(row.updated_at),timezone:'UTC' as const};}
export async function updateExecutionPolicy(actor:Actor,input:unknown){
  requireOwner(actor);const value=z.object({revision:z.number().int().min(1),policy:policySchema}).strict().safeParse(input);if(!value.success)throw new WorkbenchError(400,'额度政策无效；空值表示不限，额度必须是非负整数。','execution_policy_invalid');await ensure();
  await withTransaction(async client=>{const current=await lockedPolicy(client);if(current.revision!==value.data.revision)throw new WorkbenchError(409,'额度设置已被更新，请重新读取后保存。','revision_conflict');await client.query('UPDATE wb_execution_policy SET data=$1::jsonb,revision=revision+1,updated_at=NOW() WHERE id=1',[JSON.stringify(value.data.policy)]);await client.query('INSERT INTO wb_audit(id,actor_id,actor_type,actor_name,action,resource_kind,resource_id,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)',[randomUUID(),actor.id,actor.type,actor.name,'execution.policy_updated','execution-policy','1',JSON.stringify({revision:current.revision+1})]);});return getExecutionPolicy(actor);
}
async function failNotice(client:PoolClient,policy:ExecutionPolicy,task:ExecutionTask,resourceId:string,code:string,at:string,message=safeMessage(code)){
  const notify=policy.notifications.inApp&&policy.notifications.failure;
  await client.query(`INSERT INTO wb_execution_notifications(id,fingerprint,task,resource_id,error_code,status,first_occurred_at,last_occurred_at,notified_at,message) VALUES($1,$2,$3,$4,$5,'open',$6,$6,CASE WHEN $7 THEN $6::timestamptz ELSE NULL END,$8)
    ON CONFLICT(fingerprint) DO UPDATE SET status='open',last_occurred_at=EXCLUDED.last_occurred_at,failure_count=wb_execution_notifications.failure_count+1,episode=wb_execution_notifications.episode+CASE WHEN wb_execution_notifications.status='recovered' THEN 1 ELSE 0 END,recovered_at=NULL,message=EXCLUDED.message,
    read_at=CASE WHEN $7 AND (wb_execution_notifications.status='recovered' OR wb_execution_notifications.notified_at IS NULL) THEN NULL ELSE wb_execution_notifications.read_at END,
    notified_at=CASE WHEN $7 AND (wb_execution_notifications.status='recovered' OR wb_execution_notifications.notified_at IS NULL) THEN EXCLUDED.last_occurred_at ELSE wb_execution_notifications.notified_at END`,[randomUUID(),hash(task+'\n'+resourceId+'\n'+code),task,resourceId,code,at,notify,message]);
}
async function recoverNotices(client:PoolClient,policy:ExecutionPolicy,task:ExecutionTask,resourceId:string,at:string,code?:string){
  await client.query(`UPDATE wb_execution_notifications SET status='recovered',recovered_at=$3,last_occurred_at=$3,message='同一资源的执行已恢复。',read_at=CASE WHEN $4 THEN NULL ELSE read_at END,notified_at=CASE WHEN $4 THEN $3::timestamptz ELSE notified_at END WHERE task=$1 AND resource_id=$2 AND status='open' AND ($5::text IS NULL OR error_code=$5)`,[task,resourceId,at,policy.notifications.inApp&&policy.notifications.recovery,code||null]);
}
async function consumed(client:PoolClient,task:ExecutionTask,key:string,column:'day_key'|'month_key'){
  const row=(await client.query<{calls:string;tokens:string}>(`SELECT COUNT(*)::text AS calls,COALESCE(SUM(COALESCE(actual_tokens,reserved_tokens)),0)::text AS tokens FROM wb_execution_usage WHERE task=$1 AND ${column}=$2::date AND status<>'blocked'`,[task,key])).rows[0];return {calls:Number(row.calls),tokens:Number(row.tokens)};
}
/** Internal service only: callers must authorize the business action first and enforce the declared token bound upstream. */
export async function reserveExecution(actor:Actor,input:{task:ExecutionTask;resourceId:string;maxTokens?:number},clock:Clock={}):Promise<ExecutionReceipt>{
  actorRequired(actor);const parsed=z.object({task:taskSchema,resourceId:z.string().min(1).max(200).regex(/^[a-zA-Z0-9][a-zA-Z0-9:._/-]*$/),maxTokens:z.number().int().min(0).max(1_000_000_000).optional()}).strict().safeParse(input);if(!parsed.success)throw new WorkbenchError(400,'执行任务、资源标识或 token 上界无效。','execution_input_invalid');await ensure();
  const value=parsed.data,at=instant(clock),periodKeys=keys(at),id=randomUUID(),token=randomBytes(32).toString('base64url');
  const outcome=await withTransaction(async client=>{
    const current=await lockedPolicy(client),caps=current.data.tasks[value.task],tokens=value.maxTokens??0,day=await consumed(client,value.task,periodKeys.day,'day_key'),month=await consumed(client,value.task,periodKeys.month,'month_key');
    let denied:{code:string;period:string;metric:string;limit:number|null;used:number;requested:number}|null=null;
    const hasTokenBudget=[caps.single,caps.day,caps.month].some(cap=>cap.tokens!==null);
    if(value.task!=='collection'&&hasTokenBudget&&(value.maxTokens===undefined||value.maxTokens===0))denied={code:'execution_token_bound_required',period:'single',metric:'tokens',limit:caps.single.tokens,used:0,requested:tokens};
    for(const [periodName,cap,used] of [['single',caps.single,{calls:0,tokens:0}],['day',caps.day,day],['month',caps.month,month]] as const){for(const metric of ['calls','tokens'] as const){const requested=metric==='calls'?1:tokens;if(!denied&&cap[metric]!==null&&used[metric]+requested>cap[metric]!)denied={code:'execution_budget_exceeded',period:periodName,metric,limit:cap[metric],used:used[metric],requested};}}
    await client.query('INSERT INTO wb_execution_usage(id,token_hash,actor_id,actor_name,task,resource_id,status,reserved_tokens,usage_status,day_key,month_key,created_at,error_code,message,policy_revision) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)',[id,hash(token),actor.id,actor.name,value.task,value.resourceId,denied?'blocked':'reserved',denied?0:tokens,denied?'not_applicable':'pending',periodKeys.day,periodKeys.month,at,denied?.code||'',denied?safeMessage(denied.code):'',current.revision]);
    if(denied){await failNotice(client,current.data,value.task,value.resourceId,denied.code,at);return {denied};}
    await recoverNotices(client,current.data,value.task,value.resourceId,at,'execution_budget_exceeded');await recoverNotices(client,current.data,value.task,value.resourceId,at,'execution_token_bound_required');
    return {receipt:{id,token,task:value.task,resourceId:value.resourceId,maxTokens:tokens,reservedTokens:tokens,policyRevision:current.revision,createdAt:at,dayKey:periodKeys.day,monthKey:periodKeys.month}};
  });
  if(outcome.denied)throw new WorkbenchError(429,taskNames[value.task]+'任务额度不足或缺少 token 上界，本次远程调用未执行。',outcome.denied.code,{task:value.task,...outcome.denied});return outcome.receipt!;
}
function normalizeUsage(value:unknown){
  if(value===undefined||value===null)return {total:null,input:null,output:null};if(!value||typeof value!=='object'||Array.isArray(value))throw new WorkbenchError(400,'模型 usage 需要对象。','execution_usage_invalid');const usage=value as Record<string,unknown>;
  const read=(...names:string[])=>{const found=names.find(name=>usage[name]!==undefined&&usage[name]!==null);if(!found)return null;const item=usage[found];if(typeof item!=='number'||!Number.isSafeInteger(item)||item<0||item>1_000_000_000)throw new WorkbenchError(400,'usage token 需要有效非负整数。','execution_usage_invalid');return item;};
  const input=read('input_tokens','prompt_tokens','inputTokens'),output=read('output_tokens','completion_tokens','outputTokens'),declared=read('total_tokens','totalTokens'),total=declared??(input!==null&&output!==null?input+output:null);if(total!==null&&input!==null&&output!==null&&total<input+output)throw new WorkbenchError(400,'usage 总量小于输入与输出合计。','execution_usage_invalid');return {total,input,output};
}
/** Finishes exactly once. Missing usage stays unreported and conservatively retains its reservation. */
export async function finishExecution(receipt:ExecutionReceipt,input:{status:'succeeded'|'failed';usage?:unknown;errorCode?:string;message?:string},clock:Clock={}){
  if(!receipt||typeof receipt.id!=='string'||typeof receipt.token!=='string'||receipt.token.length>200||!['succeeded','failed'].includes(input.status))throw new WorkbenchError(400,'执行回执无效。','execution_receipt_invalid');const usage=normalizeUsage(input.usage),code=input.status==='failed'?safeCode(input.errorCode):'',fingerprint=hash(canonical({status:input.status,usage,code})),at=instant(clock);await ensure();
  return withTransaction(async client=>{
    const current=await lockedPolicy(client),row=(await client.query<Row>('SELECT * FROM wb_execution_usage WHERE id=$1 AND token_hash=$2 FOR UPDATE',[receipt.id,hash(receipt.token)])).rows[0];if(!row)throw new WorkbenchError(403,'执行回执无效或不匹配。','execution_receipt_invalid');
    if(row.status!=='reserved'){if(row.finish_fingerprint===fingerprint)return present(row);throw new WorkbenchError(409,'执行结果已结算，不能重复更改。','execution_already_finished');}
    const overrun=usage.total!==null&&Number(row.reserved_tokens)>0&&usage.total>Number(row.reserved_tokens),usageStatus=usage.total!==null?'reported':row.task==='collection'&&Number(row.reserved_tokens)===0?'not_applicable':'unreported';
    const finished=(await client.query<Row>('UPDATE wb_execution_usage SET status=$2,actual_tokens=$3,input_tokens=$4,output_tokens=$5,usage_status=$6,finished_at=$7,error_code=$8,message=$9,overrun=$10,finish_fingerprint=$11 WHERE id=$1 RETURNING *',[row.id,input.status,usage.total,usage.input,usage.output,usageStatus,at,code,code?safeMessage(code):'',overrun,fingerprint])).rows[0];
    if(input.status==='failed')await failNotice(client,current.data,row.task,row.resource_id,code,at);else await recoverNotices(client,current.data,row.task,row.resource_id,at);
    if(overrun)await failNotice(client,current.data,row.task,row.resource_id,'execution_token_overrun',at);return present(finished);
  });
}
function page(options:{limit?:number;offset?:number}){const limit=options.limit??30,offset=options.offset??0;if(!Number.isInteger(limit)||limit<1||limit>200||!Number.isInteger(offset)||offset<0)throw new WorkbenchError(400,'分页参数无效。','invalid_pagination');return {limit,offset};}
export async function getExecutionUsage(actor:Actor,options:{task?:ExecutionTask;limit?:number;offset?:number}={},clock:Clock={}){
  requireOwner(actor);if(options.task&&!executionTasks.includes(options.task))throw new WorkbenchError(400,'任务类型无效。','execution_task_invalid');await ensure();const pagination=page(options),at=instant(clock),periodKeys=keys(at);
  const rows=(await query<Row>("SELECT * FROM wb_execution_usage WHERE ($1::text IS NULL OR task=$1) ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3",[options.task||null,pagination.limit,pagination.offset])).rows;
  const summary=async(column:'day_key'|'month_key',key:string)=>{
    const totals=(await query<{task:ExecutionTask;calls:string;actual:string;pending:string;held:string;unreported:string}>(`SELECT task,COUNT(*)::text AS calls,COALESCE(SUM(actual_tokens),0)::text AS actual,COALESCE(SUM(CASE WHEN status='reserved' THEN reserved_tokens ELSE 0 END),0)::text AS pending,COALESCE(SUM(CASE WHEN status<>'reserved' AND usage_status='unreported' THEN reserved_tokens ELSE 0 END),0)::text AS held,COUNT(*) FILTER(WHERE usage_status='unreported')::text AS unreported FROM wb_execution_usage WHERE ${column}=$1::date AND status<>'blocked' GROUP BY task`,[key])).rows;
    return {key,byTask:Object.fromEntries(executionTasks.map(task=>{const value=totals.find(row=>row.task===task);return [task,{calls:Number(value?.calls||0),actualTokens:Number(value?.actual||0),reservedTokens:Number(value?.pending||0),unreportedHeldTokens:Number(value?.held||0),unreportedExecutions:Number(value?.unreported||0)}];}))};
  };
  return {items:rows.map(present),nextOffset:rows.length===pagination.limit?pagination.offset+rows.length:null,summary:{day:await summary('day_key',periodKeys.day),month:await summary('month_key',periodKeys.month)},timezone:'UTC' as const};
}
export async function getExecutionNotifications(actor:Actor,options:{unread?:boolean;status?:'open'|'recovered';limit?:number;offset?:number}={}){
  requireOwner(actor);await ensure();if(options.status&&!['open','recovered'].includes(options.status))throw new WorkbenchError(400,'故障状态无效。','execution_notification_invalid');const pagination=page(options);
  const rows=(await query("SELECT * FROM wb_execution_notifications WHERE ($1::text IS NULL OR status=$1) AND (NOT $2::boolean OR (read_at IS NULL AND notified_at IS NOT NULL)) ORDER BY last_occurred_at DESC,id DESC LIMIT $3 OFFSET $4",[options.status||null,options.unread===true,pagination.limit,pagination.offset])).rows;
  const policy=await getExecutionPolicy(actor),unread=Number((await query<{count:string}>('SELECT COUNT(*)::text AS count FROM wb_execution_notifications WHERE read_at IS NULL AND notified_at IS NOT NULL')).rows[0].count);
  return {items:rows.map(row=>({id:row.id,task:row.task,resourceId:row.resource_id,errorCode:row.error_code,status:row.status,firstOccurredAt:iso(row.first_occurred_at),lastOccurredAt:iso(row.last_occurred_at),failureCount:row.failure_count,episode:row.episode,recoveredAt:iso(row.recovered_at),readAt:iso(row.read_at),notifiedAt:iso(row.notified_at),unread:!!row.notified_at&&!row.read_at,message:row.message})),nextOffset:rows.length===pagination.limit?pagination.offset+rows.length:null,unreadCount:policy.policy.notifications.inApp?unread:0};
}
export async function updateExecutionNotifications(actor:Actor,input:{id?:unknown;ids?:unknown;read?:unknown}){
  requireOwner(actor);const ids=Array.isArray(input.ids)?[...new Set(input.ids)]:[input.id];if(!ids.length||ids.length>200||ids.some(id=>typeof id!=='string'||!/^[a-zA-Z0-9-]{1,128}$/.test(id))||typeof input.read!=='boolean')throw new WorkbenchError(400,'请提供通知标识和已读状态。','execution_notification_invalid');await ensure();
  const updated=await withTransaction(async client=>{const result=await client.query('UPDATE wb_execution_notifications SET read_at=CASE WHEN $2 THEN COALESCE(read_at,NOW()) ELSE NULL END WHERE id=ANY($1::text[]) RETURNING id',[ids,input.read]);if(result.rows.length!==ids.length)throw new WorkbenchError(404,'部分通知不存在。','not_found');return result.rows.length;});return {updated,unreadCount:(await getExecutionNotifications(actor,{limit:1})).unreadCount};
}
