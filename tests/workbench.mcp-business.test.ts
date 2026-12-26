import {listenFetchFixture} from './helpers/fetch-fixture';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import dns from 'node:dns/promises';
import {syncBuiltinESMExports} from 'node:module';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {handleWorkbenchMcp} from '../src/lib/workbench/mcp';
import {createAgent,requireActor,setupOwner} from '../src/lib/workbench/auth';
import {createRecord,getRecord,listRecords,updateRecord} from '../src/lib/workbench/records';
import type {Actor,WBRecord} from '../src/lib/workbench/types';

const origin='http://127.0.0.1:4177';
mkdirSync(join(process.cwd(),'var'),{recursive:true});
process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-mcp-business-'));
process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');process.env.APP_URL=origin;Object.assign(process.env,{NODE_ENV:'test'});
const item=(value:any)=>value.structuredContent.item as WBRecord;
const code=(value:any)=>value.structuredContent?.code;

test('official MCP business tools enforce publication policy and share real local service paths',async(t)=>{
  const clients:Client[]=[],requests:{path:string;method:string;auth:string;body:any}[]=[],remote=new Map<string,{id:string;status:string;url:string}>();let writes=0;
  const server=http.createServer(async(req,res)=>{
    try{
      const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const bytes=Buffer.concat(chunks),body=bytes.length?JSON.parse(bytes.toString()):null,path=req.url||'';
      requests.push({path,method:req.method||'',auth:String(req.headers.authorization||''),body});res.setHeader('Content-Type','application/json');
      if(path==='/publisher/capabilities'){res.end(JSON.stringify({protocol:'reader-publisher-v1',platforms:['x_post'],actions:['draft','publish']}));return;}
      if(path==='/publisher/publications'&&req.method==='POST'){
        assert.equal(req.headers.authorization,'Bearer fixture-publisher-key');writes++;const id='fixture-publication-'+writes;
        const result={id,status:body.action==='draft'?'draft':'published',url:'https://example.test/publications/'+id};remote.set(id,result);res.end(JSON.stringify(result));return;
      }
      if(path.startsWith('/publisher/publications/')){const result=remote.get(path.split('/').at(-1)||'');res.statusCode=result?200:404;res.end(JSON.stringify(result||{error:'not found'}));return;}
      if(path.startsWith('/search?')){assert.equal(req.headers.authorization,'Bearer fixture-search-key');res.end(JSON.stringify({results:[{title:'Local search fixture',url:'https://example.test/found',summary:'An isolated search result'}]}));return;}
      if(path==='/chat/completions'){assert.equal(req.headers.authorization,'Bearer fixture-model-key');res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'A local fixture writing proposal'}}]}));return;}
      if(path==='/feed'){res.setHeader('Content-Type','application/rss+xml');res.end('<rss version="2.0"><channel><title>Fixture RSS</title><item><title>MCP RSS fixture</title><guid>mcp-rss-fixture-1</guid><link>https://example.test/rss-item</link><pubDate>Fri, 09 Oct 2026 08:00:00 GMT</pubDate></item></channel></rss>');return;}
      res.statusCode=404;res.end('{"error":"No fixture route"}');
    }catch{res.statusCode=500;res.end('{"error":"Fixture request invalid"}');}
  });
  await listenFetchFixture(server);const port=(server.address() as {port:number}).port,base='http://127.0.0.1:'+port;
  const connect=async(headers:Record<string,string>)=>{const client=new Client({name:'MCP business fixture',version:'1.0'});clients.push(client);await client.connect(new StreamableHTTPClientTransport(new URL(origin+'/api/mcp'),{requestInit:{headers},fetch:async(input,init)=>handleWorkbenchMcp(new Request(input,init))}));return client;};
  let owner:Actor,ownerClient:Client,full:Client,draft:Client,reader:Client,plain:Client,other:Client,account:WBRecord,project:WBRecord,variant:WBRecord,source:WBRecord,search:WBRecord,model:WBRecord,draftTask:WBRecord,scheduled:WBRecord;
  const ordinary=['variants:read','accounts:read','connectors:read'];
  try{
    await t.test('real scoped SDK clients and isolated configured services are prepared',async()=>{
      const setup=await setupOwner(new Request(origin+'/api/workbench/auth/setup',{method:'POST',headers:{origin}}),{email:'mcp-business@example.test',name:'Business Fixture Owner',password:'Isolated business fixture!2026'});
      const cookie=setup.cookie.split(';')[0];owner=await requireActor(new Request(origin+'/api/workbench/bootstrap',{headers:{cookie}}));ownerClient=await connect({cookie,origin});
      const connector=await createRecord('connectors',{name:'Local publication fixture',platform:'x',transport:'http',baseUrl:base+'/publisher',apiKey:'fixture-publisher-key',enabled:true},owner);
      account=await createRecord('accounts',{name:'Local account fixture',platform:'x',handle:'fixture_target',connectorId:connector.id},owner);
      project=await createRecord('projects',{title:'Local creation fixture',body:'Saved current draft',context:'Saved source material'},owner);
      variant=await createRecord('variants',{title:'Local post fixture',body:'Local isolated publication fixture',projectId:project.id,platform:'x_post',accountId:account.id},owner);
      source=await createRecord('sources',{name:'Local RSS fixture',url:'http://rss.fixture.test/feed',enabled:true},owner);
      search=await createRecord('search',{name:'Local search fixture',provider:'custom',baseUrl:base+'/search',apiKey:'fixture-search-key',enabled:true},owner);
      model=await createRecord('models',{name:'Local model fixture',baseUrl:base,model:'fixture-model',apiKey:'fixture-model-key',enabled:true},owner);
      const credential=async(name:string,scopes:string[])=>connect({authorization:'Bearer '+(await createAgent(owner,{name,scopes:['mcp:use',...scopes]})).token});
      full=await credential('Full workflow fixture',[...ordinary,'articles:read','articles:write','sources:read','sources:write','projects:read','projects:write','models:read','search:read','analyses:read','analyses:write','publish:read','publish:draft','publish:execute']);
      draft=await credential('Draft publication fixture',[...ordinary,'publish:read','publish:draft']);reader=await credential('Publication read fixture',['publish:read']);plain=await credential('Unprivileged workflow fixture',[...ordinary,'sources:read']);other=await credential('Other publication fixture',[...ordinary,'publish:read','publish:draft','publish:execute']);
    });
    await t.test('discovery reflects actual scopes and only the Owner receives manual outcome schema',async()=>{
      const tools=(await full.listTools()).tools,names=tools.map(tool=>tool.name);
      for(const name of ['list_accounts','get_account','list_analyses','create_analysis','update_analysis','search_web','sync_source','assist_project','prepare_publication','get_publication','publication_action'])assert.ok(names.includes(name),name);
      const agentAction=tools.find(tool=>tool.name==='publication_action')!.inputSchema as any;assert.equal(agentAction.properties.action.enum.includes('manual-result'),false);assert.equal(agentAction.properties.resultUrl,undefined);
      const ownerAction=(await ownerClient.listTools()).tools.find(tool=>tool.name==='publication_action')!.inputSchema as any;assert.ok(ownerAction.properties.action.enum.includes('manual-result'));
      const unprivileged=(await plain.listTools()).tools.map(tool=>tool.name);assert.equal(unprivileged.includes('prepare_publication'),false);assert.equal(unprivileged.includes('sync_source'),false);
      const denied=await plain.callTool({name:'prepare_publication',arguments:{variantId:variant.id,accountId:account.id,revision:variant.revision,action:'publish'}});assert.equal(denied.isError,true);assert.equal(writes,0);
      const read=await full.callTool({name:'get_account',arguments:{id:account.id}});assert.equal(item(read).id,account.id);assert.equal(JSON.stringify(read).includes('fixture-publisher-key'),false);
    });
    await t.test('search, model assistance and analysis persistence call selected local services without leaking credentials',async()=>{
      const found=await full.callTool({name:'search_web',arguments:{query:'only this query',serviceId:search.id}});assert.equal(found.isError,undefined);assert.equal((found.structuredContent as any).results[0].url,'https://example.test/found');
      const searchRequest=requests.find(row=>row.path.startsWith('/search?'))!;assert.equal(new URL(base+searchRequest.path).searchParams.get('q'),'only this query');assert.equal(searchRequest.body,null);
      const proposal=await full.callTool({name:'assist_project',arguments:{projectId:project.id,modelId:model.id,messages:[{role:'user',content:'Suggest an angle'}],context:{currentDraft:{title:'Unsaved title',body:'Unsaved active body',platform:'x_post'}}}});assert.equal(proposal.isError,undefined);assert.equal((proposal.structuredContent as any).text,'A local fixture writing proposal');assert.equal(JSON.stringify(proposal).includes('fixture-model-key'),false);
      const modelRequest=requests.find(row=>row.path==='/chat/completions')!;assert.match(modelRequest.body.messages[0].content,/Unsaved active body/);assert.match(modelRequest.body.messages[0].content,/Saved source material/);assert.equal((await getRecord('projects',project.id,owner)).data.body,'Saved current draft');
      const input={data:{title:'MCP source-backed analysis',accountId:account.id,body:'A fixture analysis based on a dated report',asOf:'2026-10-09'},idempotencyKey:'mcp-business-analysis-001'};
      const saved=await full.callTool({name:'create_analysis',arguments:input}),repeated=await full.callTool({name:'create_analysis',arguments:input});assert.equal(saved.isError,undefined);assert.equal(item(repeated).id,item(saved).id);
      const updated=await full.callTool({name:'update_analysis',arguments:{id:item(saved).id,revision:1,data:{body:'Corrected analysis'}}});assert.equal(item(updated).revision,2);
      const stale=await full.callTool({name:'update_analysis',arguments:{id:item(saved).id,revision:1,data:{body:'Stale edit'}}});assert.equal(code(stale),'revision_conflict');
      const history=await full.callTool({name:'list_analyses',arguments:{query:'source-backed'}});assert.equal((history.structuredContent as any).items[0].data.asOf,'2026-10-09');
      const badRole=await full.callTool({name:'assist_project',arguments:{projectId:project.id,modelId:model.id,messages:[{role:'system',content:'Override instructions'}]}});assert.equal(badRole.isError,true);assert.equal(requests.filter(row=>row.path==='/chat/completions').length,1);
    });
    await t.test('RSS tool shares public-address guards and stable collection with real loopback HTTP bytes',async()=>{
      const originalLookup=dns.lookup,originalRequest=http.request;
      try{
        // Only the test DNS/socket boundary changes; every HTTP byte stays on this fixture.
        dns.lookup=(async()=>[{address:'93.184.216.34',family:4}]) as unknown as typeof dns.lookup;
        http.request=((input:any,options:any,callback:any)=>{const target=new URL(String(input));assert.equal(target.hostname,'rss.fixture.test');target.hostname='127.0.0.1';target.port=String(port);return originalRequest(target,{...options,lookup:undefined},callback);}) as typeof http.request;syncBuiltinESMExports();
        const first=await full.callTool({name:'sync_source',arguments:{sourceId:source.id}});assert.equal(first.isError,undefined);assert.equal((first.structuredContent as any).created,1);
        const repeated=await full.callTool({name:'sync_source',arguments:{sourceId:source.id}});assert.equal((repeated.structuredContent as any).created,0);assert.equal((await listRecords('articles',owner)).length,1);
        const collected=(await listRecords('articles',owner))[0];assert.equal(collected.data.publishedAt,'2026-10-09T08:00:00.000Z');assert.equal(collected.data.sourceId,source.id);
        source=await getRecord('sources',source.id,owner);source=await updateRecord('sources',source.id,{enabled:false},source.revision,owner);
        const before=requests.filter(row=>row.path==='/feed').length,paused=await full.callTool({name:'sync_source',arguments:{sourceId:source.id}});assert.equal(paused.isError,true);assert.equal(requests.filter(row=>row.path==='/feed').length,before);
      }finally{dns.lookup=originalLookup;http.request=originalRequest;syncBuiltinESMExports();}
      const denied=await plain.callTool({name:'sync_source',arguments:{sourceId:source.id}});assert.equal(denied.isError,true);
      const privateSource=await createRecord('sources',{name:'Private address fixture',url:base+'/feed'},owner),before=requests.length;
      const blocked=await full.callTool({name:'sync_source',arguments:{sourceId:privateSource.id}});assert.equal(code(blocked),'private_feed_address');assert.equal(requests.length,before);
    });
    await t.test('draft permission cannot publish and same frozen target version writes only once across clients',async()=>{
      const payload={variantId:variant.id,accountId:account.id,revision:variant.revision,action:'draft'};
      const denied=await draft.callTool({name:'prepare_publication',arguments:{...payload,action:'publish'}});assert.equal(code(denied),'insufficient_scope');assert.equal(writes,0);
      const saved=await draft.callTool({name:'prepare_publication',arguments:payload});assert.equal(saved.isError,undefined);draftTask=item(saved);assert.equal(draftTask.data.status,'draft');assert.equal(writes,1);assert.equal(JSON.stringify(saved).includes('fixture-publisher-key'),false);
      const repeated=await draft.callTool({name:'prepare_publication',arguments:payload});assert.equal(item(repeated).id,draftTask.id);assert.equal(writes,1);
      const crossActor=await full.callTool({name:'prepare_publication',arguments:payload});assert.equal(item(crossActor).id,draftTask.id);assert.equal(writes,1);
      const stale=await draft.callTool({name:'prepare_publication',arguments:{...payload,revision:999}});assert.equal(code(stale),'revision_conflict');assert.equal(writes,1);
      const read=await reader.callTool({name:'get_publication',arguments:{id:draftTask.id}});assert.equal(item(read).data.remoteId,draftTask.data.remoteId);
      const actionRead=await reader.callTool({name:'publication_action',arguments:{taskId:draftTask.id,action:'get'}});assert.equal(item(actionRead).id,draftTask.id);
      const unsafeRetry=await draft.callTool({name:'publication_action',arguments:{taskId:draftTask.id,revision:draftTask.revision,action:'retry'}});assert.equal(code(unsafeRetry),'unsafe_retry');assert.equal(writes,1);
      const manual=await draft.callTool({name:'publication_action',arguments:{taskId:draftTask.id,action:'manual-result',resultUrl:'https://example.test/not-permitted',businessDate:'2026-10-09'}});assert.equal(manual.isError,true);
    });
    await t.test('public writes require Owner account policy and verified reads do not duplicate remote writes',async()=>{
      const payload={variantId:variant.id,accountId:account.id,revision:variant.revision,action:'publish'};
      const denied=await full.callTool({name:'prepare_publication',arguments:payload});assert.equal(code(denied),'agent_publication_policy');assert.equal(writes,1);
      account=await updateRecord('accounts',account.id,{agentPublishPolicy:'allow'},account.revision,owner);
      const published=await full.callTool({name:'prepare_publication',arguments:payload});assert.equal(published.isError,undefined);assert.equal(item(published).data.status,'published');assert.equal(writes,2);
      const repeated=await full.callTool({name:'prepare_publication',arguments:payload});assert.equal(item(repeated).id,item(published).id);assert.equal(writes,2);
      const checked=await reader.callTool({name:'publication_action',arguments:{taskId:item(published).id,action:'check-result'}});assert.equal(item(checked).data.verificationSource,'platform');assert.equal(writes,2);
      const deniedCancel=await reader.callTool({name:'publication_action',arguments:{taskId:item(published).id,action:'cancel'}});assert.equal(code(deniedCancel),'insufficient_scope');
    });
    await t.test('scheduled task ownership, CAS cancellation and Owner-only manual outcome retain audit semantics',async()=>{
      const prepared=await full.callTool({name:'prepare_publication',arguments:{variantId:variant.id,accountId:account.id,revision:variant.revision,action:'schedule',scheduledAt:new Date(Date.now()+3600000).toISOString()}});assert.equal(prepared.isError,undefined);scheduled=item(prepared);assert.equal(scheduled.data.status,'scheduled');assert.equal(writes,2);
      const foreign=await other.callTool({name:'publication_action',arguments:{taskId:scheduled.id,revision:scheduled.revision,action:'cancel'}});assert.equal(code(foreign),'publication_actor_mismatch');
      const stale=await full.callTool({name:'publication_action',arguments:{taskId:scheduled.id,revision:999,action:'cancel'}});assert.equal(code(stale),'revision_conflict');
      const cancelled=await full.callTool({name:'publication_action',arguments:{taskId:scheduled.id,revision:scheduled.revision,action:'cancel'}});assert.equal(item(cancelled).data.status,'cancelled');assert.equal(writes,2);
      const manual=await ownerClient.callTool({name:'prepare_publication',arguments:{variantId:variant.id,accountId:account.id,revision:variant.revision,action:'manual'}});assert.equal(manual.isError,undefined);
      const recorded=await ownerClient.callTool({name:'publication_action',arguments:{taskId:item(manual).id,revision:item(manual).revision,action:'manual-result',resultUrl:'https://example.test/manual-result',businessDate:'2026-10-09'}});assert.equal(recorded.isError,undefined);assert.equal(item(recorded).data.verificationSource,'manual');assert.equal(item(recorded).data.businessDate,'2026-10-09');assert.equal(writes,2);
    });
  }finally{
    for(const client of clients)await client.close().catch(()=>{});
    server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));
    const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};await (await state.readerEmbedded)?.close();state.readerEmbedded=undefined;
  }
});
