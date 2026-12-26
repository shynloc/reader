import {test} from 'node:test';
import assert from 'node:assert/strict';
import {AsyncLocalStorage} from 'node:async_hooks';
import {readFile} from 'node:fs/promises';
import {createLocalFreezeAdapters,type LocalFreezeOperationRunner} from '../src/lib/workbench/freeze-http';
import type {FreezeLeaseKind} from '../src/lib/workbench/freeze-runtime';

const secret='HTTP_FREEZE_FIXTURE_PRIVATE_PATH_KEY_MUST_NOT_APPEAR';
function deferred<T=void>(){let resolve!:(value:T|PromiseLike<T>)=>void,reject!:(reason:unknown)=>void;const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};}
async function until(predicate:()=>boolean){const deadline=Date.now()+4000;while(!predicate()){assert.ok(Date.now()<deadline,'fixture wait timed out');await new Promise<void>(yes=>setTimeout(yes,1));}}
function fixture(){
  const denied=Object.assign(new Error(secret),{freezeUnavailable:true}),context=new AsyncLocalStorage<{active:boolean;kind:FreezeLeaseKind}>(),counts=new Map<FreezeLeaseKind,number>(),kinds:FreezeLeaseKind[]=[];let blocked=false;
  const runOperation:LocalFreezeOperationRunner=async(kind,operation)=>{
    if(blocked&&!context.getStore()?.active)throw denied;const lease={active:true,kind};counts.set(kind,(counts.get(kind)||0)+1);kinds.push(kind);
    try{return await context.run(lease,operation);}finally{lease.active=false;counts.set(kind,counts.get(kind)!-1);}
  };
  return {...createLocalFreezeAdapters({runOperation,isUnavailable:error=>error===denied}),runOperation,denied,context,kinds,count:(kind:FreezeLeaseKind)=>counts.get(kind)||0,block(){blocked=true;}};
}
const req=(signal?:AbortSignal)=>new Request('http://127.0.0.1/fixture',{...(signal?{signal}:{})});

test('blocked HTTP never enters auth/body/context/external effects and returns a fixed private-safe 503',async()=>{
  const f=fixture();f.block();let auth=0,bodies=0,params=0;const request=req();Object.defineProperty(request,'json',{value:async()=>{bodies++;return {secret};}});const context={get params(){params++;return Promise.resolve({id:secret});}};
  const handler=f.withLocalFreezeHttp(async(request:Request,context:{params:Promise<{id:string}>})=>{auth++;await request.json();await context.params;return Response.json({secret});});const response=await handler(request,context);
  assert.equal(response.status,503);assert.equal(response.headers.get('cache-control'),'no-store');assert.equal(auth,0);assert.equal(bodies,0);assert.equal(params,0);assert.equal(f.count('http'),0);assert.doesNotMatch(await response.text(),new RegExp(secret));
});

test('blocked MCP route returns fixed JSON-RPC 503 without reading or echoing request IDs/body',async()=>{
  const f=fixture();f.block();let invoked=false;const response=await f.withLocalFreezeHttp(async(_request:Request)=>{invoked=true;return Response.json({result:secret});},{mcp:true})(new Request('http://127.0.0.1/api/mcp',{method:'POST',body:JSON.stringify({id:secret})}));
  assert.equal(invoked,false);assert.equal(response.status,503);const body=await response.json();assert.equal(body.jsonrpc,'2.0');assert.equal(body.id,null);assert.equal(body.error.data.code,'workspace_frozen');assert.doesNotMatch(JSON.stringify(body),new RegExp(secret));
});

test('ordinary admission failures and already-admitted business failures keep their existing error semantics',async()=>{
  const original=new Error(secret),adapters=createLocalFreezeAdapters({runOperation:async()=>{throw original;},isUnavailable:()=>false});await assert.rejects(adapters.withLocalFreezeHttp((_request:Request)=>Response.json({ok:true}))(req()),error=>error===original);
  const f=fixture();await assert.rejects(f.withLocalFreezeHttp(async(_request:Request)=>{throw f.denied;})(req()),error=>error===f.denied);assert.equal(f.count('http'),0);
  await assert.rejects(f.withLocalFreezeHttp(async(_request:Request)=>{throw original;})(req()),error=>error===original);assert.equal(f.count('http'),0);
});

test('handler status/headers/context and buffered body survive pass-through, with no-body responses also releasing',async()=>{
  const f=fixture(),context={params:Promise.resolve({id:'actual-id'})};let received:unknown;
  const response=await f.withLocalFreezeHttp(async(request:Request,context:{params:Promise<{id:string}>})=>{received=context;assert.equal(request.method,'GET');assert.equal((await context.params).id,'actual-id');return new Response('abc',{status:206,statusText:'Partial Content',headers:{'content-length':'3','content-type':'text/plain','x-fixture':'preserved'}});})(req(),context);
  assert.equal(received,context);assert.equal(response.status,206);assert.equal(response.statusText,'Partial Content');assert.equal(response.headers.get('content-length'),'3');assert.equal(response.headers.get('x-fixture'),'preserved');assert.equal(await response.text(),'abc');await until(()=>f.count('http')===0);
  const empty=await f.withLocalFreezeHttp((_request:Request)=>new Response(null,{status:204}))(req());assert.equal(empty.body,null);assert.equal(empty.status,204);await until(()=>f.count('http')===0);
});

