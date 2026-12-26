import {test} from 'node:test';
import assert from 'node:assert/strict';
import {AsyncResource} from 'node:async_hooks';
import {randomUUID,createHash} from 'node:crypto';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {isAbsolute,join,relative,resolve} from 'node:path';
import {createFreezeRuntime,FreezeRuntimeError,type FreezeRuntime,type FreezeJobDependencies,type FreezeAdoptionFacts,type FreezeAdoptionPermit} from '../src/lib/workbench/freeze-runtime';
import {createFreezeStore,verifyFinalFreezeReceipt,type FreezeSourceIdentity,type FreezeSnapshotBinding,type FreezeStore,type FreezeStoreStage,type FreezeIntent,type FreezeFinalReceipt} from '../src/lib/workbench/freeze-store';

const SHA=createHash('sha256').update('runtime fixture source').digest('hex');
const source=():FreezeSourceIdentity=>({sourceId:SHA,bootId:randomUUID(),instanceId:randomUUID()});
const snapshot=():FreezeSnapshotBinding=>({artifactId:randomUUID(),cipherSha256:'1'.repeat(64),plaintextSha256:'2'.repeat(64),databaseSha256:'3'.repeat(64),schemaSha256:'4'.repeat(64)});
const facts:FreezeAdoptionFacts={trackingEnabled:true,instrumentationBeforeWorker:true,legacyDatabasePresent:false,legacyWorkerPresent:false};
const secret='DO_NOT_ECHO_FREEZE_FIXTURE_SECRET_OR_PATH';
function deferred<T=void>(){let resolve!:(value:T|PromiseLike<T>)=>void,reject!:(reason:unknown)=>void;const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};}
function code(expected:string){return (error:unknown)=>{assert.ok(error instanceof FreezeRuntimeError);assert.equal(error.code,expected);assert.equal(error.status,503);assert.equal((error as Error&{cause?:unknown}).cause,undefined);assert.doesNotMatch(String(error)+JSON.stringify(error),new RegExp(secret));return true;};}
async function until(predicate:()=>boolean){const deadline=Date.now()+5000;while(!predicate()){assert.ok(Date.now()<deadline,'fixture condition timeout');await new Promise<void>(done=>setTimeout(done,1));}}
function memoryStore(identity:FreezeSourceIdentity){
  let intent:FreezeIntent|undefined,stage:FreezeStoreStage|'intent'|'closed'|undefined,receipt:FreezeFinalReceipt|undefined;
  const calls={read:0,intent:0,close:0,receipt:0,stages:[] as string[]};
  const store:FreezeStore={
    async read(){calls.read++;return intent?{state:'sealed',reason:receipt?'closed':'in_progress',stage,intent,...(receipt?{receipt}:{})}:{state:'open'};},
    async beginIntent(input){calls.intent++;assert.equal(intent,undefined);stage='intent';intent={...identity,format:'reader-freeze-intent/1',...input,mac:'0'.repeat(64)};return intent;},
    async persistStage(input){assert.equal(input.jobId,intent!.jobId);stage=input.stage;calls.stages.push(input.stage);},
    async finish(input){calls.close++;await input.close();if(input.signal?.aborted)throw new Error(secret);calls.receipt++;stage='closed';receipt={...identity,format:'reader-final-freeze-receipt/1',jobId:input.jobId,startedAt:intent!.startedAt,drainedAt:input.drained.drainedAt,closedAt:new Date().toISOString(),snapshot:input.snapshot,counts:input.drained.counts,mac:'0'.repeat(64)};return receipt;},
  };return {store,calls,receipt:()=>receipt};
}
async function adopted(options:{host?:object;identity?:FreezeSourceIdentity;store?:FreezeStore}={}){const identity=options.identity||source(),memory=memoryStore(identity),store=options.store||memory.store,host=options.host||{};const runtime=createFreezeRuntime({source:identity,store,host});const permit=runtime.createAdoptionPermit(facts);await runtime.adopt(permit);return {runtime,identity,host,memory,permit};}
const job=(overrides:Partial<FreezeJobDependencies>={}):FreezeJobDependencies=>({async stopWorker(){},async snapshot(){return snapshot();},async closeDatabase(){},timeoutMs:2000,...overrides});

