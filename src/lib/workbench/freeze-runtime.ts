import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import type {FreezeSourceIdentity,FreezeSnapshotBinding,FreezeDrainEvidence,FreezeFinalReceipt,FreezeStore} from './freeze-store';

export type FreezeLeaseKind='http'|'mcp-tool'|'worker'|'database'|'media'|'loader'|'task';
export type FreezeRuntimePhase='unadopted'|'adopting'|'open'|'preparing'|'draining'|'frozen'|'snapshotting'|'closing'|'closed'|'failed'|'blocked';
type Code='invalid_options'|'invalid_permit'|'not_fresh_runtime'|'not_adopted'|'source_sealed'|'workspace_frozen'|'source_identity_mismatch'|'runtime_conflict'|'store_failed'|'worker_stop_failed'|'snapshot_failed'|'database_close_failed'|'invalid_receipt'|'timeout'|'cancelled';
const CODES=new Set<Code>(['invalid_options','invalid_permit','not_fresh_runtime','not_adopted','source_sealed','workspace_frozen','source_identity_mismatch','runtime_conflict','store_failed','worker_stop_failed','snapshot_failed','database_close_failed','invalid_receipt','timeout','cancelled']);
export class FreezeRuntimeError extends Error {
  readonly status=503;
  constructor(readonly code:Code){super('Local source freeze operation could not complete ('+code+').');this.name='FreezeRuntimeError';}
  toJSON(){return {code:this.code,status:this.status};}
}
function fail(code:Code):never{throw new FreezeRuntimeError(code);}
function check(value:unknown,code:Code='invalid_options'):asserts value {if(!value)fail(code);}
const SHA=/^[a-f0-9]{64}$/,UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const KINDS=new Set<FreezeLeaseKind>(['http','mcp-tool','worker','database','media','loader','task']);
const SLOT=Symbol.for('reader-workbench.freeze-runtime.registry.v1');
declare const permitBrand:unique symbol;
/** A server-internal reference capability. A JSON copy is never an adoption permit. */
export type FreezeAdoptionPermit={readonly format:'reader-freeze-adoption/1';readonly [permitBrand]:true};
export type FreezeAdoptionFacts={trackingEnabled:true;instrumentationBeforeWorker:true;legacyDatabasePresent:false;legacyWorkerPresent:false};
export type FreezeRuntimeStatus={
  phase:FreezeRuntimePhase;source:FreezeSourceIdentity;adopted:boolean;priorUntrackedActivity:boolean;persistedSealed:boolean;
  counts:{operations:number;database:number;worker:number;media:number};controls:number;pendingLifecycle:number;
  jobId:string|null;durableIntent:boolean;closeInvoked:boolean;closeFulfilled:boolean;hasReceipt:boolean;lastError:Code|null;
};
export type FreezeJobDependencies={
  /** Stop the actual timer and await its existing inFlight operation. No new work. */
  stopWorker:()=>Promise<void>;
  /** All ordinary work is drained. Only this internal context may enter DB leases. */
  snapshot:()=>Promise<FreezeSnapshotBinding>;
  /** Close the caller's already-held instance and await it. Never open/rebuild a DB. */
  closeDatabase:()=>Promise<void>;
  timeoutMs:number;signal?:AbortSignal;
};
export type FreezeRuntime={
  createAdoptionPermit(facts:FreezeAdoptionFacts):FreezeAdoptionPermit;
  adopt(permit:FreezeAdoptionPermit):Promise<void>;
  run<T>(kind:FreezeLeaseKind,operation:()=>T|Promise<T>):Promise<T>;
  freeze(dependencies:FreezeJobDependencies):Promise<FreezeFinalReceipt>;
  status():FreezeRuntimeStatus;
};
type Lease={id:string;kind:FreezeLeaseKind;active:boolean;control:boolean;purpose?:'snapshot';parentId:string|null};
type Context={lease:Lease}|{lifecycle:'worker-stop'|'snapshot'|'close';token:{active:boolean}};
type Job={id:string;promise:Promise<FreezeFinalReceipt>;durable:boolean;closeInvoked:boolean;closeFulfilled:boolean;receipt?:FreezeFinalReceipt};
type State={
  version:1;source:FreezeSourceIdentity;store:FreezeStore;now:()=>number;id:()=>string;
  phase:FreezeRuntimePhase;adopted:boolean;priorActivity:boolean;persistedSealed:boolean;lastError:Code|null;
  als:AsyncLocalStorage<Context>;leases:Map<string,Lease>;listeners:Set<()=>void>;permits:WeakSet<object>;
  acceptedPermit?:object;adoption?:Promise<void>;job?:Job;pendingLifecycle:Set<object>;
};
type Registry={version:1;states:Map<string,State>};
export type FreezeRuntimeOptions={source:FreezeSourceIdentity;store:FreezeStore;host?:object;now?:()=>number;id?:()=>string};
function identity(value:unknown):value is FreezeSourceIdentity {
  if(!value||typeof value!=='object'||Array.isArray(value))return false;const source=value as Record<string,unknown>;
  return Object.keys(source).sort().join(',')==='bootId,instanceId,sourceId'&&typeof source.sourceId==='string'&&SHA.test(source.sourceId)&&typeof source.bootId==='string'&&UUID.test(source.bootId)&&typeof source.instanceId==='string'&&UUID.test(source.instanceId);
}
function snapshotBinding(value:unknown):value is FreezeSnapshotBinding {
  if(!value||typeof value!=='object'||Array.isArray(value))return false;const snapshot=value as Record<string,unknown>;
  return Object.keys(snapshot).sort().join(',')==='artifactId,cipherSha256,databaseSha256,plaintextSha256,schemaSha256'&&typeof snapshot.artifactId==='string'&&UUID.test(snapshot.artifactId)&&['cipherSha256','plaintextSha256','databaseSha256','schemaSha256'].every(key=>typeof snapshot[key]==='string'&&SHA.test(snapshot[key] as string));
}
function safeError(error:unknown,fallback:Code){return error instanceof FreezeRuntimeError&&CODES.has(error.code)?new FreezeRuntimeError(error.code):new FreezeRuntimeError(fallback);}
function counts(state:State){
  const value={operations:0,database:0,worker:0,media:0};
  for(const lease of state.leases.values())if(lease.active){
    if(lease.kind==='database'){value.database++;continue;}
    if(lease.control)continue;value.operations++;if(lease.kind==='worker')value.worker++;if(lease.kind==='media')value.media++;
  }return value;
}
const empty=(state:State)=>Object.values(counts(state)).every(value=>value===0);
function notify(state:State){for(const listener of [...state.listeners])listener();}
function timestamp(state:State){const value=state.now();check(Number.isFinite(value));return new Date(value).toISOString();}
function release(state:State,lease:Lease){if(lease.active){lease.active=false;state.leases.delete(lease.id);notify(state);}}
function admit(state:State,kind:FreezeLeaseKind):Lease {
  check(KINDS.has(kind));const context=state.als.getStore();let parent:Lease|undefined,control=false,purpose:Lease['purpose'];
  if(context&&'lease'in context&&context.lease.active&&state.leases.get(context.lease.id)===context.lease)parent=context.lease;
  if(parent?.control){
    if(parent.purpose==='snapshot'&&!state.job?.closeInvoked&&['snapshotting','failed'].includes(state.phase)&&kind==='database'){control=true;purpose='snapshot';}else fail('workspace_frozen');
  }else if(context&&'lifecycle'in context&&context.token.active&&state.pendingLifecycle.has(context.token)){
    if(context.lifecycle==='snapshot'&&!state.job?.closeInvoked&&['snapshotting','failed'].includes(state.phase)&&kind==='database'){control=true;purpose='snapshot';}else fail('workspace_frozen');
  }else if(parent){
    // Only an actually active admitted parent can extend the old operation while sealed.
    if(state.job?.closeInvoked||state.phase==='closed'||state.phase==='blocked')fail('workspace_frozen');
  }else if(!state.adopted||state.phase!=='open'){
    // ALS can outlive its parent. A stale context must re-enter ordinary admission.
    if(state.phase==='unadopted')state.priorActivity=true;
    fail(state.adopted?'workspace_frozen':'not_adopted');
  }
  const id=state.id();check(typeof id==='string'&&UUID.test(id)&&!state.leases.has(id));
  const lease:Lease={id,kind,active:true,control,...(purpose?{purpose}:{}),parentId:parent?.id||null};state.leases.set(id,lease);return lease;
}
function convertCurrentControl(state:State){const context=state.als.getStore();if(context&&'lifecycle'in context)fail('invalid_options');if(context&&'lease'in context&&context.lease.active&&state.leases.get(context.lease.id)===context.lease){check(context.lease.kind==='http'&&context.lease.parentId===null,'invalid_options');context.lease.control=true;delete context.lease.purpose;notify(state);}}
async function lifecycle<T>(state:State,kind:'worker-stop'|'snapshot'|'close',operation:()=>Promise<T>):Promise<T>{const token={active:true};state.pendingLifecycle.add(token);try{return await state.als.run({lifecycle:kind,token},operation);}finally{token.active=false;state.pendingLifecycle.delete(token);notify(state);}}
function remaining(deadline:number){return Math.max(0,Math.ceil(deadline-performance.now()));}
function budget(deadline:number,signal:AbortSignal){if(signal.aborted)fail('cancelled');if(remaining(deadline)===0)fail('timeout');}
function limited<T>(operation:Promise<T>,deadline:number,abort:AbortController):Promise<T>{
  return new Promise((resolve,reject)=>{
    let settled=false;const finish=(ok:boolean,value:unknown)=>{if(settled)return;settled=true;clearTimeout(timer);abort.signal.removeEventListener('abort',cancel);ok?resolve(value as T):reject(value);};
    const cancel=()=>finish(false,new FreezeRuntimeError('cancelled'));
    const timer=setTimeout(()=>{finish(false,new FreezeRuntimeError('timeout'));abort.abort();},remaining(deadline));
    abort.signal.addEventListener('abort',cancel,{once:true});if(abort.signal.aborted)cancel();
    Promise.resolve(operation).then(value=>finish(true,value),error=>finish(false,error));
  });
}
async function drained(state:State,deadline:number,abort:AbortController){
  if(empty(state))return;
  let listener:(()=>void)|undefined;
  const wait=new Promise<void>(resolve=>{listener=()=>{if(empty(state))resolve();};state.listeners.add(listener);listener();});
  try{await limited(wait,deadline,abort);}finally{if(listener)state.listeners.delete(listener);}
}
async function performFreeze(state:State,job:Job,dependencies:FreezeJobDependencies):Promise<FreezeFinalReceipt>{
  const abort=new AbortController(),cancel=()=>abort.abort();dependencies.signal?.addEventListener('abort',cancel,{once:true});if(dependencies.signal?.aborted)abort.abort();
  const deadline=performance.now()+dependencies.timeoutMs;
  try{
    budget(deadline,abort.signal);
    try{await limited(state.store.beginIntent({jobId:job.id,startedAt:timestamp(state)}),deadline,abort);job.durable=true;state.persistedSealed=true;}catch(error){throw safeError(error,'store_failed');}
    budget(deadline,abort.signal);state.phase='draining';await limited(state.store.persistStage({jobId:job.id,stage:'draining',at:timestamp(state)}),deadline,abort);
    budget(deadline,abort.signal);
    try{await limited(lifecycle(state,'worker-stop',dependencies.stopWorker),deadline,abort);}catch(error){throw safeError(error,'worker_stop_failed');}
    await drained(state,deadline,abort);budget(deadline,abort.signal);check(empty(state));state.phase='frozen';
    const drainedEvidence:FreezeDrainEvidence={drainedAt:timestamp(state),counts:{operations:0,database:0,worker:0,media:0}};
    state.phase='snapshotting';await limited(state.store.persistStage({jobId:job.id,stage:'snapshotting',at:timestamp(state)}),deadline,abort);
    let snapshot:FreezeSnapshotBinding;
    try{budget(deadline,abort.signal);const selected=await limited(lifecycle(state,'snapshot',dependencies.snapshot),deadline,abort);check(snapshotBinding(selected),'snapshot_failed');snapshot=Object.freeze({...selected});}catch(error){throw safeError(error,'snapshot_failed');}
    check(empty(state)&&state.pendingLifecycle.size===0,'snapshot_failed');
    budget(deadline,abort.signal);state.phase='closing';await limited(state.store.persistStage({jobId:job.id,stage:'closing',at:timestamp(state)}),deadline,abort);
    const close=async()=>{budget(deadline,abort.signal);check(empty(state),'database_close_failed');check(!job.closeInvoked,'database_close_failed');job.closeInvoked=true;
      try{const result=await lifecycle(state,'close',dependencies.closeDatabase);check(result===undefined,'database_close_failed');job.closeFulfilled=true;if(abort.signal.aborted||remaining(deadline)===0)fail('timeout');}catch(error){throw safeError(error,'database_close_failed');}
    };
    let receipt:FreezeFinalReceipt;
    budget(deadline,abort.signal);
    try{receipt=await limited(state.store.finish({jobId:job.id,snapshot,drained:drainedEvidence,close,signal:abort.signal,closeTimeoutMs:Math.max(1,remaining(deadline))}),deadline,abort);}catch(error){throw safeError(error,'database_close_failed');}
    check(job.closeFulfilled&&receipt.sourceId===state.source.sourceId&&receipt.bootId===state.source.bootId&&receipt.instanceId===state.source.instanceId&&receipt.jobId===job.id&&receipt.drainedAt===drainedEvidence.drainedAt&&snapshotBinding(receipt.snapshot)&&Object.keys(snapshot).every(key=>receipt.snapshot[key as keyof FreezeSnapshotBinding]===snapshot[key as keyof FreezeSnapshotBinding])&&Object.keys(receipt.counts).sort().join(',')==='database,media,operations,worker'&&Object.values(receipt.counts).every(value=>value===0),'invalid_receipt');
    job.receipt=receipt;state.phase='closed';notify(state);return receipt;
  }catch(error){
    const fixed=safeError(error,'store_failed');state.lastError=fixed.code;state.phase='failed';abort.abort();notify(state);
    // Best effort only; neither a failed journal write nor this error can reopen the runtime.
    if(job.durable){const note={};state.pendingLifecycle.add(note);void Promise.resolve().then(()=>state.store.persistStage({jobId:job.id,stage:'failed',at:timestamp(state)})).catch(()=>{}).finally(()=>{state.pendingLifecycle.delete(note);notify(state);});}
    throw fixed;
  }finally{dependencies.signal?.removeEventListener('abort',cancel);}
}

