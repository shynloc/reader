import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createLeaveGuardCoordinator,createLatestLeaveGuard,flushStableDraft} from '../src/lib/workbench/leave-guard';

function deferred(){let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done;});return {promise,resolve};}

test('leave coordinator waits for the guard and async action in order',async()=>{
  const coordinator=createLeaveGuardCoordinator(),saving=deferred(),action=deferred(),started=deferred(),events:string[]=[];
  coordinator.register(async()=>{events.push('saving');started.resolve();await saving.promise;events.push('saved');});
  const result=coordinator.run(async()=>{events.push('leaving');await action.promise;events.push('left');});
  assert.equal(coordinator.pending,true);await started.promise;assert.deepEqual(events,['saving']);saving.resolve();
  await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(events,['saving','saved','leaving']);assert.equal(coordinator.pending,true);
  action.resolve();await result;assert.deepEqual(events,['saving','saved','leaving','left']);assert.equal(coordinator.pending,false);
});

test('rapid requests share one promise and execute only the first destination',async()=>{
  const coordinator=createLeaveGuardCoordinator(),saving=deferred(),destinations:string[]=[];let calls=0;
  coordinator.register(async()=>{calls++;await saving.promise;});
  const first=coordinator.run(()=>{destinations.push('reading');}),second=coordinator.run(()=>{destinations.push('logout');});
  assert.equal(first,second);saving.resolve();await Promise.all([first,second]);assert.equal(calls,1);assert.deepEqual(destinations,['reading']);
  await coordinator.run(()=>{destinations.push('topics');});assert.equal(calls,2);assert.deepEqual(destinations,['reading','topics']);
});

test('failed saving propagates its real error, retains the page and allows retry',async()=>{
  const coordinator=createLeaveGuardCoordinator(),failure=new Error('Fixture revision conflict');let failed=true,actions=0;
  coordinator.register(async()=>{if(failed)throw failure;});
  await assert.rejects(coordinator.run(()=>{actions++;}),error=>error===failure);assert.equal(actions,0);assert.equal(coordinator.pending,false);
  failed=false;await coordinator.run(()=>{actions++;});assert.equal(actions,1);
});

test('action failures clear the pending state and do not permanently lock navigation',async()=>{
  const coordinator=createLeaveGuardCoordinator(),failure=new Error('Fixture logout failed');
  await assert.rejects(coordinator.run(async()=>{throw failure;}),error=>error===failure);assert.equal(coordinator.pending,false);
  let recovered=false;await coordinator.run(()=>{recovered=true;});assert.equal(recovered,true);
});

test('old component cleanup cannot remove the newer registered guard',async()=>{
  const coordinator=createLeaveGuardCoordinator(),calls:string[]=[];
  const oldCleanup=coordinator.register(()=>{calls.push('old');}),newCleanup=coordinator.register(()=>{calls.push('current');});oldCleanup();
  await coordinator.run(()=>{calls.push('leave');});assert.deepEqual(calls,['current','leave']);newCleanup();
  await coordinator.run(()=>{calls.push('leave-without-editor');});assert.deepEqual(calls,['current','leave','leave-without-editor']);
});

test('guard replacement during saving refuses the pending leave rather than bypassing new state',async()=>{
  const coordinator=createLeaveGuardCoordinator(),saving=deferred(),started=deferred(),calls:string[]=[];
  const oldCleanup=coordinator.register(async()=>{started.resolve();await saving.promise;});const result=coordinator.run(()=>{calls.push('wrong-target');});
  await started.promise;coordinator.register(()=>{calls.push('new-editor-saved');});oldCleanup();saving.resolve();await assert.rejects(result,/页面状态已变化/);assert.equal(calls.length,0);
  await coordinator.run(()=>{calls.push('new-target');});assert.deepEqual(calls,['new-editor-saved','new-target']);
});

test('a transient registration change before the request starts also refuses leaving',async()=>{
  const coordinator=createLeaveGuardCoordinator();let actions=0;const result=coordinator.run(()=>{actions++;});
  const cleanup=coordinator.register(()=>{});cleanup();await assert.rejects(result,/页面状态已变化/);assert.equal(actions,0);
});

