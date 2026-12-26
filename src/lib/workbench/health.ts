import {open} from 'node:fs/promises';
import {z} from 'zod';
import {query} from '../db';
import {assertScope} from './auth';
import {ensureWorkbenchSchema} from './schema';
import {getWorkerHealth} from './worker';
import {getExecutionNotifications} from './execution-policy';
import {maintenanceRoles,projectMaintenanceReport} from './maintenance-health';
import type {Actor,RecordData} from './types';

const MAX_FILE_BYTES=1_000_000,DEFAULT_FRESH_SECONDS=900,FUTURE_SKEW_MS=300_000;
const jobId=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/);
const timestamp=z.string().max(80).refine(value=>/T/.test(value)&&/(Z|[+-]\d\d:\d\d)$/.test(value)&&Number.isFinite(Date.parse(value)));
const nullableTime=timestamp.nullable().optional();
const reasonCodes=['job_paused','last_run_failed','running','scheduled','unknown','authentication_required','quota_exceeded','source_unavailable','generation_failed','task_failed'] as const;
const reasonText:Record<string,string>={job_paused:'任务已暂停或停用。',last_run_failed:'最近一次执行失败，请在执行源核对日志。',running:'执行源报告任务正在运行。',scheduled:'执行源已提供实际计划时间。',unknown:'执行源未提供明确状态。',authentication_required:'执行源报告需要检查授权。',quota_exceeded:'执行源报告额度不足。',source_unavailable:'执行源报告数据来源不可用。',generation_failed:'执行源报告生成失败。',task_failed:'维护者报告任务执行失败。'};
const jobSchema=z.object({jobId,enabled:z.boolean(),state:z.enum(['scheduled','running','paused','disabled','failed','idle','unknown']),lastStatus:z.enum(['ok','failed','running','unknown']).default('unknown'),lastAttemptAt:nullableTime,lastSuccessAt:nullableTime,nextRunAt:nullableTime,failureStreak:z.number().int().min(0).max(100000).default(0),reasonCode:z.enum(reasonCodes).optional(),schedule:z.object({kind:z.enum(['cron','interval','once','unknown']),expression:z.string().max(120).regex(/^[a-zA-Z0-9*/,#?._:+@ -]*$/).nullable().optional(),timezone:z.string().max(80).regex(/^[a-zA-Z0-9_+./-]+$/).nullable().optional()}).optional(),evidence:z.object({lastAttemptField:z.enum(['last_run_at','last_attempt_at']).optional(),lastSuccessBasis:z.enum(['last_success_at','last_status=ok at last_run_at','not_recorded']).optional(),nextRunField:z.literal('next_run_at').optional()}).optional()});
const envelopeSchema=z.object({version:z.literal(1),producer:z.literal('hermes-cron'),observedAt:timestamp,maxAgeSeconds:z.number().int().min(60).max(86400).default(DEFAULT_FRESH_SECONDS),captureMode:z.enum(['live','historical']).default('live'),source:z.object({type:z.literal('hermes-cron-file'),path:z.string().max(1000),host:z.string().max(120).optional(),updatedAt:nullableTime}).optional(),jobs:z.array(jobSchema).min(1).max(20)});
type Envelope=z.infer<typeof envelopeSchema>;
type Evidence={type:'file'|'task-report';path?:string;taskId?:string;actorId?:string;actorName?:string;producer:'hermes-cron';sourcePath?:string;sourceHost?:string};
type RunRow={id:number;status:string;started_at:Date|string;finished_at:Date|string|null;digest_date:string|null};
type TaskRow={id:string;data:RecordData;updated_at:Date|string;actor_id:string|null;actor_name:string|null};
const iso=(value:Date|string|null|undefined)=>value&&Number.isFinite(new Date(value).getTime())?new Date(value).toISOString():null;
const safeStatus=(value:string)=>['running','ok','success','completed','ready','failed','error','paused','blocked','scheduled','cancelled'].includes(value)?value:'unknown';
const isSuccess=(value:string)=>['ok','success','completed','ready'].includes(value);
const isFailure=(value:string)=>['failed','error','blocked'].includes(value);
const fresh=(observedAt:string,maxAgeSeconds:number,now:number)=>now-Date.parse(observedAt)<=maxAgeSeconds*1000;

function hermesEnvelope(value:unknown,now:number):Envelope|null{
  const parsed=envelopeSchema.safeParse(value);if(!parsed.success)return null;const data=parsed.data,observed=Date.parse(data.observedAt);
  if(observed>now+FUTURE_SKEW_MS||new Set(data.jobs.map(job=>job.jobId)).size!==data.jobs.length)return null;
  if(data.jobs.some(job=>[job.lastAttemptAt,job.lastSuccessAt].some(at=>at&&Date.parse(at)>observed+FUTURE_SKEW_MS)))return null;
  return data;
}
function summarizeHermes(envelope:Envelope,evidence:Evidence,now:number){
  const freshness=envelope.captureMode==='historical'||!fresh(envelope.observedAt,envelope.maxAgeSeconds,now)?'stale' as const:'fresh' as const;
  const jobs=envelope.jobs.map(job=>{
    const status=freshness==='stale'?'stale':!job.enabled||['paused','disabled'].includes(job.state)?'paused':job.state==='running'||job.lastStatus==='running'?'running':job.state==='failed'||job.lastStatus==='failed'||job.failureStreak>0?'failed':job.state==='scheduled'&&job.nextRunAt&&Date.parse(job.nextRunAt)<now?'overdue':job.state==='scheduled'?'scheduled':job.state;
    const reasonCode=job.reasonCode||(!job.enabled||job.state==='paused'?'job_paused':job.lastStatus==='failed'?'last_run_failed':job.state==='running'?'running':job.state==='scheduled'?'scheduled':'unknown');
    return {jobId:job.jobId,enabled:job.enabled,status,state:job.state,lastStatus:job.lastStatus,lastAttemptAt:iso(job.lastAttemptAt),lastSuccessAt:iso(job.lastSuccessAt),nextRunAt:freshness==='fresh'&&job.enabled&&!['paused','disabled'].includes(job.state)?iso(job.nextRunAt):null,observedNextRunAt:iso(job.nextRunAt),failureStreak:job.failureStreak,reasonCode,reason:freshness==='stale'?'调度证据已过期，仅供历史核对。':status==='overdue'?'执行源提供的计划时间已过去，请核验实际调度。':reasonText[reasonCode],schedule:job.schedule||null,fieldEvidence:job.evidence||null,evidence:{...evidence,jobId:job.jobId},observedAt:iso(envelope.observedAt),freshness};
  });
  const status=freshness==='stale'?'stale':jobs.some(job=>job.status==='failed')?'failed':jobs.some(job=>job.status==='overdue')?'overdue':jobs.some(job=>job.status==='running')?'running':jobs.every(job=>job.status==='paused')?'paused':jobs.some(job=>job.status==='scheduled')?'scheduled':'unknown';
  const next=jobs.map(job=>job.nextRunAt).filter((at):at is string=>!!at).sort()[0]||null;
  return {status,freshness,observedAt:iso(envelope.observedAt),nextRunAt:next,jobs,evidence,maxAgeSeconds:envelope.maxAgeSeconds,captureMode:envelope.captureMode};
}
async function fileHermes(now:number){
  const path=process.env.WB_HERMES_HEALTH_FILE;if(!path)return null;
  const evidence:Evidence={type:'file',path,producer:'hermes-cron'};let handle:Awaited<ReturnType<typeof open>>|undefined;
  try{
    handle=await open(path,'r');const stat=await handle.stat();if(!stat.isFile()||stat.size>MAX_FILE_BYTES)return {status:'invalid',freshness:'invalid',observedAt:null,nextRunAt:null,jobs:[],evidence,error:'health_file_invalid'};
    const bytes=Buffer.alloc(MAX_FILE_BYTES+1),read=await handle.read(bytes,0,bytes.length,0);if(read.bytesRead>MAX_FILE_BYTES)throw new Error('size');
    const envelope=hermesEnvelope(JSON.parse(bytes.subarray(0,read.bytesRead).toString('utf8')),now);if(!envelope)return {status:'invalid',freshness:'invalid',observedAt:null,nextRunAt:null,jobs:[],evidence,error:'health_schema_invalid'};
    return summarizeHermes(envelope,{...evidence,sourcePath:envelope.source?.path,sourceHost:envelope.source?.host},now);
  }catch{return {status:'unavailable',freshness:'missing',observedAt:null,nextRunAt:null,jobs:[],evidence,error:'health_file_unavailable'};}
  finally{await handle?.close().catch(()=>{});}
}

async function readerHealth(){
  const errors:string[]=[];let runs:RunRow[]=[],lastSuccess:RunRow|null=null;
  try{
    const values=await Promise.all([query<RunRow>('SELECT id,status,started_at,finished_at,digest_date::text FROM generation_runs ORDER BY started_at DESC,id DESC LIMIT 10'),query<RunRow>("SELECT id,status,started_at,finished_at,digest_date::text FROM generation_runs WHERE status IN ('ok','success','completed','ready') ORDER BY COALESCE(finished_at,started_at) DESC,id DESC LIMIT 1")]);
    runs=values[0].rows;lastSuccess=values[1].rows[0]||null;
  }catch{errors.push('generation_history_unavailable');}
  let topics:{id:number;name:string;slug:string;enabled:boolean;digestId:number|null;status:string;businessDate:string|null;generatedAt:string|null;itemCount:number}[]=[];
  try{
    const result=await query<{id:number;name:string;slug:string;enabled:boolean;digest_id:number|null;digest_status:string|null;digest_date:string|null;generated_at:Date|string|null;item_count:string}>(`SELECT t.id,t.name,t.slug,t.enabled,d.id AS digest_id,d.status AS digest_status,d.digest_date::text,d.generated_at,(SELECT COUNT(*)::text FROM digest_items i WHERE i.digest_id=d.id) AS item_count
      FROM topics t LEFT JOIN digests d ON d.id=(SELECT ld.id FROM digests ld WHERE ld.topic_id=t.id ORDER BY ld.digest_date DESC,ld.id DESC LIMIT 1)
      WHERE t.deleted_at IS NULL ORDER BY t.sort_order,t.id`);
    topics=result.rows.map(row=>({id:row.id,name:row.name,slug:row.slug,enabled:row.enabled,digestId:row.digest_id,status:row.digest_status?safeStatus(row.digest_status):'empty',businessDate:row.digest_date,generatedAt:iso(row.generated_at),itemCount:Number(row.item_count)}));
  }catch{errors.push('digest_history_unavailable');}
  const run=(row:RunRow)=>({id:row.id,status:safeStatus(row.status),startedAt:iso(row.started_at),finishedAt:iso(row.finished_at),businessDate:row.digest_date,source:'database:generation_runs'});
  const latest=runs[0],status=errors.length?'unavailable':latest?.status==='running'?'running':latest&&isFailure(latest.status)?'failed':topics.some(topic=>topic.digestId)||latest&&isSuccess(latest.status)?'ready':'empty';
  return {status,latestAttempt:latest?run(latest):null,lastSuccess:lastSuccess?run(lastSuccess):null,runs:runs.map(run),topics,latestBusinessDate:topics.filter(topic=>topic.enabled&&topic.status==='ready'&&topic.businessDate).map(topic=>topic.businessDate!).sort().at(-1)||null,errors,source:'database:topics/digests/digest_items/generation_runs'};
}

/** Private status evidence; this does not start workers, contact Hermes or infer its schedule. */
export async function getWorkbenchHealth(actor:Actor){
  assertScope(actor,'tasks:read');await ensureWorkbenchSchema();const checkedAt=new Date().toISOString(),now=Date.parse(checkedAt);await query('SELECT 1 AS connected');
  const [reader,file,tasks]=await Promise.all([readerHealth(),fileHermes(now),query<TaskRow>(`SELECT r.id,r.data,r.updated_at,v.actor_id,COALESCE(a.name,u.name) AS actor_name FROM wb_records r LEFT JOIN wb_record_versions v ON v.record_id=r.id AND v.revision=r.revision LEFT JOIN wb_agents a ON a.id=v.actor_id LEFT JOIN wb_users u ON u.id=v.actor_id WHERE r.kind='tasks' AND r.deleted_at IS NULL AND r.data->>'type'='agent-run' ORDER BY r.updated_at DESC,r.id LIMIT 100`)]);
  const reports=tasks.rows.map(row=>projectMaintenanceReport(row,now));
  let hermes=file;
  if(!hermes){
    const candidates=tasks.rows.map(row=>{
      const data=row.data,envelope=hermesEnvelope(data.hermesHealth||{version:1,producer:data.producer,observedAt:data.observedAt,maxAgeSeconds:data.maxAgeSeconds,captureMode:'live',jobs:[{jobId:data.jobId,enabled:data.enabled,state:data.state,lastStatus:data.lastStatus,lastAttemptAt:data.lastAttemptAt,lastSuccessAt:data.lastSuccessAt,nextRunAt:data.nextRunAt,failureStreak:data.failureStreak,reasonCode:data.reasonCode}]},now);
      return envelope&&row.actor_id?summarizeHermes(envelope,{type:'task-report',taskId:row.id,actorId:row.actor_id,actorName:row.actor_name||undefined,producer:'hermes-cron'},now):null;
    }).filter(value=>value!==null).sort((a,b)=>Date.parse(b.observedAt!)-Date.parse(a.observedAt!));
    hermes=candidates[0]||null;
  }
  const roles=maintenanceRoles.map(role=>{const matching=reports.filter(report=>report.role===role.id).sort((a,b)=>Date.parse(b.observedAt||b.recordUpdatedAt||'1970-01-01')-Date.parse(a.observedAt||a.recordUpdatedAt||'1970-01-01'));return {...role,status:matching[0]?.status||'not_connected',report:matching[0]||null};});
  const notifications=actor.type==='owner'?await getExecutionNotifications(actor,{unread:true,limit:5}):null;
  return {checkedAt,notifications,database:{status:'healthy',checkedAt,source:process.env.LOCAL_PGLITE_PATH?'pglite':'postgresql'},reader,hermes:hermes||{status:'not_connected',freshness:'missing',observedAt:null,nextRunAt:null,jobs:[],evidence:null},maintenanceAgents:{reports,roles},worker:getWorkerHealth()};
}