test('fresh adoption requires explicit before-worker facts and an opaque unforgeable capability',async()=>{
  const identity=source(),memory=memoryStore(identity),runtime=createFreezeRuntime({source:identity,store:memory.store,host:{}});
  assert.equal(memory.calls.read,0);assert.equal(runtime.status().phase,'unadopted');
  await assert.rejects(runtime.adopt({format:'reader-freeze-adoption/1'} as FreezeAdoptionPermit),code('invalid_permit'));
  const permit=runtime.createAdoptionPermit(facts);await assert.rejects(runtime.adopt({...permit}),code('invalid_permit'));const first=runtime.adopt(permit),second=runtime.adopt(permit);assert.equal(first,second);await first;assert.equal(memory.calls.read,1);assert.equal(runtime.status().adopted,true);assert.equal(await runtime.run('task',()=>17),17);
});

test('legacy database/worker, disabled flag and any pre-adoption operation prevent late HMR adoption',async()=>{
  for(const change of [{trackingEnabled:false},{instrumentationBeforeWorker:false},{legacyDatabasePresent:true},{legacyWorkerPresent:true}]){
    const identity=source(),memory=memoryStore(identity),runtime=createFreezeRuntime({source:identity,store:memory.store,host:{}});assert.throws(()=>runtime.createAdoptionPermit({...facts,...change} as FreezeAdoptionFacts),code('not_fresh_runtime'));assert.equal(runtime.status().phase,'blocked');await assert.rejects(runtime.freeze(job()),code('not_adopted'));assert.equal(memory.calls.intent,0);
  }
  const identity=source(),runtime=createFreezeRuntime({source:identity,store:memoryStore(identity).store,host:{}});await assert.rejects(runtime.run('database',()=>1),code('not_adopted'));assert.throws(()=>runtime.createAdoptionPermit(facts),code('not_fresh_runtime'));assert.equal(runtime.status().priorUntrackedActivity,true);
});

test('sealed or unreadable persistent state cannot become open on a new bootstrap',async()=>{
  for(const mode of ['sealed','failed']){const identity=source(),memory=memoryStore(identity);memory.store.read=async()=>{if(mode==='failed')throw new Error(secret);return {state:'sealed',reason:'invalid_state'};};const runtime=createFreezeRuntime({source:identity,store:memory.store,host:{}});await assert.rejects(runtime.adopt(runtime.createAdoptionPermit(facts)),code(mode==='sealed'?'source_sealed':'store_failed'));assert.equal(runtime.status().phase,'blocked');await assert.rejects(runtime.run('http',()=>assert.fail('must not start')),code('not_adopted'));}
});

test('nested and bare database leases remain counted for the complete promise and release on success/failure',async()=>{
  const {runtime}=await adopted();const hold=deferred(),started=deferred();const operation=runtime.run('http',async()=>runtime.run('database',async()=>{started.resolve();await hold.promise;return 5;}));await started.promise;assert.deepEqual(runtime.status().counts,{operations:1,database:1,worker:0,media:0});hold.resolve();assert.equal(await operation,5);assert.deepEqual(runtime.status().counts,{operations:0,database:0,worker:0,media:0});
  await assert.rejects(runtime.run('task',()=>runtime.run('database',async()=>{throw new Error('ordinary operation failed');})),/ordinary operation failed/);assert.equal(runtime.status().counts.operations,0);assert.equal(runtime.status().counts.database,0);
});

test('a stale detached parent is re-admitted while open and denied while sealed',async()=>{
  const {runtime}=await adopted();let detached!:()=>Promise<number>;
  await runtime.run('http',()=>{detached=AsyncResource.bind(()=>runtime.run('task',()=>33));});assert.equal(await detached(),33);assert.equal(runtime.status().counts.operations,0);
  await runtime.freeze(job());await assert.rejects(detached(),code('workspace_frozen'));assert.equal(runtime.status().phase,'closed');
});