test('Response becomes available before consumption while its HTTP lease remains active until EOF',async()=>{
  const f=fixture();let controller!:ReadableStreamDefaultController<Uint8Array>;const response=await f.withLocalFreezeHttp((_request:Request)=>new Response(new ReadableStream({start(value){controller=value;}})))(req());assert.equal(f.count('http'),1);
  const reader=response.body!.getReader(),part=reader.read();controller.enqueue(new TextEncoder().encode('first'));assert.equal(new TextDecoder().decode((await part).value),'first');assert.equal(f.count('http'),1);controller.close();assert.equal((await reader.read()).done,true);await until(()=>f.count('http')===0);reader.releaseLock();
});

test('a zero-argument GET preserves its callable signature for existing direct server callers',async()=>{
  const f=fixture(),handler=f.withLocalFreezeHttp(()=>new Response(null,{status:204}));assert.equal((await handler()).status,204);await until(()=>f.count('http')===0);
});

test('archive-sized responses retain backpressure instead of buffering the entire original stream',async()=>{
  const f=fixture();let produced=0,cancelled=0;const response=await f.withLocalFreezeHttp((_request:Request)=>new Response(new ReadableStream<Uint8Array>({pull(controller){produced++;controller.enqueue(new Uint8Array(64*1024));if(produced===1000)controller.close();},cancel(){cancelled++;}})))(req());
  assert.ok(produced<5);assert.equal(f.count('http'),1);await response.body!.cancel();await until(()=>f.count('http')===0);assert.equal(cancelled,1);assert.ok(produced<5);
});

test('consumer cancellation retains the lease until underlying async cleanup finishes, including a pending read',async()=>{
  const f=fixture(),cleanup=deferred(),entered=deferred();let cancelled=0;const response=await f.withLocalFreezeHttp((_request:Request)=>new Response(new ReadableStream<Uint8Array>({async cancel(){cancelled++;entered.resolve();await cleanup.promise;}})))(req());
  const reader=response.body!.getReader(),pending=reader.read(),cancelling=reader.cancel();await entered.promise;assert.equal((await pending).done,true);assert.equal(f.count('http'),1);assert.equal(cancelled,1);cleanup.resolve();await cancelling;await until(()=>f.count('http')===0);reader.releaseLock();
});

test('underlying cancellation rejection is surfaced only after cleanup settles and still releases exactly once',async()=>{
  const f=fixture(),cleanup=deferred(),entered=deferred(),failure=new Error(secret);const response=await f.withLocalFreezeHttp((_request:Request)=>new Response(new ReadableStream({async cancel(){entered.resolve();await cleanup.promise;throw failure;}})))(req());
  const cancelling=response.body!.cancel();await entered.promise;assert.equal(f.count('http'),1);cleanup.resolve();await assert.rejects(cancelling,error=>error===failure);await until(()=>f.count('http')===0);assert.equal(f.kinds.filter(kind=>kind==='http').length,1);
});

test('a body error propagates without being rewritten as an admission 503 and leaves no live HTTP lease',async()=>{
  const f=fixture(),failure=new Error(secret);const response=await f.withLocalFreezeHttp((_request:Request)=>new Response(new ReadableStream({pull(){throw failure;}})))(req());assert.equal(response.status,200);await assert.rejects(response.text(),error=>error===failure);await until(()=>f.count('http')===0);
});

test('request abort while handler is waiting never releases its business promise or final DB cleanup early',async()=>{
  const f=fixture(),controller=new AbortController(),handlerEntered=deferred(),cleanup=deferred();let finalWrite=false;
  const pending=f.withLocalFreezeHttp(async(_request:Request)=>{handlerEntered.resolve();await cleanup.promise;await f.runOperation('database',()=>{finalWrite=true;});return new Response('done');})(req(controller.signal));await handlerEntered.promise;controller.abort();f.block();await Promise.resolve();assert.equal(f.count('http'),1);assert.equal(finalWrite,false);const denied=await f.withLocalFreezeHttp((_request:Request)=>Response.json({unexpected:true}))(req());assert.equal(denied.status,503);assert.equal(f.count('http'),1);
  cleanup.resolve();const response=await pending;assert.equal(finalWrite,true);await assert.rejects(response.text(),error=>(error as Error).name==='AbortError');await until(()=>f.count('http')===0);
});

