import {randomUUID} from 'node:crypto';
import {query} from '../db';
import {syncRSS} from './actions';
import {executePublicationTask} from './publishing';
import {getRecord,updateRecord} from './records';
import {ensureWorkbenchSchema} from './schema';
import {syncReaderDatabase,type ReaderSyncResult} from './reader-sync';
import {WorkbenchError} from './errors';
import type {Actor,WBRecord} from './types';
import {isLocalFreezeUnavailable,isLocalFreezeWorkerStartAllowed,LocalFreezeIntegrationError,runLocalFreezeOperation} from './freeze-integration';

const TICK_MS=10_000,STALE_MS=30*60_000,RSS_LEASE_MS=10*60_000;
type TickError={resource:'worker'|'publication'|'source';id?:string;code:string;message:string};
export type WorkerTickResult={startedAt:string;finishedAt:string;ownerFound:boolean;publicationsAttempted:number;stalePublicationsMarked:number;sourcesSynced:number;sourcesFailed:number;readerSync?:ReaderSyncResult;errors:TickError[];disabled?:boolean};
export type WorkerDependencies={now?:()=>number;executePublicationTask?:(id:string,actor:Actor)=>Promise<unknown>;syncRSS?:(actor:Actor,id:string)=>Promise<unknown>;syncReaderDatabase?:(actor:Actor,options:{now:()=>number})=>Promise<ReaderSyncResult>};
type WorkerState={timer?:ReturnType<typeof setInterval>;startedAt?:string;lastTickAt?:string;lastCompletedAt?:string;nextTickAt?:string;lastError?:string;inFlight?:Promise<WorkerTickResult>;lastResult?:WorkerTickResult;tickCount:number;stopping?:boolean;stopPromise?:Promise<void>};
const globalState=globalThis as unknown as {readerWorkbenchWorker?:WorkerState};
function state(){return globalState.readerWorkbenchWorker??(globalState.readerWorkbenchWorker={tickCount:0});}
const iso=(value:number)=>new Date(value).toISOString();
const parsed=(value:unknown)=>typeof value==='string'&&Number.isFinite(Date.parse(value))?Date.parse(value):0;
const safeError=(error:unknown,resource:TickError['resource'],id?:string):TickError=>({resource,...(id?{id}:{}),code:error instanceof WorkbenchError?error.code:'worker_operation_failed',message:error instanceof WorkbenchError?error.message:'任务操作未完成，请检查对应记录。'});
const conflict=(error:unknown)=>error instanceof WorkbenchError&&['revision_conflict','not_found'].includes(error.code);
const interval=(source:WBRecord)=>Math.max(5,Math.min(1440,Number(source.data.intervalMinutes)||60))*60_000;
const streak=(source:WBRecord)=>Math.max(0,Math.min(20,Number(source.data.failureStreak)||0));
function nextSourceTime(source:WBRecord){
  const explicit=parsed(source.data.nextSyncAt);if(explicit)return explicit;
  const attempt=parsed(source.data.lastAttemptAt),success=parsed(source.data.lastSyncedAt);
  const failures=streak(source),delay=failures?Math.min(24*60*60_000,Math.min(interval(source),15*60_000)*2**Math.min(failures-1,12)):interval(source);
  return Math.max(attempt,success)+delay;
}
function sourceDue(source:WBRecord,now:number){return source.data.enabled!==false&&parsed(source.data.workerLeaseUntil)<=now&&(!parsed(source.data.lastAttemptAt)&&!parsed(source.data.lastSyncedAt)&&!parsed(source.data.nextSyncAt)||nextSourceTime(source)<=now);}
function publicationDue(task:WBRecord,now:number){
  if(task.data.type!=='publish'||task.data._publicationTrusted!==true||task.data.executionAuthorized!==true||task.data.executionDisabled===true)return false;
  if(task.data.action!=='publish'&&task.data.action!=='draft')return false;
  if(task.data.status==='queued')return !task.data.scheduledAt||parsed(task.data.scheduledAt)>0&&parsed(task.data.scheduledAt)<=now;
  return task.data.status==='scheduled'&&parsed(task.data.scheduledAt)>0&&parsed(task.data.scheduledAt)<=now;
}
async function ownerActor():Promise<Actor|null>{
  const result=await query<{id:string;name:string}>('SELECT id,name FROM wb_users LIMIT 1');const owner=result.rows[0];
  return owner?{id:owner.id,name:`工作台定时执行器（${owner.name}）`,type:'owner',scopes:['*']}:null;
}
async function runTick(deps:WorkerDependencies):Promise<WorkerTickResult>{
  const current=state(),now=deps.now||Date.now,started=now();
  current.lastTickAt=iso(started);current.nextTickAt=current.timer?iso(started+TICK_MS):undefined;current.tickCount++;
  const result:WorkerTickResult={startedAt:iso(started),finishedAt:iso(started),ownerFound:false,publicationsAttempted:0,stalePublicationsMarked:0,sourcesSynced:0,sourcesFailed:0,errors:[]};
  try{
    if(process.env.WB_WORKER_DISABLED==='1'){result.disabled=true;return result;}
    await ensureWorkbenchSchema();const actor=await ownerActor();if(!actor)return result;result.ownerFound=true;
    // News collection can be enabled independently of publication. In this
    // mode do not even scan or mutate publishing tasks: queued and future jobs
    // remain untouched until the owner explicitly enables their worker.
    if(process.env.WB_PUBLICATION_WORKER_DISABLED!=='1'){
    const candidates=await query<{id:string}>(`SELECT id FROM wb_records WHERE kind='tasks' AND deleted_at IS NULL AND data->>'type'='publish' AND (
      (data->>'status'='running' AND updated_at<=$2::timestamptz)
      OR (data->>'_publicationTrusted'='true' AND data->>'executionAuthorized'='true' AND COALESCE(data->>'executionDisabled','false')<>'true'
        AND ((data->>'status'='scheduled' AND data->>'scheduledAt'<=$1)
          OR (data->>'status'='queued' AND (data->>'scheduledAt' IS NULL OR data->>'scheduledAt'='' OR data->>'scheduledAt'<=$1))))
    ) ORDER BY CASE WHEN data->>'status'='running' THEN 0 ELSE 1 END,updated_at ASC LIMIT 100`,[iso(started),iso(started-STALE_MS)]);
    for(const entry of candidates.rows){
      try{
        const task=await getRecord('tasks',entry.id,actor),at=now();
        if(task.data.status==='running'){
          const lastActivity=Math.max(parsed(task.updatedAt),parsed(task.data.startedAt));
          if(lastActivity>0&&at-lastActivity>=STALE_MS){await updateRecord('tasks',task.id,{status:'uncertain',requiresVerification:true,message:'执行超过30分钟未更新，平台结果待核验，禁止自动重发。',workerDetectedAt:iso(at)},task.revision,actor,{allowPublicationMutation:true});result.stalePublicationsMarked++;}
          continue;
        }
        if(!publicationDue(task,at))continue;
        result.publicationsAttempted++;
        await (deps.executePublicationTask||executePublicationTask)(task.id,actor);
      }catch(error){if(!conflict(error))result.errors.push(safeError(error,'publication',entry.id));}
    }
    }
    const feeds=await query<{id:string}>(`SELECT id FROM wb_records WHERE kind='sources' AND deleted_at IS NULL AND COALESCE(data->>'enabled','true')<>'false' ORDER BY COALESCE(data->>'nextSyncAt',data->>'lastAttemptAt',data->>'lastSyncedAt','') ASC,created_at ASC LIMIT 500`);
    let attempted=0;
    for(const entry of feeds.rows){
      if(attempted>=3)break;
      let source:WBRecord,lease='';
      try{
        source=await getRecord('sources',entry.id,actor);const at=now();if(!sourceDue(source,at))continue;
        lease=randomUUID();source=await updateRecord('sources',source.id,{lastAttemptAt:iso(at),workerLeaseId:lease,workerLeaseUntil:iso(at+RSS_LEASE_MS)},source.revision,actor);attempted++;
        let failed=false,failure:unknown;
        try{await (deps.syncRSS||syncRSS)(actor,source.id);}catch(error){failed=true;failure=error;}
        const latest=await getRecord('sources',source.id,actor);
        // Another process may have taken an expired lease; its bookkeeping must win.
        if(latest.data.workerLeaseId!==lease)continue;
        if(failed){
          const failures=streak(latest)+1,delay=Math.min(24*60*60_000,Math.min(interval(latest),15*60_000)*2**Math.min(failures-1,12));
          const error=safeError(failure,'source',source.id);
          await updateRecord('sources',source.id,{workerLeaseId:'',workerLeaseUntil:null,failureStreak:failures,lastError:error.message,nextSyncAt:iso(now()+delay)},latest.revision,actor);
          result.sourcesFailed++;result.errors.push(error);
        }else{
          await updateRecord('sources',source.id,{workerLeaseId:'',workerLeaseUntil:null,failureStreak:0,lastError:'',lastSyncedAt:iso(now()),nextSyncAt:iso(now()+interval(latest))},latest.revision,actor);
          result.sourcesSynced++;
        }
      }catch(error){if(!conflict(error))result.errors.push(safeError(error,'source',entry.id));}
    }
    result.readerSync=await (deps.syncReaderDatabase||syncReaderDatabase)(actor,{now});
  }catch(error){result.errors.push(safeError(error,'worker'));}
  finally{
    result.finishedAt=iso(now());current.lastCompletedAt=result.finishedAt;current.lastResult=result;
    current.lastError=result.errors.at(-1)?.message||'';
  }
  return result;
}