test('an explicitly started child remains active after its parent has ended, and freeze waits for it',async()=>{
  const {runtime}=await adopted(),hold=deferred();let child!:Promise<void>;await runtime.run('http',()=>{child=runtime.run('media',()=>hold.promise);});assert.deepEqual(runtime.status().counts,{operations:1,database:0,worker:0,media:1});let snapshots=0,closes=0;
  const freezing=runtime.freeze(job({async snapshot(){snapshots++;return snapshot();},async closeDatabase(){closes++;}}));await until(()=>runtime.status().phase==='draining');assert.equal(snapshots,0);assert.equal(closes,0);hold.resolve();await child;await freezing;assert.equal(snapshots,1);assert.equal(closes,1);
});

test('existing admitted work can perform its final nested DB write while new work receives 503',async()=>{
  const {runtime}=await adopted(),continueOperation=deferred(),started=deferred(),events:string[]=[];const operation=runtime.run('http',async()=>{started.resolve();await continueOperation.promise;await runtime.run('database',async()=>{events.push('late-write');});});await started.promise;
  const freezing=runtime.freeze(job({async stopWorker(){events.push('stop-worker');},async snapshot(){events.push('snapshot');return runtime.run('database',async()=>{assert.equal(runtime.status().counts.database,1);return snapshot();});},async closeDatabase(){events.push('close');}}));await until(()=>runtime.status().phase==='draining');await assert.rejects(runtime.run('http',()=>events.push('new-http')),code('workspace_frozen'));await assert.rejects(runtime.run('database',()=>events.push('new-db')),code('workspace_frozen'));continueOperation.resolve();await operation;await freezing;assert.deepEqual(events,['stop-worker','late-write','snapshot','close']);assert.equal(runtime.status().hasReceipt,true);
});

test('a stopped worker callback must settle and its admitted tick must finish before snapshot or close',async()=>{
  const {runtime}=await adopted(),tickGate=deferred(),stopGate=deferred();let stopping=false,snapshots=0;
  const tick=runtime.run('worker',async()=>{await tickGate.promise;await runtime.run('database',async()=>{});});
  const freezing=runtime.freeze(job({async stopWorker(){stopping=true;await stopGate.promise;await tick;},async snapshot(){snapshots++;return snapshot();}}));await until(()=>stopping);assert.equal(runtime.status().counts.worker,1);assert.equal(runtime.status().pendingLifecycle,1);tickGate.resolve();await tick;assert.equal(snapshots,0);stopGate.resolve();await freezing;assert.equal(snapshots,1);
});

test('concurrent HTTP controls join one job without waiting for their own request leases or double closing',async()=>{
  const {runtime,memory}=await adopted(),start=deferred(),closeGate=deferred();let first!:Promise<FreezeFinalReceipt>,second!:Promise<FreezeFinalReceipt>,closes=0;
  const dependencies=job({async closeDatabase(){closes++;await closeGate.promise;}});
  const a=runtime.run('http',async()=>{await start.promise;first=runtime.freeze(dependencies);return first;});const b=runtime.run('http',async()=>{await start.promise;second=runtime.freeze(dependencies);return second;});start.resolve();await until(()=>runtime.status().phase==='closing');assert.equal(first,second);assert.equal(runtime.status().controls,2);assert.equal(runtime.status().counts.operations,0);assert.equal(closes,1);closeGate.resolve();const [ra,rb]=await Promise.all([a,b]);assert.equal(ra,rb);assert.equal(memory.calls.intent,1);assert.equal(memory.calls.close,1);assert.equal(runtime.status().controls,0);assert.equal(runtime.freeze(job()),first);assert.equal(closes,1);
});

