import type {RecordData} from './types';

const DEFAULT_FRESH_SECONDS=900,FUTURE_SKEW_MS=300_000;
const timestamp=(value:unknown)=>typeof value==='string'&&value.length<=80&&/T/.test(value)&&/(Z|[+-]\d\d:\d\d)$/.test(value)&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():null;
const boundedText=(value:unknown,limit:number)=>typeof value==='string'?value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,'').trim().slice(0,limit):'';
const statuses=['ok','success','completed','ready','running','failed','error','blocked','paused','disabled','queued','pending','waiting','scheduled','idle','no_new_content','cancelled','unknown'];
const failure=(status:string)=>['failed','error','blocked'].includes(status);
const reasons:Record<string,string>={job_paused:'任务已暂停或停用。',last_run_failed:'最近一次执行失败，请在执行源核对日志。',running:'执行源报告任务正在运行。',scheduled:'执行源已提供实际计划时间。',unknown:'执行源未提供明确原因。',authentication_required:'执行源报告需要检查授权。',quota_exceeded:'执行源报告额度不足。',source_unavailable:'执行源报告数据来源不可用。',generation_failed:'执行源报告生成失败。',task_failed:'维护者报告任务执行失败。'};
const reportedReasons:Record<string,string>={ok:'维护者报告执行正常。',success:'维护者报告执行成功。',completed:'维护者报告执行已完成。',ready:'维护者报告已有产出。',queued:'维护者报告任务等待执行。',pending:'维护者报告任务等待执行。',waiting:'维护者报告任务等待执行。',idle:'维护者报告当前没有执行中的任务。',no_new_content:'维护者报告本轮没有新内容。',cancelled:'维护者报告任务已取消。'};
const outputKinds=['articles','topics','projects','variants','metrics','analyses','tasks'] as const;
export type MaintenanceOutput={kind:typeof outputKinds[number];id:string};
export type MaintenanceReportRow={id:string;data:RecordData;updated_at:Date|string;actor_id:string|null;actor_name:string|null};
export const maintenanceRoles=[{id:'reader-digest',name:'资讯维护'},{id:'content-ops',name:'内容运营维护'},{id:'x-ops',name:'X 运营维护'}];

