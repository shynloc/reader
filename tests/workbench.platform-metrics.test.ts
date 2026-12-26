import {listenFetchFixture} from './helpers/fetch-fixture';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer,type Server} from 'node:http';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {previewPlatformMetrics,confirmPlatformMetrics,platformMetricsAction} from '../src/lib/workbench/platform-metrics';
import {createRecord,getRecord,updateRecord} from '../src/lib/workbench/records';
import {createAgent} from '../src/lib/workbench/auth';
import {decryptSecrets,encryptSecrets} from '../src/lib/workbench/secrets';
import {query} from '../src/lib/db';
import {handleWorkbenchMcp} from '../src/lib/workbench/mcp';
import {POST} from '../src/app/api/workbench/[...path]/route';
import type {Actor} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','platform-metrics-test-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');Object.assign(process.env,{NODE_ENV:'test'});
const owner:Actor={id:'platform-metric-owner',name:'Platform metric fixture',type:'owner',scopes:['*']},reader:Actor={id:'metric-reader',name:'Metric reader',type:'agent',scopes:['accounts:read','metrics:read']},writer:Actor={id:'metric-writer',name:'Metric writer',type:'agent',scopes:['accounts:read','metrics:read','metrics:write']};
const secret='fixture-platform-metric-secret-not-real',origin='http://127.0.0.1:4179';
let server:Server,sink:Server,base='',sinkUrl='',mode='normal',toolsCalled:string[]=[],sinkHits=0;
const count=async()=>Number((await query<{n:string}>("SELECT count(*)::text AS n FROM wb_records WHERE kind='metrics'")).rows[0].n);
const rejects=(code:string)=>(error:any)=>error?.code===code;
async function fixture(extra:Record<string,unknown>={}){
  const connector=await createRecord('connectors',{name:'Read-only fixture',platform:'x',transport:'mcp',baseUrl:base+'/mcp',timeoutMs:15000},owner,{secrets:{apiKey:secret}});
  const account=await createRecord('accounts',{name:'Fixture',platform:'x',handle:'fixture',externalId:'12345',timezone:'Asia/Shanghai',connectorId:connector.id,...extra},owner);return {account,connector};
}
test('website platform metrics use a fixed read tool and a confirmed, actor-bound snapshot across REST/MCP',async(t)=>{
  sink=createServer((_req,res)=>{sinkHits++;res.end('{}');});await listenFetchFixture(sink);sinkUrl='http://127.0.0.1:'+(sink.address() as any).port+'/sink';
  server=createServer(async(req,res)=>{
    if(mode==='redirect'){res.writeHead(302,{location:sinkUrl});res.end();return;}
    if(mode==='stall'){res.writeHead(200,{'content-type':'text/event-stream'});res.write(': fixture stalls before initialization\n\n');return;}
    if(req.method!=='POST'){res.writeHead(405);res.end();return;}
    const chunks=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const input=JSON.parse(Buffer.concat(chunks).toString());res.setHeader('content-type','application/json');
    const reply=(result:unknown)=>res.end(JSON.stringify({jsonrpc:'2.0',id:input.id,result}));
    if(input.method==='initialize'){reply({protocolVersion:input.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'readonly-x-fixture',version:'1'}});return;}
    if(input.method.startsWith('notifications/')){res.writeHead(202);res.end();return;}
    if(input.method==='tools/list'){reply({tools:[{name:mode==='suffix'?'publish_get_me':'get_me',inputSchema:{type:'object',properties:{},required:mode==='required'?['confirmed']:[]},...(mode==='destructive'?{annotations:{destructiveHint:true}}:mode==='write-labeled'?{annotations:{readOnlyHint:false}}:mode.startsWith('deployed-text')?{}:{annotations:{readOnlyHint:true,destructiveHint:false}})},{name:'create_post',inputSchema:{type:'object',properties:{text:{type:'string'}}}},{name:'get_access_token',inputSchema:{type:'object'}}]});return;}
    if(input.method==='tools/call'){
      toolsCalled.push(input.params.name);assert.deepEqual(input.params.arguments,{});assert.equal(req.headers.authorization,'Bearer '+secret);
      if(mode==='error'){reply({isError:true,content:[{type:'text',text:JSON.stringify({error:secret,otherAccount:'PRIVATE'})}]});return;}
      if(mode.startsWith('deployed-text')){const text='ID: @fixture (12345)\nName: Fixture private name\nBio: '+secret+'\nFollowers: 999  Following: 999  Posts: 999\nprivate biography\nFollowers: 120  Following: 0  Posts: 900\nlimits: minute=10/15';reply({content:[{type:'text',text}],...(mode==='deployed-text-structured'?{structuredContent:{result:text}}:{})});return;}
      const profile={data:{id:'12345',username:mode==='wrong-account'?'someone_else':'fixture',public_metrics:{followers_count:120,following_count:0,tweet_count:900},access_token:secret,email:'private@example.test',...(mode==='huge'?{padding:'x'.repeat(1_010_000)}:{})},includes:{accounts:[{username:'other-account-private'}]}};
      reply({content:[{type:'text',text:JSON.stringify(profile)}]});return;
    }
    reply({});
  });await listenFetchFixture(server);base='http://127.0.0.1:'+(server.address() as any).port;
  try{
    await t.test('read returns a projected preview and no metrics; confirm adds exactly one independent observation',async()=>{
      mode='normal';toolsCalled=[];const {account}=await fixture(),old=await createRecord('metrics',{accountId:account.id,asOf:'2026-10-09',scope:'legacy',values:{followers:80},source:'Historical fixture'},owner),before=await count();
      const preview=await previewPlatformMetrics(reader,{accountId:account.id});assert.equal(await count(),before);assert.deepEqual(preview.candidate.values,{followers:120,following:0,posts:900});assert.deepEqual(toolsCalled,['get_me']);assert.equal(JSON.stringify(preview).includes(secret),false);assert.equal(JSON.stringify(preview).includes('private@example.test'),false);assert.equal(JSON.stringify(preview).includes('other-account-private'),false);
      await assert.rejects(()=>confirmPlatformMetrics(reader,{previewToken:preview.previewToken,confirmed:true}),rejects('insufficient_scope'));
      await assert.rejects(()=>confirmPlatformMetrics(writer,{previewToken:preview.previewToken,confirmed:true}),rejects('platform_metric_preview_invalid'));
      const own=await previewPlatformMetrics(writer,{accountId:account.id}),saved=await confirmPlatformMetrics(writer,{previewToken:own.previewToken,confirmed:true}),again=await confirmPlatformMetrics(writer,{previewToken:own.previewToken,confirmed:true});
      assert.equal(again.item.id,saved.item.id);assert.equal(again.reused,true);assert.equal(await count(),before+1);assert.equal(saved.item.data.origin,'platform-read');assert.equal(saved.item.data.observedAt,own.candidate.observedAt);assert.equal(saved.item.data.asOf,own.candidate.asOf);assert.equal(saved.item.data.rawSource&&JSON.stringify(saved.item.data.rawSource).includes(secret),false);assert.deepEqual(await getRecord('metrics',old.id,owner),old);
    });
    await t.test('permissions, unsupported platforms and missing site configuration fail before any remote tool',async()=>{
      mode='normal';const {account}=await fixture(),before=toolsCalled.length;
      await assert.rejects(()=>previewPlatformMetrics({...reader,scopes:['metrics:read']},{accountId:account.id}),rejects('insufficient_scope'));
      await assert.rejects(()=>previewPlatformMetrics(reader,{accountId:account.id,tool:'create_post'}),rejects('platform_metric_input_invalid'));
      const unsupported=await fixture({platform:'wechat'});await assert.rejects(()=>previewPlatformMetrics(reader,{accountId:unsupported.account.id}),rejects('platform_metrics_unsupported'));
      const missing=await fixture({connectorId:''});await assert.rejects(()=>previewPlatformMetrics(reader,{accountId:missing.account.id}),rejects('platform_metric_connector_missing'));assert.equal(toolsCalled.length,before);
      const unidentified=await fixture({handle:'',externalId:''});await assert.rejects(()=>previewPlatformMetrics(reader,{accountId:unidentified.account.id}),rejects('platform_metric_identity_missing'));
      const noZone=await fixture({timezone:''});await assert.rejects(()=>previewPlatformMetrics(reader,{accountId:noZone.account.id}),rejects('platform_metric_timezone_missing'));assert.equal(toolsCalled.length,before);
      for(const platform of ['wechat','wordpress','']){const cross=await fixture();await updateRecord('connectors',cross.connector.id,{platform},cross.connector.revision,owner);await assert.rejects(()=>previewPlatformMetrics(reader,{accountId:cross.account.id}),rejects('platform_metric_connector_platform_mismatch'));assert.equal(toolsCalled.length,before);}
    });
    await t.test('identity mismatch, write-labelled tools and ambiguous/suffixed names never produce a candidate',async()=>{
      const {account}=await fixture();for(const scenario of ['wrong-account','destructive','write-labeled','required','suffix']){mode=scenario;const before=toolsCalled.length;await assert.rejects(()=>previewPlatformMetrics(reader,{accountId:account.id}),rejects(scenario==='wrong-account'?'platform_metric_identity_or_data_invalid':scenario==='suffix'?'platform_metric_tool_missing':'platform_metric_tool_invalid'));assert.equal(toolsCalled.length,before+(scenario==='wrong-account'?1:0));}mode='normal';assert.ok(toolsCalled.every(name=>name==='get_me'));
    });
    await t.test('actual deployed formatter and Python SDK scalar wrapper work with absent read annotations',async()=>{
      const {account}=await fixture();for(const scenario of ['deployed-text','deployed-text-structured']){mode=scenario;const preview=await previewPlatformMetrics(writer,{accountId:account.id});assert.deepEqual(preview.candidate.values,{followers:120,following:0,posts:900});assert.equal(JSON.stringify(preview).includes(secret),false);const saved=await confirmPlatformMetrics(writer,{previewToken:preview.previewToken,confirmed:true});assert.deepEqual(saved.item.data.values,{followers:120,following:0,posts:900});assert.equal(JSON.stringify(saved).includes(secret),false);}mode='normal';
    });
    await t.test('confirmation requires consent, untampered actor-bound evidence and current account/connector revisions',async()=>{
      mode='normal';let {account,connector}=await fixture();let preview=await previewPlatformMetrics(writer,{accountId:account.id}),before=await count();
      await assert.rejects(()=>confirmPlatformMetrics(writer,{previewToken:preview.previewToken,confirmed:false}),rejects('platform_metric_confirmation_required'));
      await assert.rejects(()=>confirmPlatformMetrics(writer,{previewToken:preview.previewToken.slice(0,-1)+'!',confirmed:true}),rejects('platform_metric_preview_invalid'));
      await updateRecord('accounts',account.id,{handle:'changed'},account.revision,owner);await assert.rejects(()=>confirmPlatformMetrics(writer,{previewToken:preview.previewToken,confirmed:true}),rejects('revision_conflict'));
      ({account,connector}=await fixture());preview=await previewPlatformMetrics(writer,{accountId:account.id});await updateRecord('connectors',connector.id,{name:'Changed config'},connector.revision,owner);await assert.rejects(()=>confirmPlatformMetrics(writer,{previewToken:preview.previewToken,confirmed:true}),rejects('revision_conflict'));
      ({account}=await fixture());preview=await previewPlatformMetrics(writer,{accountId:account.id});const decoded=decryptSecrets(preview.previewToken),observation=JSON.parse(decoded.observation);observation.expiresAt='2000-01-01T00:00:00.000Z';const expired=encryptSecrets({...decoded,observation:JSON.stringify(observation)});await assert.rejects(()=>confirmPlatformMetrics(writer,{previewToken:expired,confirmed:true}),rejects('platform_metric_preview_expired'));assert.equal(await count(),before);
    });
    await t.test('remote errors and large responses are bounded and never return raw credentials or redirect them',async()=>{
      const {account}=await fixture();for(const scenario of ['error','huge','redirect']){mode=scenario;let captured:any;try{await previewPlatformMetrics(reader,{accountId:account.id});}catch(error){captured=error;}assert.ok(captured);assert.equal(String(captured.message).includes(secret),false);assert.equal(String(captured.message).includes('PRIVATE'),false);}assert.equal(sinkHits,0);mode='normal';
    });
    await t.test('one total deadline bounds stalled MCP initialization and concurrent confirmations create one snapshot',async()=>{
      let {account,connector}=await fixture();await updateRecord('connectors',connector.id,{timeoutMs:250},connector.revision,owner);mode='stall';const started=Date.now();await assert.rejects(()=>previewPlatformMetrics(reader,{accountId:account.id}),rejects('platform_metric_timeout'));assert.ok(Date.now()-started<5000);
      mode='normal';({account}=await fixture());const preview=await previewPlatformMetrics(writer,{accountId:account.id}),before=await count(),results=await Promise.all([confirmPlatformMetrics(writer,{previewToken:preview.previewToken,confirmed:true}),confirmPlatformMetrics(writer,{previewToken:preview.previewToken,confirmed:true})]);assert.equal(results[0].item.id,results[1].item.id);assert.equal(await count(),before+1);
    });
    await t.test('REST and official MCP tools share one confirmation receipt and read-only scoped discovery',async()=>{
      mode='normal';const {account}=await fixture(),agent=await createAgent(owner,{name:'Platform metric MCP fixture',scopes:['mcp:use','accounts:read','metrics:read','metrics:write']}),token=agent.token;
      const client=new Client({name:'Platform metric integration',version:'1'}),transport=new StreamableHTTPClientTransport(new URL(origin+'/api/mcp'),{requestInit:{headers:{authorization:'Bearer '+token}},fetch:(input,init)=>handleWorkbenchMcp(new Request(input,init))});await client.connect(transport);
      try{const names=(await client.listTools()).tools.map(tool=>tool.name);assert.ok(names.includes('read_platform_metrics'));assert.ok(names.includes('confirm_platform_metrics'));assert.equal(names.some(name=>name==='get_connector'||name==='create_connector'),false);
        const before=await count(),result=await client.callTool({name:'read_platform_metrics',arguments:{accountId:account.id}});assert.equal(result.isError,undefined);const preview=result.structuredContent as any;assert.equal(await count(),before);
        const request=new Request(origin+'/api/workbench/platform-metrics',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({action:'confirm',previewToken:preview.previewToken,confirmed:true})}),response=await POST(request,{params:Promise.resolve({path:['platform-metrics']})});assert.equal(response.status,200);const saved=await response.json();
        const repeated=await client.callTool({name:'confirm_platform_metrics',arguments:{previewToken:preview.previewToken,confirmed:true}});assert.equal(repeated.isError,undefined);assert.equal((repeated.structuredContent as any).item.id,saved.item.id);assert.equal(await count(),before+1);assert.equal(JSON.stringify(repeated).includes(secret),false);
        const anonymous=await POST(new Request(origin+'/api/workbench/platform-metrics',{method:'POST',body:JSON.stringify({action:'preview',accountId:account.id})}),{params:Promise.resolve({path:['platform-metrics']})});assert.equal(anonymous.status,401);
      }finally{await client.close();}
      const readOnly=await createAgent(owner,{name:'Read-only platform observer',scopes:['mcp:use','accounts:read','metrics:read']}),client2=new Client({name:'Read-only integration',version:'1'});await client2.connect(new StreamableHTTPClientTransport(new URL(origin+'/api/mcp'),{requestInit:{headers:{authorization:'Bearer '+readOnly.token}},fetch:(input,init)=>handleWorkbenchMcp(new Request(input,init))}));try{const names=(await client2.listTools()).tools.map(tool=>tool.name);assert.ok(names.includes('read_platform_metrics'));assert.ok(!names.includes('confirm_platform_metrics'));}finally{await client2.close();}
    });
    await t.test('business dispatcher rejects arbitrary actions and platform tool forwarding',async()=>{await assert.rejects(()=>platformMetricsAction(reader,{action:'create_post',accountId:'any'}),rejects('platform_metric_input_invalid'));assert.ok(toolsCalled.every(name=>name==='get_me'));});
  }finally{server.closeAllConnections();sink.closeAllConnections();await Promise.all([new Promise<void>(resolve=>server.close(()=>resolve())),new Promise<void>(resolve=>sink.close(()=>resolve()))]);}
});