test('freezing within a DB transaction, worker or lifecycle callback cannot self-wait',async()=>{
  for(const kind of ['database','worker','mcp-tool'] as const){const {runtime}=await adopted();await runtime.run(kind,()=>assert.rejects(runtime.freeze(job()),code('invalid_options')));assert.equal(runtime.status().phase,'open');}
  for(const outer of ['worker','http'] as const){const {runtime}=await adopted();await runtime.run(outer,()=>runtime.run('http',()=>assert.rejects(runtime.freeze(job()),code('invalid_options'))));assert.equal(runtime.status().phase,'open');}
  const {runtime}=await adopted();await assert.rejects(runtime.freeze(job({async snapshot(){await runtime.freeze(job());return snapshot();}})),code('invalid_options'));assert.equal(runtime.status().phase,'failed');assert.equal(runtime.status().closeInvoked,false);
});

test('drain timeout keeps admission sealed, retains old work and does not snapshot or close later',async()=>{
  const {runtime,memory}=await adopted(),hold=deferred();let writes=0,snapshots=0,closes=0;const old=runtime.run('media',async()=>{await hold.promise;await runtime.run('database',async()=>{writes++;});});
  const freezing=runtime.freeze(job({timeoutMs:30,async snapshot(){snapshots++;return snapshot();},async closeDatabase(){closes++;}}));await assert.rejects(freezing,code('timeout'));assert.equal(runtime.status().phase,'failed');assert.equal(runtime.status().counts.media,1);await assert.rejects(runtime.run('http',()=>{}),code('workspace_frozen'));hold.resolve();await old;await until(()=>runtime.status().pendingLifecycle===0);assert.equal(writes,1);assert.equal(snapshots,0);assert.equal(closes,0);assert.equal(memory.calls.receipt,0);assert.equal(runtime.freeze(job()),freezing);
});

test('worker-stop timeout retains the pending lifecycle and late fulfillment cannot resume the failed pipeline',async()=>{
  const {runtime}=await adopted(),stop=deferred();let snapshots=0;
  await assert.rejects(runtime.freeze(job({timeoutMs:30,stopWorker:()=>stop.promise,async snapshot(){snapshots++;return snapshot();}})),code('timeout'));assert.equal(runtime.status().phase,'failed');assert.ok(runtime.status().pendingLifecycle>=1);stop.resolve();await until(()=>runtime.status().pendingLifecycle===0);assert.equal(snapshots,0);assert.equal(runtime.status().closeInvoked,false);
});

test('snapshot timeout permits an already-started snapshot DB cleanup but never advances to closing',async()=>{
  const {runtime}=await adopted(),finish=deferred();let cleanup=false;
  const freezing=runtime.freeze(job({timeoutMs:30,async snapshot(){return runtime.run('database',async()=>{await finish.promise;await runtime.run('database',async()=>{cleanup=true;});return snapshot();});}}));await assert.rejects(freezing,code('timeout'));assert.equal(runtime.status().counts.database,1);finish.resolve();await until(()=>runtime.status().counts.database===0&&runtime.status().pendingLifecycle===0);assert.equal(cleanup,true);assert.equal(runtime.status().closeInvoked,false);assert.equal(runtime.status().hasReceipt,false);
});

test('close must fulfill before receipt; timeout plus late fulfillment never issues or rebuilds',async()=>{
  const {runtime,memory,identity,host}=await adopted(),close=deferred();let calls=0;
  const freezing=runtime.freeze(job({timeoutMs:40,async closeDatabase(){calls++;await close.promise;}}));await until(()=>runtime.status().closeInvoked);assert.equal(runtime.status().hasReceipt,false);assert.equal(runtime.status().closeFulfilled,false);await assert.rejects(freezing,code('timeout'));assert.equal(runtime.status().phase,'failed');close.resolve();await until(()=>runtime.status().closeFulfilled&&runtime.status().pendingLifecycle===0);assert.equal(memory.calls.receipt,0);assert.equal(runtime.status().hasReceipt,false);const handle=createFreezeRuntime({source:identity,store:memoryStore(identity).store,host});assert.equal(handle.status().phase,'failed');assert.equal(handle.freeze(job()),freezing);assert.equal(calls,1);
});

