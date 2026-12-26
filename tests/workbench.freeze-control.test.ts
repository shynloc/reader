import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {createLocalFreezeController,type LocalFreezeControlDependencies} from '../src/lib/workbench/freeze-control';
import {createFreezeRuntime} from '../src/lib/workbench/freeze-runtime';
import {createFreezeStore,verifyFinalFreezeReceipt} from '../src/lib/workbench/freeze-store';
import {createLocalFreezeAdapters} from '../src/lib/workbench/freeze-http';
import {isLocalFreezeUnavailable} from '../src/lib/workbench/freeze-integration';
import {verifyFinalSourcePackage} from '../src/lib/workbench/final-source-package';
import type {SourceSnapshotArtifactSummary} from '../src/lib/workbench/source-snapshot-control';
import type {Actor} from '../src/lib/workbench/types';

const secret='FIXTURE_PRIVATE_PATH_MASTER_OR_DATABASE_ERROR_DO_NOT_ECHO',origin='http://localhost:4192';
const owner:Actor={id:randomUUID(),type:'owner',name:'Fixture Owner',scopes:['*']};
const sha=(value:Uint8Array|string)=>createHash('sha256').update(value).digest('hex');
function deferred(){let resolve!:()=>void;const promise=new Promise<void>(yes=>resolve=yes);return {promise,resolve};}
async function until(check:()=>boolean){const end=Date.now()+10000;while(!check()){assert.ok(Date.now()<end,'fixture deadline');await new Promise<void>(resolve=>setTimeout(resolve,1));}}
async function fixture(run:(f:Awaited<ReturnType<typeof setup>>)=>Promise<void>){
  const root=await realpath(await mkdtemp(join(tmpdir(),'reader-freeze-control-'))),nonce=randomUUID();await writeFile(join(root,'.fixture'),nonce,{flag:'wx'});
  try{const f=await setup(root);try{await run(f);}finally{await until(()=>f.runtime.status().pendingLifecycle===0);}}
  finally{assert.equal(dirname(root).toLowerCase(),(await realpath(tmpdir())).toLowerCase());assert.ok(basename(root).startsWith('reader-freeze-control-'));assert.equal(await readFile(join(root,'.fixture'),'utf8'),nonce);await rm(root,{recursive:true,force:false});}
}
async function setup(root:string){
  const masterKey='fixture-only-'+randomBytes(32).toString('hex'),source={sourceId:sha(randomBytes(20)),bootId:randomUUID(),instanceId:randomUUID()},store=createFreezeStore({privateRoot:join(root,'store'),masterKey,source}),runtime=createFreezeRuntime({source,store,host:{}});
  await runtime.adopt(runtime.createAdoptionPermit({trackingEnabled:true,instrumentationBeforeWorker:true,legacyDatabasePresent:false,legacyWorkerPresent:false}));
  const bytes=Buffer.concat([Buffer.from('RWBSP01\n'),randomBytes(200)]),calls={actor:0,stop:0,snapshot:0,close:0,open:0,cancel:0},seen:{timeout?:number;actor?:Actor}={};let summary:SourceSnapshotArtifactSummary;
  const dependencies:LocalFreezeControlDependencies={
    async actor(){calls.actor++;return owner;},async status(){const value=runtime.status();return {local:true,tracking:true,blocked:value.phase!=='open',phase:value.phase,runtime:{phase:value.phase,source:value.source,counts:value.counts,adopted:value.adopted,jobId:value.jobId,closeInvoked:value.closeInvoked,closeFulfilled:value.closeFulfilled,hasReceipt:value.hasReceipt}};},
    async runtime(){return {...runtime,freeze(options){seen.timeout=options.timeoutMs;return runtime.freeze(options);}};},masterKey:()=>masterKey,
    async stopWorker(){calls.stop++;},async closeDatabase(){calls.close++;},
    async createSnapshot(actor){calls.snapshot++;seen.actor=actor;summary={id:randomUUID(),createdAt:new Date().toISOString(),mode:'rehearsal',cutoverFrozen:false,sourceMediaInitialized:false,database:{tables:15,rows:37,schemaHash:'3'.repeat(64),dataHash:'4'.repeat(64)},media:{files:0,bytes:0,referenced:0,unreferenced:0},archive:{bytes:bytes.length,cipherHash:sha(bytes),plainHash:'5'.repeat(64),frames:33},downloadUrl:''};summary.downloadUrl='/api/workbench/source-snapshots?id='+summary.id;return summary;},
    async openSnapshot(actor,id){calls.open++;assert.equal(runtime.status().closeFulfilled,true);assert.equal(actor,owner);assert.equal(id,summary.id);let offset=0;return {summary,body:new ReadableStream<Uint8Array>({pull(controller){if(offset===bytes.length){controller.close();return;}const end=Math.min(bytes.length,offset+19);controller.enqueue(bytes.subarray(offset,end));offset=end;},cancel(){calls.cancel++;}})};},
  };
  const adapters=createLocalFreezeAdapters({runOperation:(kind,operation)=>runtime.run(kind,operation),isUnavailable:isLocalFreezeUnavailable});
  const controller=()=>{const raw=createLocalFreezeController(dependencies);return {GET:adapters.withLocalFreezeHttp(raw.GET),POST:adapters.withLocalFreezeHttp(raw.POST),raw};};
  const request=(body:unknown={action:'freeze',...source},options:{type?:string;raw?:string;signal?:AbortSignal;headers?:Record<string,string>;query?:string}={})=>new Request(origin+'/api/workbench/freeze'+(options.query||''),{method:'POST',headers:{cookie:'reader_wb_session=fixture-token',origin,'content-type':options.type||'application/json',...options.headers},body:options.raw??JSON.stringify(body),signal:options.signal});
  return {root,masterKey,source,store,runtime,bytes,calls,seen,dependencies,controller,request,summary:()=>summary};
}
async function safeFailure(response:Response,status:number){assert.equal(response.status,status);assert.equal(response.headers.get('cache-control'),'private, no-store');const text=await response.text();assert.ok(!text.includes(secret));assert.ok(!text.includes(tmpdir()));return JSON.parse(text);}