/** No environment or filesystem is read on import or construction. Trusted bootstrap code
 * supplies facts/store capabilities; existing runtimes retain their original capabilities.
 * Reusing a host models HMR. A different boot/instance must never replace its live state. */
export function createFreezeRuntime(options:FreezeRuntimeOptions):FreezeRuntime {
  try{
    check(options&&identity(options.source)&&options.store&&['read','beginIntent','persistStage','finish'].every(name=>typeof options.store[name as keyof FreezeStore]==='function')&&(options.now===undefined||typeof options.now==='function')&&(options.id===undefined||typeof options.id==='function'));
    const host=options.host||globalThis;check(host&&typeof host==='object');let registry=(host as Record<symbol,unknown>)[SLOT] as Registry|undefined;
    if(registry)check(registry.version===1&&registry.states instanceof Map,'runtime_conflict');else{registry={version:1,states:new Map()};Object.defineProperty(host,SLOT,{value:registry,enumerable:false,configurable:false,writable:false});}
    let state=registry.states.get(options.source.sourceId);
    if(state)check(state.source.sourceId===options.source.sourceId&&state.source.bootId===options.source.bootId&&state.source.instanceId===options.source.instanceId,'source_identity_mismatch');
    else{state={version:1,source:Object.freeze({...options.source}),store:options.store,now:options.now||Date.now,id:options.id||randomUUID,phase:'unadopted',adopted:false,priorActivity:false,persistedSealed:false,lastError:null,als:new AsyncLocalStorage(),leases:new Map(),listeners:new Set(),permits:new WeakSet(),pendingLifecycle:new Set()};registry.states.set(state.source.sourceId,state);}
    const current=state;
    return Object.freeze({
      createAdoptionPermit(facts:FreezeAdoptionFacts):FreezeAdoptionPermit{
        const valid=facts&&Object.keys(facts).sort().join(',')==='instrumentationBeforeWorker,legacyDatabasePresent,legacyWorkerPresent,trackingEnabled'&&facts.trackingEnabled===true&&facts.instrumentationBeforeWorker===true&&facts.legacyDatabasePresent===false&&facts.legacyWorkerPresent===false;
        if(!valid||current.phase!=='unadopted'||current.priorActivity){if(!current.adopted){current.priorActivity=true;current.phase='blocked';}fail('not_fresh_runtime');}
        const permit=Object.freeze({format:'reader-freeze-adoption/1'});current.permits.add(permit);return permit as FreezeAdoptionPermit;
      },
      adopt(permit:FreezeAdoptionPermit):Promise<void>{
        if(permit===current.acceptedPermit&&current.adoption)return current.adoption;
        if(!permit||typeof permit!=='object'||!current.permits.has(permit))return Promise.reject(new FreezeRuntimeError('invalid_permit'));
        if(current.phase!=='unadopted'||current.priorActivity)return Promise.reject(new FreezeRuntimeError('not_fresh_runtime'));
        current.permits.delete(permit);current.acceptedPermit=permit;current.phase='adopting';
        current.adoption=Promise.resolve().then(async()=>{
          try{const result=await current.store.read();if(result.state!=='open'){current.persistedSealed=true;current.phase='blocked';fail('source_sealed');}current.adopted=true;current.phase='open';}
          catch(error){current.phase='blocked';const fixed=safeError(error,'store_failed');current.lastError=fixed.code;throw fixed;}
        });return current.adoption;
      },
      async run<T>(kind:FreezeLeaseKind,operation:()=>T|Promise<T>):Promise<T>{
        check(typeof operation==='function');const lease=admit(current,kind);
        try{return await current.als.run({lease},operation);}finally{release(current,lease);}
      },
      freeze(dependencies:FreezeJobDependencies):Promise<FreezeFinalReceipt>{
        try{
          if(current.job){convertCurrentControl(current);return current.job.promise;}
          check(current.adopted,'not_adopted');check(current.phase==='open','workspace_frozen');
          check(dependencies);const externalSignal=dependencies.signal;
          const captured:FreezeJobDependencies={stopWorker:dependencies.stopWorker,snapshot:dependencies.snapshot,closeDatabase:dependencies.closeDatabase,timeoutMs:dependencies.timeoutMs,...(externalSignal?{signal:externalSignal}:{})};
          check(typeof captured.stopWorker==='function'&&typeof captured.snapshot==='function'&&typeof captured.closeDatabase==='function'&&Number.isSafeInteger(captured.timeoutMs)&&captured.timeoutMs>=1&&captured.timeoutMs<=600_000);
          if(captured.signal?.aborted)fail('cancelled');convertCurrentControl(current);
          const id=current.id();check(UUID.test(id));let resolve!:(receipt:FreezeFinalReceipt)=>void,reject!:(error:unknown)=>void;
          const promise=new Promise<FreezeFinalReceipt>((yes,no)=>{resolve=yes;reject=no;}),job:Job={id,promise,durable:false,closeInvoked:false,closeFulfilled:false};current.job=job;current.phase='preparing';
          queueMicrotask(()=>{void performFreeze(current,job,captured).then(resolve,reject);});return promise;
        }catch(error){return Promise.reject(safeError(error,'invalid_options'));}
      },
      status():FreezeRuntimeStatus{return {phase:current.phase,source:{...current.source},adopted:current.adopted,priorUntrackedActivity:current.priorActivity,persistedSealed:current.persistedSealed,counts:counts(current),controls:[...current.leases.values()].filter(lease=>lease.active&&lease.control&&lease.kind!=='database').length,pendingLifecycle:current.pendingLifecycle.size,jobId:current.job?.id||null,durableIntent:current.job?.durable||false,closeInvoked:current.job?.closeInvoked||false,closeFulfilled:current.job?.closeFulfilled||false,hasReceipt:!!current.job?.receipt,lastError:current.lastError};},
    });
  }catch(error){throw safeError(error,'invalid_options');}
}
