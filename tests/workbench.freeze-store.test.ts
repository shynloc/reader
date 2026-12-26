import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,readFile,readdir,realpath,lstat,rm,unlink,link,symlink,chmod} from 'node:fs/promises';
import {basename,dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {createFreezeStore,freezeStoreNodeIO,verifyFinalFreezeReceipt,FreezeStoreError,type FreezeStore,type FreezeStoreIO,type FreezeStoreState,type FreezeSourceIdentity,type FreezeSnapshotBinding,type FreezeDrainEvidence,type FinishFreezeInput} from '../src/lib/workbench/freeze-store';

const master='freeze-store-fixture-only-'+randomBytes(32).toString('hex'),secretMarker='NEVER_ECHO_FREEZE_STORE_FIXTURE_PRIVATE_PATH_KEY';
const source:FreezeSourceIdentity={sourceId:'a'.repeat(64),bootId:randomUUID(),instanceId:randomUUID()};
const times={started:'2026-10-29T00:00:00.000Z',draining:'2026-10-29T00:00:01.000Z',drained:'2026-10-29T00:00:01.500Z',snapshotting:'2026-10-29T00:00:02.000Z',closing:'2026-10-29T00:00:03.000Z',closed:'2026-10-29T00:00:04.000Z'};
const snapshot:FreezeSnapshotBinding={artifactId:randomUUID(),cipherSha256:'b'.repeat(64),plaintextSha256:'c'.repeat(64),databaseSha256:'d'.repeat(64),schemaSha256:'e'.repeat(64)};
const drained:FreezeDrainEvidence={drainedAt:times.drained,counts:{operations:0,database:0,worker:0,media:0}};
const clone=<T>(value:T):T=>structuredClone(value);
function error(expected:string){return (actual:unknown)=>{assert.ok(actual instanceof FreezeStoreError);assert.equal(actual.code,expected);assert.doesNotMatch(String(actual)+JSON.stringify(actual),new RegExp(secretMarker+'|'+master));assert.equal(Object.hasOwn(actual,'cause'),false);return true;};}
function sealed(value:FreezeStoreState){assert.equal(value.state,'sealed');assert.notEqual(value.state,'open');return value as Extract<FreezeStoreState,{state:'sealed'}>;}
async function fixture(run:(base:string,root:string)=>Promise<void>){
  const base=await mkdtemp(join(tmpdir(),'reader-freeze-store-fixture-')),marker='reader-freeze-store-owned-fixture-v1\n',root=join(base,'state');await writeFile(join(base,'.fixture'),marker,{flag:'wx',mode:0o600});
  try{await run(base,root);}finally{const absolute=await realpath(base);assert.equal(dirname(absolute).toLowerCase(),(await realpath(tmpdir())).toLowerCase());assert.ok(basename(absolute).startsWith('reader-freeze-store-fixture-'));assert.equal((await lstat(absolute)).isSymbolicLink(),false);assert.equal(await readFile(join(absolute,'.fixture'),'utf8'),marker);await rm(absolute,{recursive:true,force:false});}
}
function store(root:string,io?:Partial<FreezeStoreIO>,identity:FreezeSourceIdentity=source){return createFreezeStore({privateRoot:root,masterKey:master,source:identity,now:()=>times.closed,...(io?{io}:{})});}
async function prepare(value:FreezeStore,jobId=randomUUID()){
  await value.beginIntent({jobId,startedAt:times.started});await value.persistStage({jobId,stage:'draining',at:times.draining});await value.persistStage({jobId,stage:'snapshotting',at:times.snapshotting});await value.persistStage({jobId,stage:'closing',at:times.closing});return jobId;
}
const finish=(value:FreezeStore,jobId:string,extras:Partial<FinishFreezeInput>={})=>value.finish({jobId,snapshot:clone(snapshot),drained:clone(drained),close:async()=>{},...extras});
async function hasClosed(root:string){return (await readdir(root)).includes('closed.json');}

test('construction performs no filesystem IO and validates trusted source/key/root/options',async()=>fixture(async(_base,root)=>{
  let calls=0;const io:Partial<FreezeStoreIO>={async lstat(){calls++;throw new Error(secretMarker);}};const instance=store(root,io);assert.equal(calls,0);assert.equal(sealed(await instance.read()).reason,'storage_unavailable');assert.equal(calls,1);
  for(const patch of [{privateRoot:'relative'},{masterKey:'short'},{source:{...source,bootId:'not-a-uuid'}},{source:{...source,sourceId:'not-a-hash'}},{extra:secretMarker}])assert.throws(()=>createFreezeStore({privateRoot:root,masterKey:master,source,...patch} as Parameters<typeof createFreezeStore>[0]),error('invalid_options'));
}));

test('missing state and a genuinely empty dedicated root are open, without creating files on read',async()=>fixture(async(base,root)=>{
  assert.deepEqual(await store(root).read(),{state:'open'});assert.deepEqual(await readdir(base),['.fixture']);await mkdir(root,{mode:0o700});assert.deepEqual(await store(root).read(),{state:'open'});assert.deepEqual(await readdir(root),[]);
}));

test('intent is source-MAC-bound, exclusive, idempotent and durably sealed before later stages',async()=>fixture(async(_base,root)=>{
  const instance=store(root),jobId=randomUUID(),input={jobId,startedAt:times.started};const first=await instance.beginIntent(input),second=await instance.beginIntent(input);assert.deepEqual(first,second);assert.equal(first.sourceId,source.sourceId);assert.equal(first.jobId,jobId);assert.ok(Object.isFrozen(first));const state=sealed(await instance.read());assert.equal(state.stage,'intent');assert.deepEqual(state.intent,first);assert.deepEqual((await readdir(root)).sort(),['identity.json','intent.json']);
  for(const name of ['identity.json','intent.json']){const stat=await lstat(join(root,name),{bigint:true});assert.equal(stat.isFile(),true);assert.equal(stat.isSymbolicLink(),false);assert.equal(stat.nlink,1n);if(process.platform!=='win32')assert.equal(stat.mode&0o077n,0n);assert.equal((await readFile(join(root,name),'utf8')).includes(master),false);}
  await assert.rejects(instance.beginIntent({...input,jobId:randomUUID()}),error('store_sealed'));
}));

test('stages are monotonic, same-stage exact replays are idempotent, and no old record is overwritten',async()=>fixture(async(_base,root)=>{
  const instance=store(root),jobId=randomUUID();await instance.beginIntent({jobId,startedAt:times.started});await assert.rejects(instance.persistStage({jobId,stage:'closing',at:times.closing}),error('invalid_stage'));assert.equal(sealed(await instance.read()).stage,'intent');
  const input={jobId,stage:'draining' as const,at:times.draining};await instance.persistStage(input);const bytes=await readFile(join(root,'stage-draining.json'));await instance.persistStage(input);assert.deepEqual(await readFile(join(root,'stage-draining.json')),bytes);await assert.rejects(instance.persistStage({...input,at:times.snapshotting}),error('invalid_stage'));assert.deepEqual(await readFile(join(root,'stage-draining.json')),bytes);
  await assert.rejects(instance.persistStage({jobId:randomUUID(),stage:'snapshotting',at:times.snapshotting}),error('job_mismatch'));await assert.rejects(store(root,undefined,{...source,instanceId:randomUUID()}).persistStage({jobId,stage:'snapshotting',at:times.snapshotting}),error('job_mismatch'));
}));

test('intent and stage arguments are captured before async IO instead of following caller mutations',async()=>fixture(async(_base,root)=>{
  const instance=store(root),jobId=randomUUID(),input={jobId,startedAt:times.started},begun=instance.beginIntent(input);input.jobId=randomUUID();input.startedAt=times.closed;assert.equal((await begun).jobId,jobId);assert.equal(sealed(await instance.read()).intent!.startedAt,times.started);
  const stage={jobId,stage:'draining' as 'draining'|'failed',at:times.draining},saved=instance.persistStage(stage);stage.jobId=randomUUID();stage.stage='failed';stage.at=times.closed;await saved;assert.equal(sealed(await instance.read()).stage,'draining');assert.equal((await readdir(root)).includes('stage-failed.json'),false);
}));

test('finish cannot sign a closed:true object, a missing closing stage or nonzero drain counts',async()=>fixture(async(_base,root)=>{
  const instance=store(root),jobId=randomUUID();await instance.beginIntent({jobId,startedAt:times.started});let calls=0;await assert.rejects(finish(instance,jobId,{close:async()=>{calls++;}}),error('invalid_stage'));assert.equal(calls,0);
  await instance.persistStage({jobId,stage:'draining',at:times.draining});await instance.persistStage({jobId,stage:'snapshotting',at:times.snapshotting});await instance.persistStage({jobId,stage:'closing',at:times.closing});
  await assert.rejects(finish(instance,jobId,{close:{closed:true} as unknown as ()=>Promise<void>}),error('invalid_options'));
  for(const kind of ['operations','database','worker','media'] as const){const bad=clone(drained);(bad.counts as Record<string,number>)[kind]=1;await assert.rejects(finish(instance,jobId,{drained:bad,close:async()=>{calls++;}}),error('invalid_options'));}assert.equal(calls,0);assert.equal(await hasClosed(root),false);
}));

test('final receipt is published only after close fulfills and binds identity, snapshot, timestamps and exact zero counts',async()=>fixture(async(_base,root)=>{
  const instance=store(root),jobId=await prepare(instance);let release!:()=>void,entered!:()=>void,calls=0,done=false;const gate=new Promise<void>(yes=>release=yes),ready=new Promise<void>(yes=>entered=yes);
  const pending=finish(instance,jobId,{close:async()=>{calls++;entered();await gate;}}).then(value=>{done=true;return value;});await ready;assert.equal(calls,1);assert.equal(done,false);assert.equal(await hasClosed(root),false);assert.equal(sealed(await instance.read()).stage,'closing');release();const receipt=await pending;
  assert.equal(done,true);assert.equal(receipt.sourceId,source.sourceId);assert.equal(receipt.bootId,source.bootId);assert.equal(receipt.instanceId,source.instanceId);assert.equal(receipt.jobId,jobId);assert.equal(receipt.startedAt,times.started);assert.equal(receipt.drainedAt,times.drained);assert.equal(receipt.closedAt,times.closed);assert.deepEqual(receipt.counts,drained.counts);assert.deepEqual(receipt.snapshot,snapshot);assert.ok(Object.isFrozen(receipt)&&Object.isFrozen(receipt.snapshot));assert.equal(verifyFinalFreezeReceipt(receipt,{masterKey:master,sourceId:source.sourceId,expectedSnapshot:snapshot}),true);assert.equal(sealed(await instance.read()).reason,'closed');assert.equal(await hasClosed(root),true);assert.equal((await readdir(root)).some(name=>name.startsWith('.pending-')),false);
  assert.equal(instance.durability,process.platform==='win32'?'file-fsync-windows-directory-sync-unavailable':'file-and-directory-fsync');assert.equal(JSON.stringify(receipt).includes(master),false);assert.equal(JSON.stringify(receipt).includes(root),false);
}));

test('same-store concurrent finish calls join, and another store instance cannot execute close twice',async()=>fixture(async(_base,root)=>{
  const instance=store(root),jobId=await prepare(instance);let release!:()=>void,entered!:()=>void,calls=0;const gate=new Promise<void>(yes=>release=yes),ready=new Promise<void>(yes=>entered=yes),close=async()=>{calls++;entered();await gate;};
  const first=finish(instance,jobId,{close}),second=finish(instance,jobId,{close});assert.equal(first,second);await ready;
  await assert.rejects(finish(store(root),jobId,{close:async()=>{calls++;}}),error('store_sealed'));assert.equal(calls,1);release();const receipt=await first;assert.deepEqual(await second,receipt);assert.deepEqual(await finish(instance,jobId,{close:async()=>{calls++;}}),receipt);assert.deepEqual(await finish(store(root),jobId,{close:async()=>{calls++;}}),receipt);assert.equal(calls,1);
}));

test('finish snapshots signed fields before await and rejects reuse with changed snapshot bindings',async()=>fixture(async(_base,root)=>{
  const instance=store(root),jobId=await prepare(instance);let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(yes=>release=yes),ready=new Promise<void>(yes=>entered=yes),input={jobId,snapshot:clone(snapshot),drained:clone(drained),close:async()=>{entered();await gate;}};
  const pending=instance.finish(input);input.snapshot.cipherSha256='f'.repeat(64);input.drained.drainedAt=times.started;await ready;await assert.rejects(instance.finish(input),error('job_mismatch'));release();const receipt=await pending;assert.deepEqual(receipt.snapshot,snapshot);assert.equal(receipt.drainedAt,times.drained);
}));

test('closed state stays sealed across boots and instance IDs without resetting or adopting the old identity',async()=>fixture(async(_base,root)=>{
  const instance=store(root),jobId=await prepare(instance),receipt=await finish(instance,jobId),other=store(root,undefined,{...source,bootId:randomUUID(),instanceId:randomUUID()}),read=sealed(await other.read());assert.equal(read.reason,'closed');assert.deepEqual(read.receipt,receipt);assert.equal(verifyFinalFreezeReceipt(read.receipt,{masterKey:master,sourceId:source.sourceId}),true);
  let calls=0;await assert.rejects(other.beginIntent({jobId:randomUUID(),startedAt:times.started}),error('store_sealed'));await assert.rejects(other.persistStage({jobId,stage:'failed',at:times.closed}),error('store_sealed'));await assert.rejects(finish(other,jobId,{close:async()=>{calls++;}}),error('store_sealed'));assert.equal(calls,0);assert.equal(Object.hasOwn(other,'reset'),false);assert.deepEqual(sealed(await instance.read()).receipt,receipt);
}));

test('wrong source or master cannot turn an existing intent or closed marker into an open store',async()=>fixture(async(_base,root)=>{
  const instance=store(root),jobId=await prepare(instance);assert.equal(sealed(await store(root,undefined,{...source,sourceId:'f'.repeat(64)}).read()).reason,'source_mismatch');const wrong=createFreezeStore({privateRoot:root,masterKey:master+'wrong',source});assert.equal(sealed(await wrong.read()).reason,'invalid_state');await finish(instance,jobId);assert.equal(sealed(await wrong.read()).state,'sealed');assert.equal(sealed(await store(root,undefined,{...source,sourceId:'f'.repeat(64)}).read()).state,'sealed');
}));

test('receipt verifier rejects bad MAC/source/master/snapshot/shape/nonzero counts without throwing',async()=>fixture(async(_base,root)=>{
  const instance=store(root),jobId=await prepare(instance),receipt=await finish(instance,jobId);assert.equal(verifyFinalFreezeReceipt(receipt,{masterKey:master+'wrong',sourceId:source.sourceId}),false);assert.equal(verifyFinalFreezeReceipt(receipt,{masterKey:master,sourceId:'f'.repeat(64)}),false);assert.equal(verifyFinalFreezeReceipt(receipt,{masterKey:master,sourceId:source.sourceId,expectedSnapshot:{...snapshot,artifactId:randomUUID()}}),false);
  for(const altered of [{...receipt,mac:'0'.repeat(64)},{...receipt,closed:true},{...receipt,counts:{...receipt.counts,operations:1}},{...receipt,bootId:randomUUID()},null,{},'closed:true'])assert.equal(verifyFinalFreezeReceipt(altered,{masterKey:master,sourceId:source.sourceId}),false);
}));

test('close rejection leaves a durable sealed claim, and the same job cannot retry the close callback',async()=>fixture(async(_base,root)=>{
  const instance=store(root),jobId=await prepare(instance);let calls=0;const close=async()=>{calls++;throw new Error(secretMarker+master);};await assert.rejects(finish(instance,jobId,{close}),error('close_failed'));assert.equal(await hasClosed(root),false);assert.equal(sealed(await instance.read()).stage,'closing');await assert.rejects(finish(instance,jobId,{close}),error('close_failed'));await assert.rejects(finish(store(root),jobId,{close}),error('store_sealed'));assert.equal(calls,1);
}));

test('a callback returning closed:true instead of fulfilled void cannot create a receipt',async()=>fixture(async(_base,root)=>{
  const instance=store(root),jobId=await prepare(instance);await assert.rejects(finish(instance,jobId,{close:(async()=>({closed:true})) as unknown as ()=>Promise<void>}),error('close_failed'));assert.equal(await hasClosed(root),false);sealed(await instance.read());
}));

test('close timeout never signs after a late fulfillment',async()=>fixture(async(_base,root)=>{
  const instance=store(root),jobId=await prepare(instance);let release!:()=>void,calls=0;const gate=new Promise<void>(yes=>release=yes),close=async()=>{calls++;await gate;};await assert.rejects(finish(instance,jobId,{close,closeTimeoutMs:10}),error('close_timeout'));assert.equal(calls,1);assert.equal(await hasClosed(root),false);release();await delay(10);assert.equal(await hasClosed(root),false);sealed(await instance.read());await assert.rejects(finish(instance,jobId,{close}),error('close_timeout'));assert.equal(calls,1);
}));

test('aborted-before-close never calls close, and cancellation during close never signs on late fulfillment',async()=>fixture(async(_base,root)=>{
  const instance=store(root),jobId=await prepare(instance),cancelled=new AbortController();cancelled.abort();let calls=0;await assert.rejects(finish(instance,jobId,{signal:cancelled.signal,close:async()=>{calls++;}}),error('cancelled'));assert.equal(calls,0);assert.equal(await hasClosed(root),false);
  // A different untouched store exercises cancellation after the callback actually started.
  const otherRoot=join(dirname(root),'other-state'),other=store(otherRoot),otherJob=await prepare(other),controller=new AbortController();let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(yes=>release=yes),ready=new Promise<void>(yes=>entered=yes),pending=finish(other,otherJob,{signal:controller.signal,close:async()=>{calls++;entered();await gate;}});await ready;controller.abort();await assert.rejects(pending,error('cancelled'));release();await delay(10);assert.equal(await hasClosed(otherRoot),false);assert.equal(calls,1);sealed(await other.read());
}));

test('a failed stage during an in-flight close prevents a later fulfillment from publishing a receipt',async()=>fixture(async(_base,root)=>{
  const instance=store(root),jobId=await prepare(instance);let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(yes=>release=yes),ready=new Promise<void>(yes=>entered=yes),pending=finish(instance,jobId,{close:async()=>{entered();await gate;}});await ready;await instance.persistStage({jobId,stage:'failed',at:times.closed});assert.equal(sealed(await instance.read()).stage,'failed');release();await assert.rejects(pending,error('store_sealed'));assert.equal(await hasClosed(root),false);
}));

test('cancellation after close fulfillment but before final publish leaves an incomplete sealed marker',async()=>fixture(async(_base,root)=>{
  const controller=new AbortController();let closed=false;const io:Partial<FreezeStoreIO>={async open(path,flags,mode){const handle=await freezeStoreNodeIO.open(path,flags,mode);return {...handle,async sync(){await handle.sync();if(closed)controller.abort();}};}};
  const instance=store(root,io),jobId=await prepare(instance);await assert.rejects(finish(instance,jobId,{signal:controller.signal,close:async()=>{closed=true;}}),error('cancelled'));assert.equal(closed,true);assert.equal(await hasClosed(root),false);assert.equal(sealed(await instance.read()).reason,'incomplete_state');
}));

test('partial writes and reads are completed before publishing authenticated records',async()=>fixture(async(_base,root)=>{
  const io:Partial<FreezeStoreIO>={async open(path,flags,mode){const handle=await freezeStoreNodeIO.open(path,flags,mode);return {...handle,write:(buffer,offset,length,position)=>handle.write(buffer,offset,Math.min(7,length),position),read:(buffer,offset,length,position)=>handle.read(buffer,offset,Math.min(11,length),position)};}};
  const instance=store(root,io),jobId=await prepare(instance),receipt=await finish(instance,jobId);assert.equal(verifyFinalFreezeReceipt(receipt,{masterKey:master,sourceId:source.sourceId}),true);assert.equal(sealed(await instance.read()).reason,'closed');
}));

test('interrupted first intent staging is sealed rather than cleaned back to missing/open',async()=>fixture(async(_base,root)=>{
  const io:Partial<FreezeStoreIO>={async open(path,flags,mode){const handle=await freezeStoreNodeIO.open(path,flags,mode);return {...handle,async sync(){throw Object.assign(new Error(secretMarker),{code:'ENOSPC'});}};}};const instance=store(root,io);await assert.rejects(instance.beginIntent({jobId:randomUUID(),startedAt:times.started}),error('storage_unavailable'));assert.ok((await readdir(root)).some(name=>name.startsWith('.pending-')));assert.equal(sealed(await store(root).read()).reason,'incomplete_state');
}));

test('a valid identity-only crash before the first intent remains sealed across new store instances',async()=>fixture(async(_base,root)=>{
  let writes=0;const io:Partial<FreezeStoreIO>={async open(path,flags,mode){if(basename(path).startsWith('.pending-')&&++writes===2)throw new Error(secretMarker);return freezeStoreNodeIO.open(path,flags,mode);}};const instance=store(root,io);
  await assert.rejects(instance.beginIntent({jobId:randomUUID(),startedAt:times.started}),error('storage_unavailable'));assert.deepEqual(await readdir(root),['identity.json']);assert.equal(sealed(await store(root).read()).reason,'incomplete_state');await assert.rejects(store(root).beginIntent({jobId:randomUUID(),startedAt:times.started}),error('store_sealed'));assert.deepEqual(await readdir(root),['identity.json']);
}));

test('directory fsync failure after identity publication cannot reopen an unfinished freeze',async()=>fixture(async(_base,root)=>{
  const io:Partial<FreezeStoreIO>={async syncDirectory(){throw new Error(secretMarker);}};await assert.rejects(store(root,io).beginIntent({jobId:randomUUID(),startedAt:times.started}),error('storage_unavailable'));assert.deepEqual(await readdir(root),['identity.json']);assert.equal(sealed(await store(root).read()).reason,'incomplete_state');
}));

test('final receipt disk failure does not return a receipt or reopen the source',async()=>fixture(async(_base,root)=>{
  let closed=false;const io:Partial<FreezeStoreIO>={async open(path,flags,mode){const handle=await freezeStoreNodeIO.open(path,flags,mode);return {...handle,async sync(){if(closed)throw new Error(secretMarker+master);await handle.sync();}};}};const instance=store(root,io),jobId=await prepare(instance);await assert.rejects(finish(instance,jobId,{close:async()=>{closed=true;}}),error('storage_unavailable'));assert.equal(closed,true);assert.equal(await hasClosed(root),false);assert.equal(sealed(await store(root).read()).reason,'incomplete_state');
}));

for(const corruption of ['invalid-json','bad-mac','pending','unknown-file','missing-intent'] as const)test('persistent '+corruption+' never becomes an open store',async()=>fixture(async(_base,root)=>{
  const instance=store(root),jobId=await prepare(instance);
  if(corruption==='invalid-json')await writeFile(join(root,'intent.json'),'{broken');
  if(corruption==='bad-mac'){const value=JSON.parse(await readFile(join(root,'intent.json'),'utf8'));value.mac='0'.repeat(64);await writeFile(join(root,'intent.json'),JSON.stringify(value));}
  if(corruption==='pending')await writeFile(join(root,'.pending-'+randomUUID()),Buffer.alloc(0),{flag:'wx',mode:0o600});
  if(corruption==='unknown-file')await writeFile(join(root,'unrecognised'),secretMarker,{flag:'wx',mode:0o600});
  if(corruption==='missing-intent')await unlink(join(root,'intent.json'));
  assert.equal(sealed(await store(root).read()).state,'sealed');let calls=0;await assert.rejects(finish(store(root),jobId,{close:async()=>{calls++;}}),error('store_sealed'));assert.equal(calls,0);
}));

test('hard-linked state files fail closed without following another path',async()=>fixture(async(base,root)=>{
  const instance=store(root);await instance.beginIntent({jobId:randomUUID(),startedAt:times.started});await link(join(root,'intent.json'),join(base,'intent-alias'));assert.equal(sealed(await instance.read()).reason,'invalid_state');
}));

test('symlink or junction roots fail closed and cannot place markers outside the trusted root',async t=>fixture(async(base,root)=>{
  const other=join(base,'other');await mkdir(other,{mode:0o700});await writeFile(join(other,'preserved'),secretMarker,{mode:0o600});try{await symlink(other,root,process.platform==='win32'?'junction':'dir');}catch(error){if(['EPERM','EACCES'].includes((error as NodeJS.ErrnoException).code||'')){t.skip('OS symlink privilege unavailable');return;}throw error;}
  const instance=store(root);assert.equal(sealed(await instance.read()).reason,'storage_unavailable');await assert.rejects(instance.beginIntent({jobId:randomUUID(),startedAt:times.started}),error('store_sealed'));assert.deepEqual(await readdir(other),['preserved']);
}));

test('POSIX state file permissions are private; Windows limitation is declared',async t=>fixture(async(_base,root)=>{
  const instance=store(root);await instance.beginIntent({jobId:randomUUID(),startedAt:times.started});if(process.platform==='win32'){assert.equal(instance.durability,'file-fsync-windows-directory-sync-unavailable');return;}await chmod(join(root,'intent.json'),0o644);assert.equal(sealed(await instance.read()).reason,'storage_unavailable');await chmod(join(root,'intent.json'),0o600);assert.equal(sealed(await instance.read()).stage,'intent');
}));