/** Runs one durable scan. Optional dependencies permit isolated clock/executor tests, never real publishing fixtures. */
export function tickWorkbenchJobs(deps:WorkerDependencies={}):Promise<WorkerTickResult>{
  const current=state();if(current.inFlight)return current.inFlight;
  if(current.stopping)return Promise.reject(new LocalFreezeIntegrationError('local_source_fenced'));
  const operation=runLocalFreezeOperation('worker',()=>runTick(deps)).finally(()=>{if(current.inFlight===operation)current.inFlight=undefined;});
  current.inFlight=operation;return operation;
}
export function getWorkerHealth(){
  const current=state(),running=!!current.timer;
  return {name:'工作台定时执行器',status:process.env.WB_WORKER_DISABLED==='1'?'disabled':current.inFlight?'running':!running?'not_started':!current.lastResult?'starting':current.lastResult.errors.length?'degraded':!current.lastResult.ownerFound?'waiting_for_owner':'healthy',running,publicationWorkerEnabled:process.env.WB_PUBLICATION_WORKER_DISABLED!=='1',startedAt:current.startedAt||null,lastTickAt:current.lastTickAt||null,lastCompletedAt:current.lastCompletedAt||null,nextTickAt:current.nextTickAt||null,tickCount:current.tickCount,lastError:current.lastError||null,lastResult:current.lastResult||null,intervalSeconds:TICK_MS/1000};
}
export function startWorkbenchWorker(){
  const current=state();
  const build=process.env.NEXT_PHASE?.includes('build')||process.argv.includes('build');
  if(current.timer||current.stopping||process.env.NEXT_RUNTIME==='edge'||process.env.NODE_ENV==='test'||process.argv.includes('--test')||build||process.env.WB_WORKER_DISABLED==='1'||!isLocalFreezeWorkerStartAllowed())return getWorkerHealth();
  current.startedAt=iso(Date.now());current.nextTickAt=current.startedAt;
  current.timer=setInterval(()=>{void tickWorkbenchJobs().catch(()=>{});},TICK_MS);current.timer.unref?.();
  void tickWorkbenchJobs().catch(()=>{});
  return getWorkerHealth();
}

/** Stop admission immediately, clear the real timer and await the original tick promise. */
export function stopWorkbenchWorker():Promise<void>{
  const current=state();current.stopping=true;if(current.timer){clearInterval(current.timer);current.timer=undefined;}current.nextTickAt=undefined;
  if(!current.stopPromise){const existing=current.inFlight;current.stopPromise=(async()=>{if(existing)try{await existing;}catch(error){if(!isLocalFreezeUnavailable(error))throw error;}})();}
  return current.stopPromise;
}