test('Owner status is a small safe DTO and PG/tracking-disabled states cannot advertise freeze',()=>fixture(async f=>{
  const response=await f.controller().GET(new Request(origin+'/api/workbench/freeze',{headers:{cookie:'reader_wb_session=fixture-token'}}));assert.deepEqual(await response.json(),{local:true,canFreeze:true,phase:'open',source:f.source});assert.equal(f.calls.actor,1);
  f.dependencies.status=async()=>({local:true,tracking:false,blocked:false,phase:'tracking-disabled'});assert.deepEqual(await (await f.controller().raw.GET(new Request(origin+'/api/workbench/freeze',{headers:{cookie:'reader_wb_session=fixture-token'}}))).json(),{local:true,canFreeze:false,phase:'tracking-disabled'});
  f.dependencies.status=async()=>({local:false,tracking:false,blocked:false,phase:'not-local'});assert.deepEqual(await (await f.controller().raw.GET(new Request(origin+'/api/workbench/freeze',{headers:{cookie:'reader_wb_session=fixture-token'}}))).json(),{local:false,canFreeze:false,phase:'not-local'});assert.equal(f.calls.snapshot,0);
}));

test('missing credentials and Agent wildcard scopes cannot reach status, body or freeze',()=>fixture(async f=>{
  const noCredential=new Request(origin+'/api/workbench/freeze',{method:'POST',body:secret});await safeFailure(await f.controller().raw.POST(noCredential),401);assert.equal(f.calls.actor,0);
  f.dependencies.actor=async()=>({...owner,type:'agent',scopes:['*']});f.dependencies.status=async()=>{assert.fail('status must remain private');};let bodyReads=0;const req=f.request();Object.defineProperty(req,'body',{get(){bodyReads++;throw new Error(secret);}});
  await safeFailure(await f.controller().raw.POST(req),403);await safeFailure(await f.controller().raw.GET(new Request(origin+'/api/workbench/freeze',{headers:{authorization:'Bearer fixture'}})),403);assert.equal(bodyReads,0);assert.equal(f.runtime.status().phase,'open');assert.equal(f.calls.stop,0);
}));

test('strict JSON and form reject duplicates, selectors, queries, types, origins and size before intent',()=>fixture(async f=>{
  const valid={action:'freeze',...f.source},cases=[
    f.request({...valid,path:secret}),f.request({...valid,masterKey:secret}),f.request({...valid,timeoutMs:600000}),f.request({...valid,sql:secret}),f.request({...valid,action:'preview'}),
    f.request(undefined,{raw:JSON.stringify(valid).replace('{','{"action":"freeze",')}),f.request(undefined,{raw:'{"action":"freeze","sourceId":[]}',type:'application/json'}),
    f.request(undefined,{raw:new URLSearchParams(valid).toString()+'&sourceId='+f.source.sourceId,type:'application/x-www-form-urlencoded'}),
    f.request(valid,{query:'?sourceId='+f.source.sourceId}),f.request(valid,{headers:{origin:'https://different.invalid'}}),f.request(valid,{headers:{origin:''}}),
    f.request(valid,{type:'text/plain'}),f.request(valid,{type:'application/json;charset=latin1'}),f.request(valid,{headers:{'content-encoding':'gzip'}}),
    f.request(valid,{raw:' '.repeat(2049)}),f.request(valid,{headers:{'content-length':'999999'}}),f.request(valid,{raw:'{"action":"freeze",}'}),
    f.request(undefined,{raw:'action=freeze&sourceId=%XX',type:'application/x-www-form-urlencoded'}),f.request(valid,{raw:'\v'+JSON.stringify(valid)}),
  ];
  for(const request of cases){const response=await f.controller().raw.POST(request);assert.ok([400,403,413].includes(response.status));await safeFailure(response,response.status);}
  assert.equal(f.runtime.status().phase,'open');assert.equal((await f.store.read()).state,'open');assert.equal(f.calls.stop+f.calls.snapshot+f.calls.close,0);
}));