for(const stage of ['intent','worker','snapshot','close'] as const)test('failure in '+stage+' is fixed/safe and never opens admission or issues a receipt',async()=>{
  const {runtime,memory}=await adopted();if(stage==='intent')memory.store.beginIntent=async()=>{throw new Error(secret);};const deps=job({...(stage==='worker'?{async stopWorker(){throw new Error(secret);}}:{}),...(stage==='snapshot'?{async snapshot(){throw new Error(secret);}}:{}),...(stage==='close'?{async closeDatabase(){throw new Error(secret);}}:{})});
  await assert.rejects(runtime.freeze(deps),code({intent:'store_failed',worker:'worker_stop_failed',snapshot:'snapshot_failed',close:'database_close_failed'}[stage]));assert.equal(runtime.status().phase,'failed');assert.equal(memory.calls.receipt,0);await assert.rejects(runtime.run('http',()=>{}),code('workspace_frozen'));
});

test('falsy callback rejection cannot be mistaken for successful intent persistence',async()=>{
  const {runtime,memory}=await adopted();memory.store.beginIntent=()=>Promise.reject(null);await assert.rejects(runtime.freeze(job()),code('store_failed'));assert.equal(runtime.status().durableIntent,false);assert.equal(memory.calls.close,0);
});

test('a hanging best-effort failure journal cannot hide the drain timeout from its caller',async()=>{
  const {runtime,memory}=await adopted(),active=deferred(),journal=deferred();const ordinary=runtime.run('http',()=>active.promise);const original=memory.store.persistStage;memory.store.persistStage=async input=>{if(input.stage==='failed')await journal.promise;else await original(input);};
  await assert.rejects(runtime.freeze(job({timeoutMs:30})),code('timeout'));assert.equal(runtime.status().phase,'failed');assert.ok(runtime.status().pendingLifecycle>=1);active.resolve();journal.resolve();await ordinary;await until(()=>runtime.status().pendingLifecycle===0);
});

test('cancellation is explicit, stays closed after admission seals, and pre-aborted jobs never start',async()=>{
  const {runtime,memory}=await adopted(),pre=new AbortController();pre.abort();await assert.rejects(runtime.freeze(job({signal:pre.signal})),code('cancelled'));assert.equal(runtime.status().phase,'open');assert.equal(memory.calls.intent,0);
  const active=deferred(),cancel=new AbortController(),ordinary=runtime.run('http',()=>active.promise),freezing=runtime.freeze(job({signal:cancel.signal}));await until(()=>runtime.status().phase==='draining');cancel.abort();await assert.rejects(freezing,code('cancelled'));assert.equal(runtime.status().phase,'failed');assert.equal(runtime.status().closeInvoked,false);active.resolve();await ordinary;
});

test('HMR handles share one ALS, lease registry and terminal state; different identities never replace it',async()=>{
  const {runtime,identity,host}=await adopted(),unused=memoryStore(identity),handle=createFreezeRuntime({source:{instanceId:identity.instanceId,bootId:identity.bootId,sourceId:identity.sourceId},store:unused.store,host}),hold=deferred();const ordinary=runtime.run('http',()=>handle.run('database',()=>hold.promise));assert.equal(handle.status().counts.operations,1);assert.equal(handle.status().counts.database,1);hold.resolve();await ordinary;const receipt=await handle.freeze(job());assert.equal(runtime.status().phase,'closed');assert.equal(unused.calls.read,0);assert.equal(unused.calls.close,0);assert.equal(runtime.freeze(job()),handle.freeze(job()));assert.equal((await runtime.freeze(job())).jobId,receipt.jobId);
  assert.throws(()=>createFreezeRuntime({source:{...identity,bootId:randomUUID()},store:unused.store,host}),code('source_identity_mismatch'));await assert.rejects(handle.run('database',()=>{}),code('workspace_frozen'));assert.equal(runtime.status().closeInvoked,true);
});