/** A private, bounded view of an authorised task report, never a liveness probe. */
export function projectMaintenanceReport(row:MaintenanceReportRow,now:number){
  const data=row.data,observedAt=timestamp(data.observedAt),invalidFields:string[]=[];
  if(!observedAt||Date.parse(observedAt)>now+FUTURE_SKEW_MS)invalidFields.push('observedAt');
  const nested=data.hermesHealth&&typeof data.hermesHealth==='object'&&!Array.isArray(data.hermesHealth)?data.hermesHealth as RecordData:null;
  const captureMode=data.captureMode==='historical'||nested?.captureMode==='historical'?'historical':data.captureMode===undefined?'live':data.captureMode;
  if(captureMode!=='live'&&captureMode!=='historical')invalidFields.push('captureMode');
  const fact=(key:string,past=true)=>{
    const value=data[key];if(value===undefined||value===null||value==='')return null;
    const parsed=timestamp(value),pastLimit=Math.min(now,observedAt?Date.parse(observedAt):now)+FUTURE_SKEW_MS;if(!parsed||past&&Date.parse(parsed)>pastLimit){invalidFields.push(key);return null;}return parsed;
  };
  const lastAttemptAt=fact('lastAttemptAt'),lastSuccessAt=fact('lastSuccessAt'),startedAt=fact('startedAt'),finishedAt=fact('finishedAt'),observedNextRunAt=fact('nextRunAt',false);
  if(startedAt&&finishedAt&&finishedAt<startedAt)invalidFields.push('finishedAt');
  const count=(key:string)=>{const value=data[key];if(value===undefined||value===null)return null;if(typeof value!=='number'||!Number.isInteger(value)||value<0||value>100000){invalidFields.push(key);return null;}return value;};
  const failureStreak=count('failureStreak'),retryCount=count('retryCount');
  let maxAgeSeconds=DEFAULT_FRESH_SECONDS;
  if(data.maxAgeSeconds!==undefined){if(typeof data.maxAgeSeconds==='number'&&Number.isInteger(data.maxAgeSeconds)&&data.maxAgeSeconds>=60&&data.maxAgeSeconds<=86400)maxAgeSeconds=data.maxAgeSeconds;else invalidFields.push('maxAgeSeconds');}
  const valid=invalidFields.length===0,freshness=!valid?'invalid':captureMode==='historical'||now-Date.parse(observedAt!)>maxAgeSeconds*1000?'stale':'fresh';
  const reportedStatus=typeof data.status==='string'&&statuses.includes(data.status)?data.status:'unknown';
  const state=typeof data.state==='string'&&['scheduled','running','paused','disabled','failed','idle','unknown'].includes(data.state)?data.state:null;
  const paused=data.enabled===false||['paused','disabled'].includes(reportedStatus)||['paused','disabled'].includes(state||'');
  const operatingStatus=state&&['running','scheduled','failed'].includes(state)?state:reportedStatus;
  const status=freshness!=='fresh'?freshness:paused?'paused':operatingStatus==='running'?'running':failure(operatingStatus)||failure(reportedStatus)||failureStreak&&failureStreak>0?'failed':operatingStatus==='scheduled'&&observedNextRunAt&&Date.parse(observedNextRunAt)<now?'overdue':operatingStatus;
  const reasonCode=typeof data.reasonCode==='string'&&Object.hasOwn(reasons,data.reasonCode)?data.reasonCode:paused?'job_paused':status==='running'?'running':status==='failed'?'task_failed':operatingStatus==='scheduled'?'scheduled':'unknown';
  const reason=freshness==='invalid'?'上报时间或执行字段无效，不能据此判断当前状态。':freshness==='stale'?captureMode==='historical'?'维护者上报为历史证据，仅供核对。':'维护者上报已过期，不能据此判断当前正常。':status==='overdue'?'维护者提供的计划时间已过去，请核验实际调度。':reasonCode==='unknown'?reportedReasons[reportedStatus]||reasons.unknown:reasons[reasonCode];
  const outputs:MaintenanceOutput[]=[],seen=new Set<string>();
  if(Array.isArray(data.outputs))for(const value of data.outputs.slice(0,20)){
    if(!value||typeof value!=='object'||Array.isArray(value))continue;const output=value as RecordData;
    if(!outputKinds.includes(output.kind as MaintenanceOutput['kind'])||typeof output.id!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/.test(output.id))continue;
    const key=output.kind+':'+output.id;if(seen.has(key))continue;seen.add(key);outputs.push({kind:output.kind as MaintenanceOutput['kind'],id:output.id});
  }
  return {taskId:row.id,title:boundedText(data.title,1000),actorId:row.actor_id,actorName:row.actor_name||'未登记执行者',role:maintenanceRoles.some(role=>role.id===data.role)?String(data.role):'unassigned',status,reportedStatus,state,observedAt:observedAt&&Date.parse(observedAt)<=now+FUTURE_SKEW_MS?observedAt:null,recordUpdatedAt:timestamp(row.updated_at instanceof Date?row.updated_at.toISOString():row.updated_at),freshness,maxAgeSeconds,captureMode:captureMode==='historical'?'historical':'live',reasonCode,reason,message:boundedText(data.message,3000),lastAttemptAt,lastSuccessAt,startedAt,finishedAt,nextRunAt:freshness==='fresh'&&!paused?observedNextRunAt:null,observedNextRunAt,failureStreak,retryCount,range:boundedText(data.range,1000),trigger:boundedText(data.trigger,300),outputSummary:boundedText(data.outputSummary,2000),outputs,invalidFields:[...new Set(invalidFields)],source:'database:wb_records/tasks'};
}
export type MaintenanceReport=ReturnType<typeof projectMaintenanceReport>;