test('stale boot/instance/source and missing server key cannot seal or close the source',()=>fixture(async f=>{
  for(const identity of [{...f.source,bootId:randomUUID()},{...f.source,instanceId:randomUUID()},{...f.source,sourceId:'0'.repeat(64)}])await safeFailure(await f.controller().raw.POST(f.request({action:'freeze',...identity})),409);
  f.dependencies.masterKey=()=>undefined;await safeFailure(await f.controller().raw.POST(f.request()),503);assert.equal(f.runtime.status().phase,'open');assert.equal(f.calls.snapshot,0);
}));

test('actual Host preserves strict same-origin through Next localhost normalization and rejects malformed hosts',()=>fixture(async f=>{
  // A stale identity stops before sealing, after the real origin parser has accepted.
  const stale={action:'freeze',...f.source,instanceId:randomUUID()},raw=JSON.stringify(stale),request=(host:string,sourceOrigin:string,extra:Record<string,string>={})=>new Request('http://localhost:4192/api/workbench/freeze',{method:'POST',headers:{cookie:'reader_wb_session=fixture',host,origin:sourceOrigin,'content-type':'application/json',...extra},body:raw});
  await safeFailure(await f.controller().raw.POST(request('127.0.0.1:4192','http://127.0.0.1:4192')),409);await safeFailure(await f.controller().raw.POST(request('localhost:4192','http://localhost:4192')),409);
  for(const host of ['','user@localhost:4192','localhost/','localhost\\bad','localhost?x','localhost#x','local host:4192','localhost:65536','localhost:invalid','localhost:','localhost:4192,127.0.0.1:4192','localhost\t:4192'])await safeFailure(await f.controller().raw.POST(request(host,origin)),403);
  await safeFailure(await f.controller().raw.POST(request('localhost:4192','http://127.0.0.1:4192',{'x-forwarded-host':'127.0.0.1:4192','forwarded':'host=127.0.0.1:4192'})),403);
  await safeFailure(await f.controller().raw.POST(request('localhost:4192','http://localhost:4192/')),403);assert.equal(f.runtime.status().durableIntent,false);assert.equal(f.calls.snapshot,0);
}));

test('native form freezes once, awaits actual close, binds five hashes and returns exact signed attachment',()=>fixture(async f=>{
  const closing=deferred(),entered=deferred();f.dependencies.closeDatabase=async()=>{f.calls.close++;entered.resolve();await closing.promise;};const request=f.request(undefined,{type:'application/x-www-form-urlencoded;charset=UTF-8',raw:new URLSearchParams({action:'freeze',...f.source}).toString()});
  let returned=false;const pending=f.controller().POST(request);void pending.then(()=>{returned=true;});await entered.promise;assert.equal(returned,false);assert.equal(f.runtime.status().hasReceipt,false);assert.equal(f.runtime.status().closeFulfilled,false);closing.resolve();const response=await pending;
  assert.equal(response.status,200);assert.equal(f.calls.close,1);assert.equal(f.calls.snapshot,1);assert.equal(f.calls.open,1);assert.equal(f.seen.actor,owner);assert.equal(f.seen.timeout,120000);assert.equal(f.runtime.status().phase,'closed');
  assert.equal(response.headers.get('content-type'),'application/octet-stream');assert.equal(response.headers.get('x-content-type-options'),'nosniff');assert.match(response.headers.get('content-disposition')!,/^attachment; filename="reader-final-handoff-[a-f0-9-]+\.rwbfp"$/);
  const bytes=Buffer.from(await response.arrayBuffer());assert.equal(bytes.length,Number(response.headers.get('content-length')));assert.equal(bytes.subarray(0,8).toString(),'RWBFP01\n');const cipher:Uint8Array[]=[];
  const result=await verifyFinalSourcePackage({masterKey:f.masterKey,expectedSourceId:f.source.sourceId,source:{async *[Symbol.asyncIterator](){yield bytes;}},sink:{async write(chunk){cipher.push(chunk);},async complete(){},async abort(){assert.fail('valid attachment must not abort');}}});
  assert.deepEqual(Buffer.concat(cipher),f.bytes);assert.equal(result.sourceArchiveVerified,false);assert.equal(verifyFinalFreezeReceipt(result.receipt,{masterKey:f.masterKey,sourceId:f.source.sourceId}),true);assert.equal(result.snapshot.cutoverFrozen,false);assert.equal(result.snapshot.mode,'rehearsal');assert.equal(result.receipt.snapshot.cipherSha256,sha(f.bytes));assert.deepEqual(result.receipt.counts,{operations:0,database:0,worker:0,media:0});
  const denied=await f.controller().GET(new Request(origin+'/api/workbench/freeze',{headers:{cookie:'reader_wb_session=fixture-token'}}));assert.equal(denied.status,503);assert.equal((await denied.json()).code,'workspace_frozen');
}));

