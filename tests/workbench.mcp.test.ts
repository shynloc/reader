import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {handleWorkbenchMcp} from '../src/lib/workbench/mcp';
import {createAgent,requireActor,setupOwner,revokeAgent} from '../src/lib/workbench/auth';
import {createRecord,getRecord,listRecords} from '../src/lib/workbench/records';
import type {Actor,WBRecord} from '../src/lib/workbench/types';

const origin='http://127.0.0.1:4177';
mkdirSync(join(process.cwd(),'var'),{recursive:true});
process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-mcp-test-'));
process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');
process.env.APP_URL=origin;Object.assign(process.env,{NODE_ENV:'test'});
const post=async(body:unknown,token='',headers:Record<string,string>={})=>handleWorkbenchMcp(new Request(origin+'/api/mcp',{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream',...(token?{authorization:'Bearer '+token}:{}),...headers},body:typeof body==='string'?body:JSON.stringify(body)}));
const rpc=(id:number,method:string,params?:unknown)=>({jsonrpc:'2.0',id,method,...(params?{params}:{})});

test('official MCP stateless transport uses shared workbench services and permissions',async(t)=>{
  let owner:Actor,token='',limited='',revokedId='',article:WBRecord,account:WBRecord,source:WBRecord;
  let client:Client,transport:StreamableHTTPClientTransport;
  await t.test('isolated owner and real source record are prepared',async()=>{
    const setup=await setupOwner(new Request(origin+'/api/workbench/auth/setup',{method:'POST',headers:{origin}}),{email:'mcp-owner@example.test',name:'MCP Integration Fixture',password:'Local MCP integration fixture!'});
    owner=await requireActor(new Request(origin+'/api/workbench/bootstrap',{headers:{cookie:setup.cookie.split(';')[0]}}));
    article=await createRecord('articles',{title:'MCP fixture article',source:'Integration fixture',url:'https://example.test/mcp-fixture'},owner);
    account=await createRecord('accounts',{name:'MCP fixture account',platform:'x',handle:'mcp_fixture'},owner);
    source=await createRecord('sources',{name:'MCP fixture RSS',url:'https://example.test/rss',enabled:false,lastError:'Fixture source is paused',apiKey:'fixture-source-credential'},owner);
    const agent=await createAgent(owner,{name:'MCP fixture client',scopes:['mcp:use','articles:read','articles:write','sources:read','topics:read','topics:write','projects:read','projects:write','variants:read','variants:write','metrics:read','metrics:write','tasks:read','tasks:write']});token=agent.token;
    const narrow=await createAgent(owner,{name:'MCP read-only fixture',scopes:['mcp:use','articles:read']});limited=narrow.token;revokedId=narrow.id;
  });
  await t.test('anonymous, missing-MCP permission and malicious Origin are denied before execution',async()=>{
    let response=await post(rpc(1,'tools/list'));assert.equal(response.status,401);assert.match(response.headers.get('www-authenticate')||'',/Bearer/);
    const noMcp=await createAgent(owner,{name:'No MCP fixture',scopes:['articles:read']});response=await post(rpc(1,'tools/list'),noMcp.token);assert.equal(response.status,403);
    response=await post(rpc(1,'tools/list'),token,{origin:'https://untrusted.example.test'});assert.equal(response.status,403);
  });
  await t.test('initialization negotiates an SDK-supported protocol without minting a session',async()=>{
    const response=await post(rpc(1,'initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'fixture',version:'1.0'}}),token);
    assert.equal(response.status,200);assert.equal(response.headers.get('mcp-session-id'),null);
    const value=await response.json();assert.equal(value.result.protocolVersion,'2025-11-25');assert.equal(value.result.serverInfo.name,'reader-workbench');
    const notification=await post({jsonrpc:'2.0',method:'notifications/initialized'},token,{'mcp-protocol-version':'2025-11-25'});assert.equal(notification.status,202);
    const get=await handleWorkbenchMcp(new Request(origin+'/api/mcp',{headers:{authorization:'Bearer '+token}}));assert.equal(get.status,405);assert.equal(get.headers.get('allow'),'POST');
  });
  await t.test('the official SDK client connects and discovers only authorized business tools',async()=>{
    client=new Client({name:'Reader integration client',version:'1.0'});
    transport=new StreamableHTTPClientTransport(new URL(origin+'/api/mcp'),{requestInit:{headers:{authorization:'Bearer '+token}},fetch:async(input,init)=>handleWorkbenchMcp(new Request(input,init))});
    await client.connect(transport);
    assert.equal(transport.sessionId,undefined);assert.equal(client.getServerVersion()?.name,'reader-workbench');
    const discovered=await client.listTools();const names=discovered.tools.map(tool=>tool.name);
    for(const name of ['list_articles','search_articles','create_article','update_article','list_sources','get_source','create_topic','update_topic','create_project','get_project','create_variant','update_variant','list_metrics','get_metric','create_metric','update_metric','report_task'])assert.ok(names.includes(name));
    assert.equal(names.some(name=>/secret|token|publish/i.test(name)),false);
    const readOnly=await post(rpc(2,'tools/list'),limited,{'mcp-protocol-version':'2025-11-25'});const body=await readOnly.json();assert.deepEqual(body.result.tools.map((tool:{name:string})=>tool.name).sort(),['get_article','list_articles','search_articles']);
  });
  await t.test('read/search tools return the same authoritative records',async()=>{
    const listed=await client.callTool({name:'list_articles',arguments:{}});assert.equal(listed.isError,undefined);
    const items=(listed.structuredContent as {items:WBRecord[]}).items;assert.equal(items[0].id,article.id);
    const found=await client.callTool({name:'search_articles',arguments:{query:'MCP fixture'}});assert.equal((found.structuredContent as {items:WBRecord[]}).items.length,1);
    const sources=await client.callTool({name:'list_sources',arguments:{}});assert.equal((sources.structuredContent as {items:WBRecord[]}).items[0].id,source.id);
    const paused=await client.callTool({name:'get_source',arguments:{id:source.id}});assert.equal((paused.structuredContent as {item:WBRecord}).item.data.enabled,false);assert.equal(JSON.stringify(paused).includes('fixture-source-credential'),false);
  });
  await t.test('agent numeric declarations use text, reviewed account revision and actor-bound proof',async()=>{
    const payload={data:{accountId:account.id,asOf:'2025-01-01',scope:'profile',values:{followers:'1.00'}},numericInputs:{followers:'1.00'},expectedAccountRevision:account.revision,idempotencyKey:'fixture-mcp-metric-proof'};
    const created=await client.callTool({name:'create_metric',arguments:payload});assert.equal(created.isError,undefined);const item=(created.structuredContent as {item:WBRecord}).item;assert.equal(item.metricInputVerification?.followers.actorType,'agent');assert.equal(item.metricInputVerification?.followers.decimalText,'1.00');assert.equal(item.data._metricInputProof,undefined);
    const replay=await client.callTool({name:'create_metric',arguments:payload});assert.equal((replay.structuredContent as {item:WBRecord}).item.id,item.id);
    const missing=await client.callTool({name:'create_metric',arguments:{...payload,idempotencyKey:'fixture-mcp-no-account',expectedAccountRevision:undefined}});assert.equal(missing.isError,true);
    const duplicate=`{"jsonrpc":"2.0","id":90,"method":"tools/call","params":{"name":"create_metric","arguments":{"data":{"accountId":"${account.id}","values":{"followers":"1","\\u0066ollowers":"2"}},"numericInputs":{"followers":"2"},"expectedAccountRevision":${account.revision},"idempotencyKey":"fixture-mcp-duplicates"}}}`,duplicateResponse=await post(duplicate,token,{'mcp-protocol-version':'2025-11-25'});assert.equal(duplicateResponse.status,400);assert.equal((await duplicateResponse.json()).error.data.code,'invalid_json');
    const articlesBefore=(await listRecords('articles',owner,{limit:100})).length,otherCall=JSON.stringify(rpc(91,'tools/call',{name:'create_article',arguments:{data:{title:'Batch must not execute',url:'https://example.test/no-batch',source:'Fixture'},idempotencyKey:'fixture-mcp-batch-no-write'}})),batchResponse=await post('['+otherCall+','+duplicate+']',token,{'mcp-protocol-version':'2025-11-25'});assert.equal(batchResponse.status,400);assert.equal((await batchResponse.json()).error.data.code,'invalid_json');assert.equal((await listRecords('articles',owner,{limit:100})).length,articlesBefore);
    const corrected=await client.callTool({name:'correct_metric',arguments:{id:item.id,revision:item.revision,expectedAccountRevision:account.revision,reason:'fixture agent correction',data:{accountId:account.id,values:{followers:'2e0'}},numericInputs:{followers:'2e0'},idempotencyKey:'fixture-mcp-correct-proof'}});assert.equal(corrected.isError,undefined);const next=(corrected.structuredContent as {item:WBRecord}).item;assert.equal(next.metricInputVerification?.followers.actorType,'agent');assert.equal(next.metricInputVerification?.followers.decimalText,'2e0');
    const retry=await client.callTool({name:'correct_metric',arguments:{id:item.id,revision:item.revision,expectedAccountRevision:account.revision,reason:'fixture agent correction',data:{accountId:account.id,values:{followers:'2e0'}},numericInputs:{followers:'2e0'},idempotencyKey:'fixture-mcp-correct-proof'}});assert.equal((retry.structuredContent as {item:WBRecord}).item.revision,next.revision);
    const unsafe='0.1234567890123456789',beforeMetrics=(await listRecords('metrics',owner,{limit:100})).length;
    const metricCall=(name:string,args:string)=>`{"jsonrpc":"2.0","id":97,"method":"tools/call","params":{"name":"${name}","arguments":${args}}}`;
    for(const [name,args] of [
      ['create_metric',`{"data":{"accountId":"${account.id}","values":{"followers":${unsafe}}},"idempotencyKey":"unsafe-create-fixture"}`],
      ['correct_metric',`{"id":"${item.id}","revision":${next.revision},"reason":"unsafe fixture","data":{"values":{"followers":${unsafe}}}}`],
      ['update_metric',`{"id":"${item.id}","revision":${next.revision},"data":{"nested":{"unsafe":9007199254740993}}}`]
    ]){const rejected=await post(metricCall(name,args),token,{'mcp-protocol-version':'2025-11-25'});assert.equal(rejected.status,400);assert.equal((await rejected.json()).error.data.code,'metric_number_requires_string');}
    const batchUnsafe=await post('['+otherCall+','+metricCall('create_metric',`{"data":{"accountId":"${account.id}","values":{"followers":${unsafe}}},"idempotencyKey":"unsafe-batch-fixture"}`)+']',token,{'mcp-protocol-version':'2025-11-25'});assert.equal(batchUnsafe.status,400);assert.equal((await batchUnsafe.json()).error.data.code,'metric_number_requires_string');assert.equal((await listRecords('articles',owner,{limit:100})).length,articlesBefore);assert.equal((await listRecords('metrics',owner,{limit:100})).length,beforeMetrics);assert.equal((await getRecord('metrics',item.id,owner)).revision,next.revision);
    const textResponse=await post(metricCall('create_metric',`{"data":{"accountId":"${account.id}","values":{"followers":"${unsafe}"}},"idempotencyKey":"safe-text-fixture"}`),token,{'mcp-protocol-version':'2025-11-25'});assert.equal(textResponse.status,200);assert.equal((await textResponse.json()).result.structuredContent.item.data.values.followers,unsafe);
    const nonMetric=await post(metricCall('create_article',`{"data":{"title":"Unrelated numeric fixture","source":"Fixture","custom":${unsafe}},"idempotencyKey":"other-numeric-fixture"}`),token,{'mcp-protocol-version':'2025-11-25'});assert.equal(nonMetric.status,200);assert.equal((await nonMetric.json()).result.isError,undefined);
  });
  await t.test('agents can persist sourced articles with idempotency, safe output and revision protection',async()=>{
    const payload={data:{title:'Agent sourced article',url:'https://example.test/agent-report',source:'Fixture publisher',publishedAt:'2026-10-09T08:00:00+08:00',collectedAt:'2026-10-28T10:00:00+08:00',summary:'An isolated source fixture'},idempotencyKey:'mcp-agent-article-001'};
    const credential=await client.callTool({name:'create_article',arguments:{...payload,data:{...payload.data,apiKey:'fixture-article-credential'}}});assert.equal(credential.isError,true);assert.equal((credential.structuredContent as {code:string}).code,'owner_required');assert.equal(JSON.stringify(credential).includes('fixture-article-credential'),false);
    const created=await client.callTool({name:'create_article',arguments:payload});assert.equal(created.isError,undefined);assert.equal(JSON.stringify(created).includes('fixture-article-credential'),false);
    const item=(created.structuredContent as {item:WBRecord}).item;
    const repeated=await client.callTool({name:'create_article',arguments:payload});assert.equal((repeated.structuredContent as {item:WBRecord}).item.id,item.id);
    const changedPayload=await client.callTool({name:'create_article',arguments:{...payload,data:{...payload.data,title:'Changed input'}}});assert.equal(changedPayload.isError,true);assert.equal((changedPayload.structuredContent as {status:number}).status,409);
    const updated=await client.callTool({name:'update_article',arguments:{id:item.id,revision:item.revision,data:{summary:'Corrected source summary',read:true}}});assert.equal((updated.structuredContent as {item:WBRecord}).item.revision,2);
    const stale=await client.callTool({name:'update_article',arguments:{id:item.id,revision:item.revision,data:{summary:'Stale summary'}}});assert.equal(stale.isError,true);assert.equal((stale.structuredContent as {code:string}).code,'revision_conflict');
    const stored=await getRecord('articles',item.id,owner);assert.equal(stored.data.publishedAt,payload.data.publishedAt);assert.equal(stored.data.summary,'Corrected source summary');
    const invalid=await client.callTool({name:'create_article',arguments:{data:{summary:'No title'},idempotencyKey:'mcp-invalid-article'}});assert.equal(invalid.isError,true);assert.equal((invalid.structuredContent as {code:string}).code,'title_required');
  });
  await t.test('metrics preserve account links, business dates, scope and source precision',async()=>{
    const payload={data:{accountId:account.id,asOf:'2026-10-09',source:'Fixture platform report',values:{followers:24600},displayValues:{followers:'24.6K'},scope:'account-total',precisionNote:'Displayed rounded value; do not infer exact growth'},idempotencyKey:'mcp-agent-metric-001'};
    const created=await client.callTool({name:'create_metric',arguments:payload});assert.equal(created.isError,undefined);const item=(created.structuredContent as {item:WBRecord}).item;
    const repeated=await client.callTool({name:'create_metric',arguments:payload});assert.equal((repeated.structuredContent as {item:WBRecord}).item.id,item.id);
    const read=await client.callTool({name:'get_metric',arguments:{id:item.id}});assert.equal((read.structuredContent as {item:WBRecord}).item.data.asOf,'2026-10-09');
    const updated=await client.callTool({name:'update_metric',arguments:{id:item.id,revision:item.revision,data:{note:'Source corrected; business date unchanged'}}});assert.equal((updated.structuredContent as {item:WBRecord}).item.revision,2);
    const stale=await client.callTool({name:'update_metric',arguments:{id:item.id,revision:item.revision,data:{values:{followers:0}}}});assert.equal(stale.isError,true);assert.equal((stale.structuredContent as {code:string}).code,'revision_conflict');
    const invalid=await client.callTool({name:'create_metric',arguments:{data:{values:{followers:123}},idempotencyKey:'mcp-metric-missing-account'}});assert.equal(invalid.isError,true);assert.equal((invalid.structuredContent as {code:string}).code,'invalid_metric');
    const broken=await client.callTool({name:'create_metric',arguments:{data:{accountId:'missing-account',values:{followers:123}},idempotencyKey:'mcp-metric-invalid-account'}});assert.equal(broken.isError,true);assert.equal((broken.structuredContent as {code:string}).code,'missing_reference');
    const stored=await getRecord('metrics',item.id,owner);assert.deepEqual(stored.data.values,payload.data.values);assert.equal(stored.data.precisionNote,payload.data.precisionNote);
  });
  await t.test('write-only ingestion scope does not grant reads and publication scopes remain explicit',async()=>{
    const writer=await createAgent(owner,{name:'MCP ingestion only',scopes:['mcp:use','articles:write','metrics:write']});
    const scoped=new Client({name:'Ingestion fixture',version:'1.0'});const scopedTransport=new StreamableHTTPClientTransport(new URL(origin+'/api/mcp'),{requestInit:{headers:{authorization:'Bearer '+writer.token}},fetch:async(input,init)=>handleWorkbenchMcp(new Request(input,init))});
    try{
      await scoped.connect(scopedTransport);const names=(await scoped.listTools()).tools.map(tool=>tool.name).sort();assert.deepEqual(names,['create_article','create_metric','update_article','update_metric']);
      const saved=await scoped.callTool({name:'create_article',arguments:{data:{title:'Write-only fixture article',source:'Fixture'},idempotencyKey:'mcp-write-only-article'}});assert.equal(saved.isError,undefined);
      const denied=await scoped.callTool({name:'list_articles',arguments:{}});assert.equal(denied.isError,true);
      const publishing=await createAgent(owner,{name:'Explicit publication scope fixture',scopes:['mcp:use','publish:read','publish:draft','publish:execute']});assert.deepEqual(publishing.scopes,['mcp:use','publish:read','publish:draft','publish:execute']);
      await assert.rejects(()=>createAgent(owner,{name:'Invalid publication scope fixture',scopes:['publish:*']}),e=>(e as {code:string}).code==='invalid_agent');
    }finally{await scoped.close();}
  });
  await t.test('create/update tools preserve linkage, idempotency and revision conflicts',async()=>{
    const input={data:{title:'MCP fixture topic',articleIds:[article.id]},idempotencyKey:'mcp-create-topic-001'};
    const created=await client.callTool({name:'create_topic',arguments:input});assert.equal(created.isError,undefined);const topic=(created.structuredContent as {item:WBRecord}).item;
    const repeat=await client.callTool({name:'create_topic',arguments:input});assert.equal((repeat.structuredContent as {item:WBRecord}).item.id,topic.id);
    const changed=await client.callTool({name:'update_topic',arguments:{id:topic.id,revision:1,data:{status:'selected'}}});assert.equal((changed.structuredContent as {item:WBRecord}).item.revision,2);
    const stale=await client.callTool({name:'update_topic',arguments:{id:topic.id,revision:1,data:{status:'archived'}}});assert.equal(stale.isError,true);assert.equal((stale.structuredContent as {code:string}).code,'revision_conflict');
    const projectResult=await client.callTool({name:'create_project',arguments:{data:{title:'MCP fixture project',topicId:topic.id},idempotencyKey:'mcp-create-project-001'}});const project=(projectResult.structuredContent as {item:WBRecord}).item;
    const variant=await client.callTool({name:'create_variant',arguments:{data:{title:'MCP fixture version',projectId:project.id,platform:'x'},idempotencyKey:'mcp-create-variant-001'}});assert.equal(variant.isError,undefined);
    const task=await client.callTool({name:'report_task',arguments:{data:{title:'MCP fixture task',status:'completed',message:'Fixture operation only'},idempotencyKey:'mcp-report-task-001'}});assert.equal(task.isError,undefined);assert.equal((task.structuredContent as {item:WBRecord}).item.data.reportedByName,'MCP fixture client');
    const stored=await getRecord('topics',topic.id,owner);assert.equal(stored.data.status,'selected');
  });
  await t.test('malformed requests and forbidden or invalid tool calls never mutate data',async()=>{
    const malformed=await post('{not-json',token);assert.equal(malformed.status,400);assert.equal((await malformed.json()).error.code,-32700);
    const unsupported=await post(rpc(8,'tools/list'),token,{'mcp-protocol-version':'2099-01-01'});assert.equal(unsupported.status,400);
    const denied=await post(rpc(9,'tools/call',{name:'create_topic',arguments:{data:{title:'Denied'},idempotencyKey:'mcp-denied-create'}}),limited,{'mcp-protocol-version':'2025-11-25'});const deniedBody=await denied.json();assert.ok(deniedBody.error||deniedBody.result?.isError);
    const invalid=await client.callTool({name:'create_variant',arguments:{data:{title:'Missing project'},idempotencyKey:'mcp-invalid-variant'}});assert.equal(invalid.isError,true);
    await revokeAgent(owner,revokedId);const revoked=await post(rpc(10,'tools/list'),limited);assert.equal(revoked.status,401);
  });
  await client!.close();
  const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};await (await state.readerEmbedded)?.close();state.readerEmbedded=undefined;
});
