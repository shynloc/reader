import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {POST} from '../src/app/api/workbench/[...path]/route';
import {handleWorkbenchMcp} from '../src/lib/workbench/mcp';
import {createAgent,requireActor,setupOwner} from '../src/lib/workbench/auth';
import {createRecord,deleteRecord,getRecord,listRecords,updateRecord} from '../src/lib/workbench/records';

const origin='http://127.0.0.1:4177';mkdirSync(join(process.cwd(),'var'),{recursive:true});
process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-article-topic-'));
process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');process.env.APP_URL=origin;Object.assign(process.env,{NODE_ENV:'test'});

test('shared UI and scoped MCP create or reuse one source-backed topic and reject stale sources',async()=>{
 const setup=await setupOwner(new Request(origin+'/api/workbench/auth/setup',{method:'POST',headers:{origin}}),{email:'article-topic@example.test',name:'Fixture',password:'Only fixture password 2026!'}),cookie=setup.cookie.split(';')[0];
 const owner=await requireActor(new Request(origin+'/api/workbench/bootstrap',{headers:{cookie}})),scopes=['mcp:use','articles:read','topics:read','topics:write'];
 const first=await createAgent(owner,{name:'First',scopes}),second=await createAgent(owner,{name:'Second',scopes}),limited=await createAgent(owner,{name:'Limited',scopes:scopes.filter(scope=>scope!=='articles:read')});
 const clients:Client[]=[];
 const connect=async(token:string)=>{const client=new Client({name:'Fixture',version:'1'});clients.push(client);await client.connect(new StreamableHTTPClientTransport(new URL(origin+'/api/mcp'),{requestInit:{headers:{authorization:'Bearer '+token}},fetch:async(input,init)=>handleWorkbenchMcp(new Request(input,init))}));return client;};
 const send=(args:unknown,expected:string)=>POST(new Request(origin+'/api/workbench/article-topic',{method:'POST',headers:{cookie,origin,'content-type':'application/json','x-workbench-expected-owner':expected},body:JSON.stringify(args)}),{params:Promise.resolve({path:['article-topic']})});
 try{
  const [a,b,restricted]=await Promise.all([connect(first.token),connect(second.token),connect(limited.token)]);
  assert.ok((await a.listTools()).tools.some(tool=>tool.name==='start_article_topic'));
  assert.ok(!(await restricted.listTools()).tools.some(tool=>tool.name==='start_article_topic'));
  const article=await createRecord('articles',{title:'Fixture source',summary:'Original source text',source:'Fixture publication',url:'https://example.test/story',publishedAt:'2026-10-28T10:00:00Z'},owner);
  const args={articleId:article.id,revision:article.revision};
  assert.equal((await send(args,'wrong-owner')).status,409);
  const denied=await restricted.callTool({name:'start_article_topic',arguments:args});assert.equal(denied.isError,true);
  const [ui,one,two]=await Promise.all([send(args,owner.id),a.callTool({name:'start_article_topic',arguments:args}),b.callTool({name:'start_article_topic',arguments:args})]);
  assert.equal(ui.status,200);assert.equal(one.isError,undefined);assert.equal(two.isError,undefined);
  const items=[(await ui.json()).item,(one.structuredContent as any).item,(two.structuredContent as any).item];assert.equal(new Set(items.map(item=>item.id)).size,1);
  const topic=await getRecord('topics',items[0].id,owner);assert.deepEqual(topic.data.articleIds,[article.id]);assert.equal((topic.data.sourceSnapshot as any).articleRevision,article.revision);assert.equal((topic.data.sourceSnapshot as any).summary,'Original source text');
  assert.equal((await listRecords('topics',owner)).filter(row=>Array.isArray(row.data.articleIds)&&row.data.articleIds.includes(article.id)).length,1);
  const retry=await send(args,owner.id);assert.equal(retry.status,200);const replay=await retry.json();assert.equal(replay.reused,true);assert.equal(replay.item.id,topic.id);
  const changed=await updateRecord('articles',article.id,{summary:'Later update'},article.revision,owner);
  const stale=await a.callTool({name:'start_article_topic',arguments:args});assert.equal((stale.structuredContent as any).code,'revision_conflict');
  const raceArticle=await createRecord('articles',{title:'Race source'},owner);await updateRecord('articles',raceArticle.id,{summary:'Changed after snapshot'},raceArticle.revision,owner);
  await assert.rejects(createRecord('topics',{title:'Stale snapshot',articleIds:[raceArticle.id]},owner,{articleTopicGuard:{articleId:raceArticle.id,revision:raceArticle.revision}}),error=>(error as {code:string}).code==='revision_conflict');
  assert.equal((await listRecords('topics',owner)).some(row=>Array.isArray(row.data.articleIds)&&row.data.articleIds.includes(raceArticle.id)),false);
  const reused=await b.callTool({name:'start_article_topic',arguments:{articleId:article.id,revision:changed.revision}});assert.equal((reused.structuredContent as any).reused,true);assert.equal((reused.structuredContent as any).item.id,topic.id);assert.equal(((reused.structuredContent as any).item.data.sourceSnapshot as any).summary,'Original source text');
  await createRecord('topics',{title:'Another editorial angle',articleIds:[article.id]},owner);
  const multiple=await a.callTool({name:'start_article_topic',arguments:{articleId:article.id,revision:changed.revision}});assert.equal((multiple.structuredContent as any).code,'multiple_article_topics');
  const gone=await createRecord('articles',{title:'Deleted fixture'},owner);await deleteRecord('articles',gone.id,gone.revision,owner);
  const missing=await a.callTool({name:'start_article_topic',arguments:{articleId:gone.id,revision:gone.revision}});assert.equal((missing.structuredContent as any).code,'not_found');
  const large=await createRecord('articles',{title:'Large article',summary:'x'.repeat(1_200_000),url:'https://example.test/'+('y'.repeat(100_000))},owner);
  const largeExisting=await createRecord('topics',{title:'Prior angle',articleIds:[large.id]},owner);
  const largeReuse=await a.callTool({name:'start_article_topic',arguments:{articleId:large.id,revision:large.revision}});assert.equal((largeReuse.structuredContent as any).item.id,largeExisting.id);assert.equal((largeReuse.structuredContent as any).reused,true);
  const newLarge=await createRecord('articles',{title:'New large article',summary:'中'.repeat(300_000),url:'https://example.test/'+('y'.repeat(10_000))},owner);
  const bounded=await a.callTool({name:'start_article_topic',arguments:{articleId:newLarge.id,revision:newLarge.revision}});assert.equal(bounded.isError,undefined);
  const snapshot=(bounded.structuredContent as any).item.data.sourceSnapshot;assert.equal(Array.from(snapshot.summary).length,20_000);assert.equal(snapshot.url,'');assert.deepEqual(snapshot.truncatedFields,['summary','url']);assert.equal(snapshot.articleId,newLarge.id);assert.equal(snapshot.articleRevision,newLarge.revision);
 }finally{await Promise.all(clients.map(client=>client.close()));const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;}
});
