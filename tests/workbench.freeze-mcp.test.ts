import {test} from 'node:test';
import assert from 'node:assert/strict';
import {AsyncResource} from 'node:async_hooks';
import {randomUUID,createHash} from 'node:crypto';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {z} from 'zod';
import {createWorkbenchMcpServer,trackWorkbenchMcpTool,type WorkbenchMcpToolRunner} from '../src/lib/workbench/mcp';
import {createFreezeRuntime,FreezeRuntimeError,type FreezeRuntime} from '../src/lib/workbench/freeze-runtime';
import type {FreezeStore,FreezeIntent,FreezeFinalReceipt,FreezeSourceIdentity} from '../src/lib/workbench/freeze-store';
import {WorkbenchError} from '../src/lib/workbench/errors';
import type {Actor} from '../src/lib/workbench/types';

const secret='DO_NOT_ECHO_MCP_FREEZE_FIXTURE';
function deferred<T=void>(){let resolve!:(value:T|PromiseLike<T>)=>void;const promise=new Promise<T>(yes=>{resolve=yes;});return {promise,resolve};}
async function until(predicate:()=>boolean){const deadline=Date.now()+5000;while(!predicate()){assert.ok(Date.now()<deadline,'fixture condition timeout');await new Promise<void>(done=>setTimeout(done,1));}}
const output=(value:unknown)=>({content:[{type:'text' as const,text:JSON.stringify(value)}],structuredContent:value as Record<string,unknown>});
const fields=(value:unknown)=>(value as {structuredContent?:Record<string,unknown>}).structuredContent;
async function runtimeFixture(){
  const identity:FreezeSourceIdentity={sourceId:createHash('sha256').update('MCP freeze fixture').digest('hex'),bootId:randomUUID(),instanceId:randomUUID()};let intent:FreezeIntent|undefined;
  const store:FreezeStore={async read(){return {state:'open'};},async beginIntent(input){intent={...identity,format:'reader-freeze-intent/1',...input,mac:'0'.repeat(64)};return intent;},async persistStage(){},async finish(input){await input.close();const receipt:FreezeFinalReceipt={...identity,format:'reader-final-freeze-receipt/1',jobId:input.jobId,startedAt:intent!.startedAt,drainedAt:input.drained.drainedAt,closedAt:new Date().toISOString(),snapshot:input.snapshot,counts:input.drained.counts,mac:'0'.repeat(64)};return receipt;}};
  const runtime=createFreezeRuntime({source:identity,store,host:{}});await runtime.adopt(runtime.createAdoptionPermit({trackingEnabled:true,instrumentationBeforeWorker:true,legacyDatabasePresent:false,legacyWorkerPresent:false}));return runtime;
}
const runner=(runtime:FreezeRuntime):WorkbenchMcpToolRunner=>(kind,operation)=>runtime.run(kind,operation);
function freeze(runtime:FreezeRuntime,snapshotCalled=()=>{}){return runtime.freeze({async stopWorker(){},async snapshot(){snapshotCalled();return {artifactId:randomUUID(),cipherSha256:'1'.repeat(64),plaintextSha256:'2'.repeat(64),databaseSha256:'3'.repeat(64),schemaSha256:'4'.repeat(64)};},async closeDatabase(){},timeoutMs:5000});}
async function connect(server:McpServer){const client=new Client({name:'freeze-mcp-fixture',version:'1'}),[clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();await server.connect(serverTransport);await client.connect(clientTransport);return {client,clientTransport,serverTransport};}

test('tool wrapper preserves arguments/results and the existing safe business-error contract',async()=>{
  let entered=0;const run:WorkbenchMcpToolRunner=async(kind,operation)=>{assert.equal(kind,'mcp-tool');entered++;return operation();};
  const args={id:'fixture'},extra={signal:new AbortController().signal};const callback=trackWorkbenchMcpTool(async(value:typeof args,context:typeof extra)=>{assert.equal(value,args);assert.equal(context,extra);return output({id:value.id});},run);
  assert.deepEqual(await callback(args,extra),output({id:'fixture'}));assert.equal(entered,1);
  const conflict=trackWorkbenchMcpTool(async()=>{throw new WorkbenchError(409,'Revision conflict fixture','revision_conflict');},run);const result=await conflict();assert.equal(result.isError,true);assert.deepEqual(result.structuredContent,{error:'Revision conflict fixture',code:'revision_conflict',status:409,details:undefined});
  const native=trackWorkbenchMcpTool(async()=>{throw new Error(secret);},run);const failed=await native();assert.equal(failed.isError,true);assert.equal(failed.structuredContent?.code,'internal_error');assert.doesNotMatch(JSON.stringify(failed),new RegExp(secret));
});

test('real SDK transport close does not release a detached business callback or its awaited cleanup',async()=>{
  const runtime=await runtimeFixture(),work=deferred(),cleanup=deferred(),entered=deferred(),done=deferred();let writes=0,cleaned=false,aborted=false,snapshots=0;
  const server=new McpServer({name:'deferred-fixture',version:'1'});server.registerTool('deferred',{inputSchema:{value:z.string().optional()},annotations:{readOnlyHint:false}},trackWorkbenchMcpTool(async(_args:{value?:string},extra:{signal:AbortSignal})=>{
    entered.resolve();try{await work.promise;aborted=extra.signal.aborted;await runtime.run('database',async()=>{writes++;});return output({writes});}finally{await cleanup.promise;cleaned=true;done.resolve();}
  },runner(runtime)));
  const {client}=await connect(server);let request!:ReturnType<Client['callTool']>;
  try{
    await runtime.run('http',async()=>{request=client.callTool({name:'deferred',arguments:{value:'fixture'}});void request.catch(()=>{});await entered.promise;});assert.equal(runtime.status().counts.operations,1);
    await server.close();await assert.rejects(request);assert.equal(writes,0);assert.equal(cleaned,false);assert.equal(runtime.status().counts.operations,1);
    const closing=freeze(runtime,()=>{snapshots++;});await until(()=>runtime.status().phase==='draining');assert.equal(snapshots,0);work.resolve();await until(()=>writes===1);assert.equal(aborted,true);assert.equal(cleaned,false);assert.equal(runtime.status().counts.operations,1);assert.equal(snapshots,0);
    cleanup.resolve();await done.promise;await closing;assert.equal(cleaned,true);assert.equal(runtime.status().counts.operations,0);assert.equal(snapshots,1);assert.equal(runtime.status().phase,'closed');
  }finally{work.resolve();cleanup.resolve();await client.close();await server.close();}
});

test('a real SDK request queued under an ended HTTP parent must re-admit before invoking business code',async()=>{
  const runtime=await runtimeFixture(),queued=deferred();let writes=0,dispatch:(()=>void)|undefined;
  const server=new McpServer({name:'queued-fixture',version:'1'});server.registerTool('queued',{inputSchema:{id:z.string()}},trackWorkbenchMcpTool(async()=>{writes++;return output({writes});},runner(runtime)));
  const {client,serverTransport}=await connect(server),normal=serverTransport.onmessage!;serverTransport.onmessage=(message,extra)=>{
    if('method'in message&&message.method==='tools/call'){dispatch=AsyncResource.bind(()=>normal(message,extra));queued.resolve();}else normal(message,extra);
  };
  let request!:ReturnType<Client['callTool']>;
  try{
    await runtime.run('http',async()=>{request=client.callTool({name:'queued',arguments:{id:'fixture'}});void request.catch(()=>{});await queued.promise;});assert.equal(runtime.status().counts.operations,0);await freeze(runtime);assert.ok(dispatch);dispatch();const result=await request;
    assert.equal(writes,0);assert.equal(result.isError,true);assert.deepEqual(result.structuredContent,{error:'工作台正在维护，暂不接受新操作。',code:'workspace_frozen',status:503});assert.equal(runtime.status().phase,'closed');
  }finally{await client.close();await server.close();}
});

function argumentFor(schema:Record<string,unknown>):unknown {
  if(Object.hasOwn(schema,'const'))return schema.const;if(Array.isArray(schema.enum))return schema.enum[0];
  for(const union of ['anyOf','oneOf'] as const)if(Array.isArray(schema[union]))return argumentFor((schema[union] as Record<string,unknown>[]).find(item=>item.type!=='null')!);
  const type=Array.isArray(schema.type)?schema.type.find(value=>value!=='null'):schema.type;
  if(type==='object'||schema.properties){const values:Record<string,unknown>={};for(const key of (schema.required||[]) as string[])values[key]=argumentFor((schema.properties as Record<string,Record<string,unknown>>)[key]);return values;}
  if(type==='array')return Array.from({length:Math.max(1,Number(schema.minItems)||0)},()=>argumentFor(schema.items as Record<string,unknown>));
  if(type==='integer'||type==='number')return Math.max(1,Number(schema.minimum)||0);if(type==='boolean')return true;if(type==='null')return null;
  if(schema.format==='uri'||schema.format==='url')return 'https://example.invalid/fixture';return 'a'.repeat(Math.max(1,Number(schema.minLength)||0));
}

test('all production Owner tools retain their contracts and pass the same gate before any service callback',async()=>{
  const owner:Actor={id:'fixture-owner',name:'Fixture Owner',type:'owner',scopes:['*']};let gates=0;
  const run:WorkbenchMcpToolRunner=async(kind)=>{assert.equal(kind,'mcp-tool');gates++;throw new FreezeRuntimeError('workspace_frozen');};const server=createWorkbenchMcpServer(owner,{runOperation:run}),{client}=await connect(server);
  try{
    const tools=(await client.listTools()).tools;assert.equal(tools.length,41);assert.equal(gates,0);assert.equal(tools.find(tool=>tool.name==='list_articles')!.annotations?.readOnlyHint,true);
    for(const tool of tools){const args=argumentFor(tool.inputSchema as Record<string,unknown>) as Record<string,unknown>,result=await client.callTool({name:tool.name,arguments:args});assert.equal(result.isError,true,tool.name);assert.equal(fields(result)?.code,'workspace_frozen',tool.name);assert.equal(fields(result)?.status,503,tool.name);}
    assert.equal(gates,41);const globals=globalThis as unknown as {readerEmbedded?:unknown;readerPool?:unknown};assert.equal(globals.readerEmbedded,undefined);assert.equal(globals.readerPool,undefined);
  }finally{await client.close();await server.close();}
});

test('SDK argument validation and scoped tool discovery still run without granting additional business scopes',async()=>{
  let gates=0;const run:WorkbenchMcpToolRunner=async()=>{gates++;throw new FreezeRuntimeError('workspace_frozen');},agent:Actor={id:'fixture-agent',name:'Fixture Agent',type:'agent',scopes:['mcp:use','articles:read','articles:write']};const server=createWorkbenchMcpServer(agent,{runOperation:run}),{client}=await connect(server);
  try{
    assert.deepEqual((await client.listTools()).tools.map(tool=>tool.name).sort(),['create_article','get_article','list_articles','search_articles','update_article']);
    const invalid=await client.callTool({name:'update_article',arguments:{id:'fixture',revision:0,data:{}}});assert.equal(invalid.isError,true);assert.equal(gates,0);
    const missing=await client.callTool({name:'prepare_publication',arguments:{}});assert.equal(missing.isError,true);assert.equal(gates,0);
    const read=await client.callTool({name:'list_articles',arguments:{}});assert.equal(read.isError,true);assert.equal(fields(read)?.status,503);assert.equal(gates,1);
    assert.throws(()=>createWorkbenchMcpServer({...agent,scopes:['articles:read']},{runOperation:run}),(error:unknown)=>(error as {code?:string}).code==='insufficient_scope');
  }finally{await client.close();await server.close();}
});
