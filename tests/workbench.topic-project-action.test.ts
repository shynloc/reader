import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {PATCH,POST} from '../src/app/api/workbench/[...path]/route';
import {handleWorkbenchMcp} from '../src/lib/workbench/mcp';
import {createAgent,requireActor,setupOwner} from '../src/lib/workbench/auth';
import {createRecord,deleteRecord,getRecord,listRecords,updateRecord} from '../src/lib/workbench/records';

const origin='http://127.0.0.1:4177';
mkdirSync(join(process.cwd(),'var'),{recursive:true});
process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-topic-project-'));
process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');process.env.APP_URL=origin;Object.assign(process.env,{NODE_ENV:'test'});

test('shared UI and scoped MCP create one source-backed project and reject stale or missing sources',async()=>{
 const setup=await setupOwner(new Request(origin+'/api/workbench/auth/setup',{method:'POST',headers:{origin}}),{email:'topic-project@example.test',name:'Fixture',password:'Only fixture password 2026!'}),cookie=setup.cookie.split(';')[0];
 const owner=await requireActor(new Request(origin+'/api/workbench/bootstrap',{headers:{cookie}}));
 const scopes=['mcp:use','topics:read','articles:read','projects:read','projects:write'];
 const first=await createAgent(owner,{name:'First fixture agent',scopes}),second=await createAgent(owner,{name:'Second fixture agent',scopes}),limited=await createAgent(owner,{name:'Limited fixture agent',scopes:scopes.filter(scope=>scope!=='articles:read')});
 const clients:Client[]=[];
 const connect=async(token:string)=>{const client=new Client({name:'Fixture',version:'1'});clients.push(client);await client.connect(new StreamableHTTPClientTransport(new URL(origin+'/api/mcp'),{requestInit:{headers:{authorization:'Bearer '+token}},fetch:async(input,init)=>handleWorkbenchMcp(new Request(input,init))}));return client;};
 try{
  const [a,b,unprivileged]=await Promise.all([connect(first.token),connect(second.token),connect(limited.token)]);
  assert.ok((await a.listTools()).tools.some(tool=>tool.name==='start_topic_project'));
  assert.ok(!(await unprivileged.listTools()).tools.some(tool=>tool.name==='start_topic_project'));
  const article=await createRecord('articles',{title:'Real source fixture',summary:'Original evidence',url:'https://example.test/source',publishedAt:'2026-10-28T10:00:00Z'},owner);
  const topic=await createRecord('topics',{title:'Fixture topic',angle:'A specific angle',recommendationReason:'A recommendation',articleIds:[article.id],status:'pending'},owner);
  const args={topicId:topic.id,revision:topic.revision};
  const ui=()=>POST(new Request(origin+'/api/workbench/topic-project',{method:'POST',headers:{cookie,origin,'content-type':'application/json','x-workbench-expected-owner':owner.id},body:JSON.stringify(args)}),{params:Promise.resolve({path:['topic-project']})});
  const denied=await unprivileged.callTool({name:'start_topic_project',arguments:args});assert.equal(denied.isError,true);
  const mismatch=await POST(new Request(origin+'/api/workbench/topic-project',{method:'POST',headers:{cookie,origin,'content-type':'application/json','x-workbench-expected-owner':'wrong'},body:JSON.stringify(args)}),{params:Promise.resolve({path:['topic-project']})});assert.equal(mismatch.status,409);
  const mismatchPatch=await PATCH(new Request(origin+'/api/workbench/records/topics/'+topic.id,{method:'PATCH',headers:{cookie,origin,'content-type':'application/json','x-workbench-expected-owner':'wrong'},body:JSON.stringify({revision:topic.revision,data:{status:'creating'}})}),{params:Promise.resolve({path:['records','topics',topic.id]})});assert.equal(mismatchPatch.status,409);assert.equal((await getRecord('topics',topic.id,owner)).revision,topic.revision);
  const [uiResult,one,two]=await Promise.all([ui(),a.callTool({name:'start_topic_project',arguments:args}),b.callTool({name:'start_topic_project',arguments:args})]);
  assert.equal(uiResult.status,200);assert.equal(one.isError,undefined);assert.equal(two.isError,undefined);
  const fromUI=(await uiResult.json()).item,fromOne=(one.structuredContent as any).item,fromTwo=(two.structuredContent as any).item;
  assert.equal(fromUI.id,fromOne.id);assert.equal(fromUI.id,fromTwo.id);
  const project=await getRecord('projects',fromUI.id,owner);assert.match(String(project.data.context),/Original evidence/);assert.equal((project.data.contextSnapshot as any).topicRevision,topic.revision);assert.deepEqual((project.data.contextSnapshot as any).articles.map((entry:any)=>[entry.id,entry.revision]),[[article.id,article.revision]]);
  assert.equal((await listRecords('projects',owner)).filter(row=>row.data.topicId===topic.id).length,1);
  assert.equal((await getRecord('topics',topic.id,owner)).revision,topic.revision);
  const changed=await updateRecord('topics',topic.id,{angle:'New angle'},topic.revision,owner);
  const stale=await a.callTool({name:'start_topic_project',arguments:args});assert.equal(stale.isError,true);assert.equal((stale.structuredContent as any).code,'revision_conflict');
  const reused=await b.callTool({name:'start_topic_project',arguments:{topicId:topic.id,revision:changed.revision}});assert.equal((reused.structuredContent as any).item.id,project.id);assert.equal((await getRecord('projects',project.id,owner)).data.context,project.data.context);
  await deleteRecord('articles',article.id,article.revision,owner);const afterDeletion=await b.callTool({name:'start_topic_project',arguments:{topicId:topic.id,revision:changed.revision}});assert.equal(afterDeletion.isError,undefined);assert.equal((afterDeletion.structuredContent as any).item.id,project.id);assert.equal((afterDeletion.structuredContent as any).item.data.context,project.data.context);
  const vanished=await createRecord('articles',{title:'Deleted source'},owner),missingTopic=await createRecord('topics',{title:'Missing source topic',articleIds:[vanished.id]},owner);await deleteRecord('articles',vanished.id,vanished.revision,owner);
  const missing=await a.callTool({name:'start_topic_project',arguments:{topicId:missingTopic.id,revision:missingTopic.revision}});assert.equal(missing.isError,true);assert.equal((missing.structuredContent as any).code,'topic_material_missing');
  const raceArticle=await createRecord('articles',{title:'Changing source'},owner),raceTopic=await createRecord('topics',{title:'Changing source topic',articleIds:[raceArticle.id]},owner);await updateRecord('articles',raceArticle.id,{summary:'Changed after read'},raceArticle.revision,owner);
  await assert.rejects(createRecord('projects',{title:'Stale snapshot',topicId:raceTopic.id},owner,{topicProjectGuard:{topicId:raceTopic.id,revision:raceTopic.revision},expectedReferences:[{id:raceTopic.id,kind:'topics',revision:raceTopic.revision},{id:raceArticle.id,kind:'articles',revision:raceArticle.revision}]}),error=>(error as {code:string}).code==='revision_conflict');
  assert.equal((await listRecords('projects',owner)).some(row=>row.data.topicId===raceTopic.id),false);
  const writable=await createAgent(owner,{name:'Writer fixture',scopes:[...scopes,'topics:write']}),writer=await connect(writable.token);
  const needsWrite=await createRecord('topics',{title:'Needs status update',status:'pending'},owner);
  const deniedStatus=await a.callTool({name:'start_topic_project',arguments:{topicId:needsWrite.id,revision:needsWrite.revision,markCreating:true}});assert.equal((deniedStatus.structuredContent as any).code,'insufficient_scope');assert.equal((await listRecords('projects',owner)).some(row=>row.data.topicId===needsWrite.id),false);
  const withStatus=await writer.callTool({name:'start_topic_project',arguments:{topicId:needsWrite.id,revision:needsWrite.revision,markCreating:true}});assert.equal((withStatus.structuredContent as any).topicStatus,'updated');const updatedTopic=await getRecord('topics',needsWrite.id,owner);assert.equal(updatedTopic.data.status,'creating');
  const completed=await updateRecord('topics',needsWrite.id,{status:'completed'},updatedTopic.revision,owner);const continueExisting=await writer.callTool({name:'start_topic_project',arguments:{topicId:completed.id,revision:completed.revision,markCreating:true}});assert.equal((continueExisting.structuredContent as any).reused,true);assert.equal((continueExisting.structuredContent as any).topicStatus,'reused');assert.equal((await getRecord('topics',completed.id,owner)).data.status,'completed');
  const completedNoProject=await createRecord('topics',{title:'Completed without a project',status:'completed'},owner);const preserve=await writer.callTool({name:'start_topic_project',arguments:{topicId:completedNoProject.id,revision:completedNoProject.revision,markCreating:true}});assert.equal((preserve.structuredContent as any).topicStatus,'preserved');assert.equal((await getRecord('topics',completedNoProject.id,owner)).data.status,'completed');
 }finally{await Promise.all(clients.map(client=>client.close()));const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;}
});