test('a job binds its trusted callbacks and a copy of the selected snapshot before later caller mutation',async()=>{
  const {runtime}=await adopted(),hold=deferred(),selected=snapshot(),expected={...selected},events:string[]=[];
  const dependencies=job({async stopWorker(){events.push('original-stop');},async snapshot(){events.push('original-snapshot');return selected;},async closeDatabase(){events.push('original-close');await hold.promise;}}),freezing=runtime.freeze(dependencies);
  dependencies.stopWorker=async()=>{assert.fail('replacement stop must not run');};dependencies.snapshot=async()=>{assert.fail('replacement snapshot must not run');};dependencies.closeDatabase=async()=>{assert.fail('replacement close must not run');};
  await until(()=>runtime.status().closeInvoked);selected.cipherSha256='9'.repeat(64);hold.resolve();const receipt=await freezing;assert.deepEqual(receipt.snapshot,expected);assert.deepEqual(events,['original-stop','original-snapshot','original-close']);
});

test('fresh private store integration signs only an awaited close, and a new bootstrap sees the terminal fence',async()=>{
  const root=await mkdtemp(join(tmpdir(),'reader-freeze-runtime-')),identity=source(),master='fixture-freeze-master-'+randomUUID(),markerFile=join(root,'.fixture-owned');await writeFile(markerFile,identity.bootId,{flag:'wx'});
  try{
    const privateRoot=join(root,'private'),store=createFreezeStore({privateRoot,masterKey:master,source:identity}),trace:string[]=[];
    const traced:FreezeStore={...store,async beginIntent(input){try{return await store.beginIntent(input);}catch(error){trace.push('intent:'+String((error as {code?:string}).code));throw error;}},async persistStage(input){try{await store.persistStage(input);}catch(error){trace.push(input.stage+':'+String((error as {code?:string}).code));throw error;}},async finish(input){try{return await store.finish(input);}catch(error){trace.push('finish:'+String((error as {code?:string}).code));throw error;}}};
    const {runtime}=await adopted({identity,store:traced}),close=deferred(),binding=snapshot();let closes=0;
    const freezing=runtime.freeze(job({snapshot:async()=>binding,async closeDatabase(){closes++;await close.promise;}}));void freezing.catch(()=>{});await until(()=>runtime.status().closeInvoked||runtime.status().phase==='failed');assert.notEqual(runtime.status().phase,'failed',JSON.stringify(trace));assert.equal(verifyFinalFreezeReceipt(undefined,{masterKey:master,sourceId:identity.sourceId}),false);assert.equal(runtime.status().hasReceipt,false);close.resolve();const receipt=await freezing;assert.equal(closes,1);assert.equal(verifyFinalFreezeReceipt(receipt,{masterKey:master,sourceId:identity.sourceId,expectedSnapshot:binding}),true);assert.equal(verifyFinalFreezeReceipt(receipt,{masterKey:master+'wrong',sourceId:identity.sourceId}),false);
    const nextIdentity={...identity,bootId:randomUUID(),instanceId:randomUUID()},nextStore=createFreezeStore({privateRoot,masterKey:master,source:nextIdentity}),next=createFreezeRuntime({source:nextIdentity,store:nextStore,host:{}});await assert.rejects(next.adopt(next.createAdoptionPermit(facts)),code('source_sealed'));assert.equal(next.status().phase,'blocked');assert.equal(next.status().persistedSealed,true);await assert.rejects(next.run('database',()=>assert.fail('must never open DB')),code('not_adopted'));const stored=await nextStore.read();assert.equal(stored.state,'sealed');if(stored.state==='sealed')assert.equal(stored.receipt?.jobId,receipt.jobId);
  }finally{const absolute=resolve(root),parent=resolve(tmpdir()),inside=relative(parent,absolute);assert.ok(inside.startsWith('reader-freeze-runtime-')&&!inside.includes('..')&&!isAbsolute(inside));assert.equal(await readFile(markerFile,'utf8'),identity.bootId);await rm(absolute,{recursive:true,force:true});}
});
