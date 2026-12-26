import {closeSync,fstatSync,openSync,readSync} from 'node:fs';
import {z} from 'zod';

export type PublicSchedulerHealth={
  status:'unverified'|'scheduled'|'running'|'paused'|'failed'|'overdue';
  label:string;
  message:string;
  freshness:'missing'|'invalid'|'stale'|'fresh';
  observed_at:string|null;
  next_run_at:string|null;
  source:'hermes-cron'|null;
};
const timestamp=z.string().max(80).refine(value=>/T/.test(value)&&/(Z|[+-]\d\d:\d\d)$/.test(value)&&Number.isFinite(Date.parse(value)));
const nullableTime=timestamp.nullable().optional();
const job=z.object({jobId:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/),enabled:z.boolean(),state:z.enum(['scheduled','running','paused','disabled','failed','idle','unknown']),lastStatus:z.enum(['ok','failed','running','unknown']).default('unknown'),lastAttemptAt:nullableTime,lastSuccessAt:nullableTime,nextRunAt:nullableTime,failureStreak:z.number().int().min(0).max(100000).default(0)});
const envelope=z.object({version:z.literal(1),producer:z.literal('hermes-cron'),observedAt:timestamp,maxAgeSeconds:z.number().int().min(60).max(86400).default(900),captureMode:z.enum(['live','historical']).default('live'),jobs:z.array(job).min(1).max(20)});
const MAX_BYTES=1_000_000,FUTURE_SKEW=300_000;
const unverified=(freshness:PublicSchedulerHealth['freshness']='missing'):PublicSchedulerHealth=>({status:'unverified',label:'调度状态待核验',message:freshness==='stale'?'调度证据已过时，仅供历史核对。':freshness==='invalid'?'当前调度证据不可用，尚未实时核验。':'尚未接入可公开的实时调度证据。',freshness,observed_at:null,next_run_at:null,source:null});

/** Public allowlist only. Never read private tasks or infer uptime/expiry from a historical timestamp. */
export function schedulerHealth(now=new Date()):PublicSchedulerHealth{
  const path=process.env.WB_HERMES_HEALTH_FILE,publicJob=process.env.WB_PUBLIC_HERMES_JOB_ID;
  // A private health file alone must never expose another job without an explicit public selection.
  if(!path||!publicJob||!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(publicJob))return unverified();
  let descriptor:number|undefined;
  try{
    descriptor=openSync(path,'r');const stat=fstatSync(descriptor);if(!stat.isFile()||stat.size>MAX_BYTES)return unverified('invalid');
    const bytes=Buffer.alloc(MAX_BYTES+1),length=readSync(descriptor,bytes,0,bytes.length,0);if(length>MAX_BYTES)return unverified('invalid');
    const parsed=envelope.safeParse(JSON.parse(bytes.subarray(0,length).toString('utf8')));if(!parsed.success)return unverified('invalid');
    const data=parsed.data,instant=now.getTime(),observed=Date.parse(data.observedAt);
    if(!Number.isFinite(instant)||observed>instant+FUTURE_SKEW||new Set(data.jobs.map(item=>item.jobId)).size!==data.jobs.length||data.jobs.some(item=>[item.lastAttemptAt,item.lastSuccessAt].some(at=>at&&Date.parse(at)>observed+FUTURE_SKEW)))return unverified('invalid');
    const selected=data.jobs.find(item=>item.jobId===publicJob);if(!selected)return unverified();
    if(data.captureMode==='historical'||instant-observed>data.maxAgeSeconds*1000)return unverified('stale');
    const status:PublicSchedulerHealth['status']=!selected.enabled||['paused','disabled'].includes(selected.state)?'paused':selected.state==='running'||selected.lastStatus==='running'?'running':selected.state==='failed'||selected.lastStatus==='failed'||selected.failureStreak>0?'failed':selected.state==='scheduled'&&selected.nextRunAt&&Date.parse(selected.nextRunAt)<instant?'overdue':selected.state==='scheduled'&&selected.nextRunAt?'scheduled':'unverified';
    const label={unverified:'调度状态待核验',scheduled:'执行源报告已排期',running:'执行源报告正在运行',paused:'执行源报告已暂停',failed:'执行源报告最近失败',overdue:'执行源计划时间已过，调度待核验'}[status];
    return {status,label,message:'来自最近一次 Hermes 调度快照；日报产出记录不代表调度当前在线。',freshness:'fresh',observed_at:new Date(observed).toISOString(),next_run_at:status==='scheduled'||status==='running'?selected.nextRunAt?new Date(selected.nextRunAt).toISOString():null:null,source:'hermes-cron'};
  }catch{return unverified('invalid');}
  finally{if(descriptor!==undefined)try{closeSync(descriptor);}catch{}}
}