test('unrelated old cleanup during the current save does not invalidate it',async()=>{
  const coordinator=createLeaveGuardCoordinator(),saving=deferred(),started=deferred();let actions=0;
  const oldCleanup=coordinator.register(()=>{});coordinator.register(async()=>{started.resolve();await saving.promise;});const result=coordinator.run(()=>{actions++;});
  await started.promise;oldCleanup();saving.resolve();await result;assert.equal(actions,1);
});

test('a stable draft flush waits for the actual save',async()=>{
  const saving=deferred(),started=deferred();let finished=false,calls=0;
  const result=flushStableDraft({snapshot:()=>'same-current-draft',flush:async()=>{calls++;started.resolve();await saving.promise;}}).then(()=>{finished=true;});
  await started.promise;assert.equal(finished,false);saving.resolve();await result;assert.equal(calls,1);assert.equal(finished,true);
});

test('edits received while saving are captured by another flush before leaving',async()=>{
  const saving=deferred(),started=deferred();let draft='first',calls=0;const saved:string[]=[];
  const result=flushStableDraft({snapshot:()=>draft,flush:async()=>{calls++;const captured=draft;if(calls===1){started.resolve();await saving.promise;}saved.push(captured);}});
  await started.promise;draft='second';saving.resolve();await result;assert.deepEqual(saved,['first','second']);assert.equal(calls,2);
});

test('continually changing drafts exhaust bounded checks and keep the page',async()=>{
  let revision=0,calls=0;
  await assert.rejects(flushStableDraft({snapshot:()=>String(revision),flush:async()=>{calls++;revision++;}}),/当前页面已保留/);assert.equal(calls,3);
  calls=0;await assert.rejects(flushStableDraft({snapshot:()=>String(revision),flush:async()=>{calls++;revision++;},maxAttempts:1}),/当前页面已保留/);assert.equal(calls,1);
});

test('flush failures stop immediately and preserve the original reason',async()=>{
  const failure=new Error('Fixture network unavailable');let calls=0;
  await assert.rejects(flushStableDraft({snapshot:()=>'draft',flush:async()=>{calls++;throw failure;}}),error=>error===failure);assert.equal(calls,1);
});

test('invalid retry bounds reject without invoking any save',async()=>{
  let calls=0;for(const maxAttempts of [0,-1,1.5,21,Number.NaN,Infinity])await assert.rejects(flushStableDraft({snapshot:()=>'draft',flush:async()=>{calls++;},maxAttempts}),TypeError);assert.equal(calls,0);
});

test('a latest-state guard keeps its identity while an in-flight edit is flushed from the newer render',async()=>{
  const saving=deferred(),started=deferred(),saved:string[]=[];let calls=0;
  const latest=createLatestLeaveGuard({id:'original-project',body:'first',context:'materials'}, {fingerprint:state=>JSON.stringify(state),flush:async state=>{calls++;if(calls===1){started.resolve();await saving.promise;}saved.push(state.id+':'+state.body+':'+state.context);}}),guard=latest.guard;
  const result=guard();await started.promise;latest.update({id:'original-project',body:'second',context:'updated materials'});assert.equal(latest.guard,guard);saving.resolve();await result;
  assert.deepEqual(saved,['original-project:first:materials','original-project:second:updated materials']);assert.equal(calls,2);
});

test('a latest-state guard uses current callbacks and still refuses a continuously changing draft',async()=>{
  const saved:string[]=[];type State={body:string;save:()=>Promise<void>};
  const latest=createLatestLeaveGuard<State>({body:'initial',save:async()=>{saved.push('old callback');}}, {fingerprint:state=>state.body,flush:state=>state.save()});
  latest.update({body:'current',save:async()=>{saved.push('current callback');}});await latest.guard();assert.deepEqual(saved,['current callback']);
  let revision=0;const changes=createLatestLeaveGuard({revision:0},{fingerprint:state=>String(state.revision),flush:async()=>{changes.update({revision:++revision});}});
  await assert.rejects(Promise.resolve(changes.guard()),/当前页面已保留/);assert.equal(revision,3);
});