test('request abort after Response starts waits for async underlying cancellation cleanup',async()=>{
  const f=fixture(),controller=new AbortController(),cleanup=deferred(),entered=deferred();const response=await f.withLocalFreezeHttp((_request:Request)=>new Response(new ReadableStream({async cancel(){entered.resolve();await cleanup.promise;}})))(req(controller.signal));const reader=response.body!.getReader(),reading=reader.read();controller.abort(secret);await entered.promise;assert.equal(f.count('http'),1);cleanup.resolve();await assert.rejects(reading,error=>(error as Error).name==='AbortError');await until(()=>f.count('http')===0);reader.releaseLock();
});

test('already-aborted requests still retain a started handler until it and body cleanup settle',async()=>{
  const f=fixture(),controller=new AbortController(),gate=deferred(),entered=deferred();controller.abort();const pending=f.withLocalFreezeHttp(async(_request:Request)=>{entered.resolve();await gate.promise;return Response.json({ok:true});})(req(controller.signal));await entered.promise;assert.equal(f.count('http'),1);gate.resolve();const response=await pending;await assert.rejects(response.text(),error=>(error as Error).name==='AbortError');await until(()=>f.count('http')===0);
});

test('proxy pull and cancel callbacks retain the admitted ALS context for nested database work during drain',async()=>{
  const f=fixture(),go=deferred();let writes=0,cleanups=0;const response=await f.withLocalFreezeHttp((_request:Request)=>new Response(new ReadableStream<Uint8Array>({async pull(controller){await go.promise;assert.equal(f.context.getStore()?.active,true);await f.runOperation('database',()=>{writes++;});controller.enqueue(new Uint8Array([65]));},async cancel(){assert.equal(f.context.getStore()?.active,true);await f.runOperation('database',()=>{cleanups++;});}})))(req());
  f.block();go.resolve();const reader=response.body!.getReader();assert.equal((await reader.read()).value![0],65);await reader.cancel();await until(()=>f.count('http')===0);assert.ok(writes>=1);assert.equal(cleanups,1);assert.equal(f.count('database'),0);reader.releaseLock();
});

test('loader wraps its complete async operation and only freeze-unavailable errors select maintenance fallback',async()=>{
  const f=fixture(),gate=deferred(),entered=deferred();let fallback=0;const loader=f.withLocalFreezeLoader(async(id:string)=>{entered.resolve();await gate.promise;await f.runOperation('database',()=>{});return 'loaded:'+id;},id=>{fallback++;return 'maintenance:'+id;});const pending=loader('actual');await entered.promise;assert.equal(f.count('loader'),1);f.block();assert.equal(await loader('blocked'),'maintenance:blocked');assert.equal(fallback,1);gate.resolve();assert.equal(await pending,'loaded:actual');assert.equal(f.count('loader'),0);
  const ordinary=new Error(secret),errorLoader=f.withLocalFreezeLoader(async()=>{throw ordinary;},()=>{fallback++;return 'maintenance';});assert.equal(await errorLoader(),'maintenance');assert.equal(fallback,2);
  const open=fixture();let ordinaryFallback=0;await assert.rejects(open.withLocalFreezeLoader(async()=>{throw ordinary;},()=>{ordinaryFallback++;return 'wrong';})(),error=>error===ordinary);assert.equal(ordinaryFallback,0);
});

test('all 19 API routes, RSS and three complete SSR page loaders use the thin adapters',async()=>{
  const routes=['admin/digests','admin/notify-test','admin/runs','admin/topics','analytics','digests','export','health','mcp','reader-legacy-anchor','status','topics','workbench/[...path]','workbench/assets/[id]','workbench/assets','workbench/editor-export','workbench/editor-import','workbench/source-snapshots','workbench/freeze'];let methods=0;
  for(const path of routes){const source=await readFile(new URL('../src/app/api/'+path+'/route.ts',import.meta.url),'utf8');assert.match(source,/import\s*\{withLocalFreezeHttp\}\s*from/);assert.doesNotMatch(source,/export\s+(?:async\s+)?function\s+(?:GET|POST|PUT|PATCH|DELETE)\b/);const exports=[...source.matchAll(/export const (?:GET|POST|PUT|PATCH|DELETE)=([^;]+);/g)];assert.ok(exports.length>0);for(const exported of exports){assert.match(exported[1],/^withLocalFreezeHttp\(/);if(path==='mcp')assert.match(exported[1],/mcp:true/);}methods+=exports.length;}
  assert.equal(routes.length,19);assert.equal(methods,35);const rss=await readFile(new URL('../src/app/rss.xml/route.ts',import.meta.url),'utf8');assert.match(rss,/export const GET=withLocalFreezeHttp\(handleGET\)/);
  for(const page of ['daily','history','status']){const source=await readFile(new URL('../src/app/'+page+'/page.tsx',import.meta.url),'utf8');assert.match(source,/export default withLocalFreezeLoader\(/);assert.match(source,/数据源维护中/);assert.doesNotMatch(source,/export default async function/);}
});