test('already admitted concurrent Owner requests join one lifecycle rather than taking two snapshots',()=>fixture(async f=>{
  const go=deferred(),entered=deferred();let actors=0;f.dependencies.actor=async()=>{if(++actors===2)entered.resolve();await go.promise;return owner;};const first=f.controller().POST(f.request()),second=f.controller().POST(f.request());await entered.promise;go.resolve();
  const responses=await Promise.all([first,second]);assert.deepEqual(responses.map(response=>response.status),[200,200]);const bodies=await Promise.all(responses.map(response=>response.arrayBuffer()));assert.deepEqual(Buffer.from(bodies[0]),Buffer.from(bodies[1]));assert.equal(f.calls.stop,1);assert.equal(f.calls.snapshot,1);assert.equal(f.calls.close,1);assert.equal(f.calls.open,2);
}));

test('snapshot/close exceptions remain fixed and never issue a successful receipt',async()=>{
  for(const stage of ['snapshot','close'] as const)await fixture(async f=>{if(stage==='snapshot')f.dependencies.createSnapshot=async()=>{f.calls.snapshot++;throw new Error(secret);};else f.dependencies.closeDatabase=async()=>{f.calls.close++;throw new Error(secret);};await safeFailure(await f.controller().POST(f.request()),503);assert.equal(f.runtime.status().phase,'failed');assert.equal(f.runtime.status().hasReceipt,false);assert.equal(f.runtime.status().closeFulfilled,false);assert.equal(f.calls.open,0);if(stage==='snapshot')assert.equal(f.calls.close,0);assert.equal((await f.store.read()).state,'sealed');});
});

test('request cancellation during drain seals fail closed, preserves old work and never signs receipt',()=>fixture(async f=>{
  const oldGo=deferred(),oldEntered=deferred(),old=f.runtime.run('task',async()=>{oldEntered.resolve();await oldGo.promise;});await oldEntered.promise;const abort=new AbortController(),pending=f.controller().POST(f.request(undefined,{signal:abort.signal}));await until(()=>f.runtime.status().phase==='draining');abort.abort(secret);
  const response=await pending;assert.equal(response.status,503);await assert.rejects(response.text());assert.equal(f.runtime.status().hasReceipt,false);assert.equal(f.calls.snapshot,0);assert.equal(f.calls.close,0);assert.equal((await f.store.read()).state,'sealed');oldGo.resolve();await old;
}));

test('inner stream cancellation is awaited even before its generator reads ciphertext',()=>fixture(async f=>{
  const cleanup=deferred(),entered=deferred();f.dependencies.openSnapshot=async()=>{f.calls.open++;return {summary:f.summary(),body:new ReadableStream({async cancel(){f.calls.cancel++;entered.resolve();await cleanup.promise;}})};};
  const response=await f.controller().POST(f.request());assert.equal(response.status,200);let done=false;const pending=response.body!.cancel();void pending.then(()=>{done=true;});await entered.promise;assert.equal(done,false);assert.equal(f.calls.cancel,1);cleanup.resolve();await pending;assert.equal(done,true);assert.equal(f.runtime.status().phase,'closed');
}));

test('a mismatched artifact after close cannot commit a download and cancels its file body',()=>fixture(async f=>{
  const original=f.dependencies.openSnapshot;f.dependencies.openSnapshot=async(...args)=>{const artifact=await original(...args);artifact.summary={...artifact.summary,archive:{...artifact.summary.archive,cipherHash:'9'.repeat(64)}};return artifact;};await safeFailure(await f.controller().POST(f.request()),500);assert.equal(f.calls.cancel,1);assert.equal(f.runtime.status().phase,'closed');assert.equal(f.runtime.status().hasReceipt,true);
}));

test('freeze route is a two-method thin adapter and control source contains no HTTP-selected paths',async()=>{
  const route=await readFile(new URL('../src/app/api/workbench/freeze/route.ts',import.meta.url),'utf8');assert.match(route,/export const GET=withLocalFreezeHttp\(getLocalSourceHandoff\)/);assert.match(route,/export const POST=withLocalFreezeHttp\(freezeLocalSourceHandoff\)/);assert.doesNotMatch(route,/process\.env|new PGlite|readFile|runtime\.freeze/);
});
