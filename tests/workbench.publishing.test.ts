import {listenFetchFixture} from './helpers/fetch-fixture';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer,type Server} from 'node:http';
import {mkdtempSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {createRecord,getRecord,updateRecord} from '../src/lib/workbench/records';
import {preparePublication,executePublicationTask,inspectPublishingConnector,publicationAction,getPublicationTask} from '../src/lib/workbench/publishing';
import {query} from '../src/lib/db';
import {storeUploadedAsset} from '../src/lib/workbench/assets';
import sharp from 'sharp';
import type {Actor,WBRecord} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});
process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','publishing-test-'));
process.env.WB_MEDIA_DIR=mkdtempSync(join(process.cwd(),'var','publishing-media-test-'));
process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');Object.assign(process.env,{NODE_ENV:'test'});
const actor:Actor={id:'publishing-fixture-owner',type:'owner',name:'Contract fixture',scopes:['*']};
const agent=(id:string,scopes:string[]):Actor=>({id,type:'agent',name:'Contract '+id,scopes:['variants:read','accounts:read','connectors:read',...scopes]});
const denied=(code:string)=>(error:any)=>error?.status===403&&error.code===code;
let server:Server,base='',mode='success',writes=0,bodies:any[]=[],auths:string[]=[];
const listen=async()=>{
  server=createServer(async(req,res)=>{
    auths.push(String(req.headers.authorization||''));
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const bytes=Buffer.concat(chunks);const input=chunks.length&&req.headers['content-type']?.includes('json')?JSON.parse(bytes.toString()):{};
    res.setHeader('Content-Type','application/json');
    if(req.url==='/sse-stall'){res.setHeader('Content-Type','text/event-stream');res.write(': fixture keepalive\n\n');return;}
    if(req.url==='/mcp'){
      if(req.method!=='POST'){res.statusCode=405;res.end('{}');return;}
      const reply=(result:any)=>res.end(JSON.stringify({jsonrpc:'2.0',id:input.id,result}));
      if(input.method==='initialize'){reply({protocolVersion:input.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'reader-fake-publisher',version:'1.0.0'}});return;}
      if(input.method.startsWith('notifications/')){res.statusCode=202;res.end();return;}
      const schemas:Record<string,string[]>={get_me:[],get_post:['post_id'],create_post:['text'],save_draft:['text'],upload_image_from_url:['url','kind'],upload_image_staging:['image_base64','kind'],upload_media:[],create_draft:['title','content','thumb_media_id'],publish_draft:['media_id','confirmed'],create_article_draft:['title','content_state'],publish_article:['article_id']};
      if(input.method==='tools/list'){reply({tools:Object.entries(schemas).map(([name,required])=>({name,inputSchema:{type:'object',properties:Object.fromEntries([...required,...(name==='create_post'?['reply_to_id','media_ids']:[]),...(name==='create_article_draft'?['publish']:[]),...(name==='upload_media'?['media_url','media_base64','media_type']:[])].map(key=>[key,{type:['confirmed','publish'].includes(key)?'boolean':key==='content_state'?'object':key==='media_ids'?'array':'string'}])),required:mode==='required-field'&&name==='create_post'?[...required,'unexpected']:required}}))});return;}
      if(input.method==='tools/call'){
        const name=input.params.name;if(name==='get_me'){reply({content:[{type:'text',text:JSON.stringify({data:{id:'fixture-user',username:'fixture'}})}]});return;}
        if(name==='get_post'){reply({content:[{type:'text',text:JSON.stringify({data:{id:input.params.arguments.post_id,text:'Fixture returned post'}})}]});return;}
        writes++;bodies.push(input.params);
        const failed=mode==='partial'&&name==='create_post'&&writes===2;
        const transferred=input.params.arguments.kind==='thumb'?{media_id:'wechat-cover'}:{url:'https://mmbiz.qpic.cn/fixture/image'};
        const result=failed?{error:'fixture quota rejection',status_code:400}:name==='upload_image_staging'?{transferred:true,wechat:transferred}:name==='upload_image_from_url'?transferred:name==='upload_media'?{media_id:'x-uploaded-image'}:name==='create_post'?{data:{id:String(100+writes)}}:name==='save_draft'?{draft_id:'saved-draft'}:name==='create_draft'?{media_id:'wechat-draft'}:name==='publish_draft'?{publish_id:'wechat-publish-task'}:name==='create_article_draft'?{article_id:'x-article-draft'}:{post_id:'x-article-post',public_url:'https://example.test/article'};
        reply({...(failed?{isError:true}:{}),content:[{type:'text',text:JSON.stringify(result)}]});return;
      }
      reply({});return;
    }
    if(req.url==='/capabilities'){res.end(JSON.stringify({protocol:'reader-publisher-v1',platforms:['wordpress'],actions:['draft','publish']}));return;}
    if(req.url==='/publications/900'&&req.method==='GET'){res.end(JSON.stringify({id:900,status:mode==='still-accepted'?'accepted':'published',url:'https://example.test/posts/900'}));return;}
    if(req.url==='/wp-json/wp/v2/posts/800?context=edit'&&req.method==='GET'){res.end(JSON.stringify({id:800,status:'publish',link:'https://example.test/posts/800'}));return;}
    if(req.url==='/wp-json/wp/v2/users/me?context=edit'){res.end(JSON.stringify({id:71,slug:'fixture',name:'Fixture',capabilities:{edit_posts:true,publish_posts:true}}));return;}
    if(req.url?.startsWith('/wp-json/wp/v2/tags')){res.end(JSON.stringify([{id:8,name:'AI'}]));return;}
    if(req.url?.startsWith('/wp-json/wp/v2/categories')){res.end(JSON.stringify([]));return;}
    if(req.url==='/wp-json/wp/v2/media'&&req.method==='POST'){writes++;bodies.push({mime:req.headers['content-type'],mediaBytes:bytes.length});res.end(JSON.stringify({id:801,source_url:'https://example.test/media.png'}));return;}
    if(req.method==='POST'&&(req.url==='/publications'||req.url==='/wp-json/wp/v2/posts')){
      writes++;bodies.push(input);
      if(mode==='timeout'){setTimeout(()=>{res.end(JSON.stringify({id:900,status:'published'}));},300);return;}
      if(mode==='reject'){res.statusCode=400;res.end(JSON.stringify({error:'fixture rejection'}));return;}
      if(mode==='server-error'){res.statusCode=503;res.end(JSON.stringify({error:'fixture downstream error'}));return;}
      if(mode==='missing-id'){res.end(JSON.stringify({status:'published'}));return;}
      if(req.url.endsWith('/posts'))res.end(JSON.stringify({id:800,status:input.status,link:'https://example.test/posts/800'}));
      else res.end(JSON.stringify({id:900,status:mode==='accepted'?'accepted':input.action==='draft'?'draft':'published',url:'https://example.test/posts/900'}));return;
    }
    res.statusCode=404;res.end('{}');
  });
  await listenFetchFixture(server);base='http://127.0.0.1:'+(server.address() as any).port;
};
async function fixture(platform='wordpress',transport='http',timeoutMs=2000){
  const connector=await createRecord('connectors',{name:'Fake contract '+randomBytes(3).toString('hex'),transport,baseUrl:base+(transport==='mcp'?'/mcp':''),username:'fixture',timeoutMs},actor,{secrets:{apiKey:'contract-test-not-a-real-secret'}});
  const account=await createRecord('accounts',{name:'Fake account',platform,handle:'fixture',connectorId:connector.id},actor);
  const project=await createRecord('projects',{title:'Fixture project'},actor);
  const variant=await createRecord('variants',{projectId:project.id,platform,title:'Fixture article',body:'## Fixture\n\nOriginal body.',tags:['AI']},actor);
  return {connector,account,project,variant};
}
const prepare=(variant:WBRecord,account:WBRecord,action='publish',extra={})=>preparePublication(actor,{variantId:variant.id,revision:variant.revision,accountId:account.id,action,...extra});

test('publication contracts are persistent, idempotent and truthful',async(t)=>{
  await listen();
  try{
    await t.test('HTTP capability validation and duplicate submission reserve one write',async()=>{
      mode='success';writes=0;bodies=[];const {account,variant,connector}=await fixture();
      const [a,b]=await Promise.all([prepare(variant,account),prepare(variant,account)]);assert.equal(a.item.id,b.item.id);assert.equal(writes,1);
      const current=await getRecord('tasks',a.item.id,actor);assert.equal(current.data.status,'published');assert.equal(current.data.remoteId,'900');
      const repeated=await prepare(variant,account);assert.equal(repeated.item.id,a.item.id);assert.equal(writes,1);
      assert.equal(bodies[0].content.body,'## Fixture\n\nOriginal body.');assert.equal(bodies[0].idempotencyKey,a.item.id);
      assert.equal(JSON.stringify(current).includes('contract-test-not-a-real-secret'),false);
      await updateRecord('connectors',connector.id,{name:'Rotated fake connector'},connector.revision,actor);
      await assert.rejects(()=>prepare(variant,account),/幂等/);assert.equal(writes,1);
    });
    await t.test('draft is distinct from publication and accepted is only submitted',async()=>{
      writes=0;mode='success';let {account,variant}=await fixture();let result=await prepare(variant,account,'draft');assert.equal(result.item.data.status,'draft');
      mode='accepted';({account,variant}=await fixture());result=await prepare(variant,account);assert.equal(result.item.data.status,'submitted');assert.equal(writes,2);
    });
    await t.test('definite rejection fails; timeout and 5xx require verification without retry',async()=>{
      for(const scenario of ['reject','timeout','server-error','missing-id']){
        writes=0;mode=scenario;const {account,variant}=await fixture('wordpress','http',scenario==='timeout'?80:2000);
        const result=await prepare(variant,account);assert.equal(result.item.data.status,scenario==='reject'?'failed':'uncertain');assert.equal(writes,1);
        const retry=await executePublicationTask(result.item.id,actor);assert.equal(retry.item.id,result.item.id);assert.equal(writes,1);
      }
    });
    await t.test('schedule freezes the old revision and waits for due time',async()=>{
      mode='success';writes=0;const {account,variant}=await fixture();const scheduled=await prepare(variant,account,'schedule',{scheduledAt:new Date(Date.now()+3600000).toISOString()});assert.equal(scheduled.item.data.status,'scheduled');assert.equal(writes,0);
      await updateRecord('variants',variant.id,{body:'Edited after scheduling.'},variant.revision,actor);
      await executePublicationTask(scheduled.item.id,actor);assert.equal(writes,0);
      await query("UPDATE wb_records SET data=jsonb_set(data,'{scheduledAt}',$2::jsonb) WHERE id=$1",[scheduled.item.id,JSON.stringify(new Date(Date.now()-1000).toISOString())]);
      const done=await executePublicationTask(scheduled.item.id,actor);assert.equal(done.item.data.status,'published');assert.equal(bodies.at(-1).content.body,'## Fixture\n\nOriginal body.');
    });
    await t.test('WordPress uses server-only application password and real draft response',async()=>{
      mode='success';writes=0;const {account,variant}=await fixture('wordpress','wordpress');const result=await prepare(variant,account,'draft');assert.equal(result.item.data.status,'draft');assert.equal(result.item.data.remoteId,'800');assert.equal(bodies.at(-1).tags[0],8);assert.match(bodies.at(-1).content,/<h2>Fixture<\/h2>/);assert.ok(auths.some(x=>x.startsWith('Basic ')));
    });
    await t.test('manual tasks make no remote writes; mismatched accounts and stale revision reject',async()=>{
      mode='success';writes=0;const {account,variant}=await fixture();const manual=await prepare(variant,account,'manual');assert.equal(manual.item.data.status,'manual');assert.equal(writes,0);
      const other=await createRecord('accounts',{name:'Other platform',platform:'wechat'},actor);await assert.rejects(()=>prepare(variant,other),/平台/);
      await assert.rejects(()=>preparePublication(actor,{variantId:variant.id,revision:99,accountId:account.id,action:'publish'}),/修订/);
      await assert.rejects(()=>preparePublication(agent('fixture-agent',['*']),{variantId:variant.id,revision:variant.revision,accountId:account.id,action:'publish'}),denied('agent_publication_policy'));
    });
    await t.test('Agent draft permission is independent of generic task writes and preserves actor audit',async()=>{
      mode='success';writes=0;const {account,variant}=await fixture(),draftAgent=agent('fixture-draft-agent',['publish:draft']),scopes=[...draftAgent.scopes];
      const body={variantId:variant.id,revision:variant.revision,accountId:account.id};
      const manual=await preparePublication(draftAgent,{...body,action:'manual'});assert.equal(manual.item.data.status,'manual');assert.equal(writes,0);
      const drafted=await preparePublication(draftAgent,{...body,action:'draft'});assert.equal(drafted.item.data.status,'draft');assert.equal(writes,1);
      assert.equal(drafted.item.data.createdById,draftAgent.id);assert.equal(drafted.item.data.createdByType,'agent');assert.equal(drafted.item.data._publicationPreparedBy,draftAgent.id);
      const audit=(await query('SELECT actor_id,actor_type FROM wb_audit WHERE resource_id=$1 AND action=$2',[drafted.item.id,'record.created'])).rows[0];assert.equal(audit.actor_id,draftAgent.id);assert.equal(audit.actor_type,'agent');
      assert.deepEqual(draftAgent.scopes,scopes);assert.equal(JSON.stringify(drafted).includes('contract-test-not-a-real-secret'),false);
      await assert.rejects(()=>preparePublication(draftAgent,{...body,action:'publish'}),denied('insufficient_scope'));
      await assert.rejects(()=>preparePublication(draftAgent,{...body,action:'schedule',scheduledAt:new Date(Date.now()+3600000).toISOString()}),denied('insufficient_scope'));
      await assert.rejects(()=>getPublicationTask(draftAgent,manual.item.id),denied('insufficient_scope'));
      const reader=agent('fixture-read-agent',['publish:read']);assert.equal((await getPublicationTask(reader,manual.item.id)).id,manual.item.id);
      assert.equal((await publicationAction(reader,{taskId:manual.item.id,action:'get'})).item.id,manual.item.id);
      const checked=await publicationAction(reader,{taskId:drafted.item.id,action:'check-result'});assert.equal(checked.item.data.status,'published');assert.equal(writes,1);
      await assert.rejects(()=>publicationAction(reader,{taskId:manual.item.id,action:'cancel'}),denied('insufficient_scope'));
      await assert.rejects(()=>publicationAction(draftAgent,{taskId:manual.item.id,action:'manual-result',resultUrl:'https://example.test/manual',businessDate:'2026-10-28'}),denied('owner_required'));
      const cancelled=await publicationAction(draftAgent,{taskId:manual.item.id,action:'cancel'});assert.equal(cancelled.item.data.status,'cancelled');assert.equal(writes,1);
    });
    await t.test('generic task scope and missing ordinary reads never grant Agent publication access',async()=>{
      mode='success';writes=0;const {account,variant}=await fixture(),body={variantId:variant.id,revision:variant.revision,accountId:account.id,action:'draft'};
      await assert.rejects(()=>preparePublication(agent('task-writer',['tasks:read','tasks:write']),body),denied('insufficient_scope'));
      for(const missing of ['variants:read','accounts:read','connectors:read']){
        const scoped=agent('missing-'+missing,['publish:draft']);scoped.scopes=scoped.scopes.filter(scope=>scope!==missing);
        await assert.rejects(()=>preparePublication(scoped,body),(error:any)=>denied('insufficient_scope')(error)&&error.details?.required===missing);
      }
      const pending=await prepare(variant,account,'schedule',{scheduledAt:new Date(Date.now()+3600000).toISOString()});
      await assert.rejects(()=>executePublicationTask(pending.item.id,agent('task-executor',['tasks:write'])),denied('insufficient_scope'));assert.equal(writes,0);
      await assert.rejects(()=>getPublicationTask(agent('task-reader',['tasks:read']),pending.item.id),denied('insufficient_scope'));
    });
    await t.test('Agent public publishing requires explicit Owner policy and returns real outcomes',async()=>{
      mode='success';writes=0;const publisher=agent('fixture-public-agent',['publish:execute','publish:read']);
      for(const policy of [undefined,'manual','draft_only','deny','true']){
        let {account,variant}=await fixture();if(policy!==undefined)account=await updateRecord('accounts',account.id,{agentPublishPolicy:policy},account.revision,actor);
        const before=(await query("SELECT COUNT(*)::int AS count FROM wb_records WHERE kind='tasks'")).rows[0].count;
        await assert.rejects(()=>preparePublication(publisher,{variantId:variant.id,revision:variant.revision,accountId:account.id,action:'publish'}),denied('agent_publication_policy'));
        assert.equal((await query("SELECT COUNT(*)::int AS count FROM wb_records WHERE kind='tasks'")).rows[0].count,before);
      }
      assert.equal(writes,0);let {account,variant}=await fixture();account=await updateRecord('accounts',account.id,{agentPublishPolicy:'allow'},account.revision,actor);
      mode='accepted';let result=await preparePublication(publisher,{variantId:variant.id,revision:variant.revision,accountId:account.id,action:'publish'});assert.equal(result.item.data.status,'submitted');assert.equal(result.item.data.remoteId,'900');assert.equal(result.item.data.requiresVerification,true);
      mode='success';result=await publicationAction(publisher,{taskId:result.item.id,action:'check-result'});assert.equal(result.item.data.status,'published');assert.equal(writes,1);
      assert.equal(result.item.data._publicationPreparedBy,publisher.id);assert.equal((result.item.data._publicationAuthorization as any).scope,'publish:execute');
    });
    await t.test('Worker respects frozen Agent approval and current account policy revocation',async()=>{
      mode='success';writes=0;const publisher=agent('fixture-scheduler',['publish:execute']);
      for(const revoke of [false,true]){
        let {account,variant}=await fixture();account=await updateRecord('accounts',account.id,{agentPublishPolicy:'allow'},account.revision,actor);
        let result=await preparePublication(publisher,{variantId:variant.id,revision:variant.revision,accountId:account.id,action:'schedule',scheduledAt:new Date(Date.now()+3600000).toISOString()});assert.equal(result.item.data.status,'scheduled');
        if(revoke)account=await updateRecord('accounts',account.id,{agentPublishPolicy:'draft_only'},account.revision,actor);
        await query("UPDATE wb_records SET data=jsonb_set(data,'{scheduledAt}',$2::jsonb) WHERE id=$1",[result.item.id,JSON.stringify(new Date(Date.now()-1000).toISOString())]);
        result=await executePublicationTask(result.item.id,actor);assert.equal(result.item.data.status,revoke?'failed':'published');assert.equal(writes,1);
        assert.equal(result.item.data.createdById,publisher.id);if(revoke)assert.match(String(result.item.data.message),/所有者.*策略/);
      }
    });
    await t.test('Agent cannot execute, cancel or retry another requester task',async()=>{
      mode='success';writes=0;let {account,variant}=await fixture();account=await updateRecord('accounts',account.id,{agentPublishPolicy:'allow'},account.revision,actor);
      const scheduled=await prepare(variant,account,'schedule',{scheduledAt:new Date(Date.now()+3600000).toISOString()}),other=agent('other-publisher',['publish:execute','publish:draft','publish:read']);
      await assert.rejects(()=>executePublicationTask(scheduled.item.id,other),denied('publication_actor_mismatch'));
      for(const action of ['cancel','retry'])await assert.rejects(()=>publicationAction(other,{taskId:scheduled.item.id,action}),denied('publication_actor_mismatch'));
      assert.equal((await getPublicationTask(other,scheduled.item.id)).data.status,'scheduled');assert.equal(writes,0);
    });
    await t.test('same publication across Owner and Agents has one persistent identity and one write',async()=>{
      mode='success';writes=0;let {account,variant}=await fixture();account=await updateRecord('accounts',account.id,{agentPublishPolicy:'allow'},account.revision,actor);
      const body={variantId:variant.id,revision:variant.revision,accountId:account.id,action:'publish'},first=agent('duplicate-a',['publish:execute']),second=agent('duplicate-b',['publish:execute']);
      const results=await Promise.all([preparePublication(first,body),preparePublication(second,body),preparePublication(actor,body)]);assert.equal(new Set(results.map(result=>result.item.id)).size,1);assert.equal(writes,1);
      const item=await getRecord('tasks',results[0].item.id,actor);assert.equal(item.data.status,'published');assert.ok([first.id,second.id,actor.id].includes(String(item.data.createdById)));
    });
    await t.test('Agent safe retry rechecks policy; explicit Owner retry records approval',async()=>{
      mode='reject';writes=0;let {account,variant}=await fixture();account=await updateRecord('accounts',account.id,{agentPublishPolicy:'allow'},account.revision,actor);
      const publisher=agent('retry-publisher',['publish:execute']),body={variantId:variant.id,revision:variant.revision,accountId:account.id,action:'publish'};
      let result=await preparePublication(publisher,body);assert.equal(result.item.data.status,'failed');account=await updateRecord('accounts',account.id,{agentPublishPolicy:'manual'},account.revision,actor);
      await assert.rejects(()=>publicationAction(publisher,{taskId:result.item.id,action:'retry'}),denied('agent_publication_policy'));assert.equal(writes,1);
      mode='success';result=await publicationAction(actor,{taskId:result.item.id,action:'retry'});assert.equal(result.item.data.status,'published');assert.equal(writes,2);assert.equal(result.item.data.createdById,publisher.id);assert.equal((result.item.data._publicationOwnerApproval as any).actorId,actor.id);
    });
    await t.test('MCP discovery maps official arguments and keeps partial thread outcomes',async()=>{
      mode='success';writes=0;bodies=[];let {account,variant}=await fixture('x_post','mcp');
      let result=await prepare(variant,account);assert.equal(result.item.data.status,'published');assert.equal(result.item.data.remoteId,'101');assert.equal(bodies[0].arguments.text,variant.data.body);
      mode='partial';writes=0;bodies=[];({account,variant}=await fixture('x_thread','mcp'));variant=await updateRecord('variants',variant.id,{body:'First post\n\n---\n\nSecond post\n\n---\n\nThird post'},variant.revision,actor);
      result=await prepare(variant,account);assert.equal(result.item.data.status,'failed');assert.equal((result.item.data.partialResults as any[]).length,1);assert.equal(writes,2);assert.equal(bodies[1].arguments.reply_to_id,'101');
      await executePublicationTask(result.item.id,actor);assert.equal(writes,2);
    });
    await t.test('MCP WeChat acceptance is submitted and X Article uses converted content_state',async()=>{
      mode='success';writes=0;bodies=[];let {account,variant}=await fixture('wechat','mcp');variant=await updateRecord('variants',variant.id,{cover:'already-uploaded-thumb'},variant.revision,actor);
      let result=await prepare(variant,account);assert.equal(result.item.data.status,'submitted');assert.equal(result.item.data.remoteDraftId,'wechat-draft');assert.equal(result.item.data.remoteId,'wechat-publish-task');assert.match(bodies[0].arguments.content,/<h2/);assert.equal(bodies[1].arguments.confirmed,true);
      writes=0;bodies=[];({account,variant}=await fixture('x_article','mcp'));result=await prepare(variant,account,'draft');assert.equal(result.item.data.status,'draft');assert.ok(bodies[0].arguments.content_state.blocks.length);assert.equal(bodies[0].arguments.publish,false);
    });
    await t.test('MCP refuses missing media, unknown required fields, and wrong connected account',async()=>{
      mode='success';writes=0;let {account,variant}=await fixture('wechat','mcp');let result=await prepare(variant,account);assert.equal(result.item.data.status,'failed');assert.equal(writes,0);
      mode='required-field';({account,variant}=await fixture('x_post','mcp'));result=await prepare(variant,account);assert.equal(result.item.data.status,'failed');assert.equal(writes,0);
      mode='success';({account,variant}=await fixture('x_post','mcp'));account=await updateRecord('accounts',account.id,{handle:'different-account'},account.revision,actor);result=await prepare(variant,account);assert.equal(result.item.data.status,'failed');assert.equal(writes,0);
    });
    await t.test('MCP media stages persist uploaded identifiers and rewrite platform image references',async()=>{
      mode='success';writes=0;bodies=[];let {account,variant}=await fixture('wechat','mcp');variant=await updateRecord('variants',variant.id,{cover:'https://example.test/cover.png',body:'正文\n\n![原始图片](https://example.test/image.png)'},variant.revision,actor);
      let result=await prepare(variant,account,'draft');assert.equal(result.item.data.status,'draft');assert.equal(writes,3);assert.equal(Object.keys(result.item.data.uploads as object).length,2);assert.equal(bodies[2].arguments.thumb_media_id,'wechat-cover');assert.match(bodies[2].arguments.content,/mmbiz\.qpic\.cn/);assert.doesNotMatch(bodies[2].arguments.content,/example\.test\/image/);
      writes=0;bodies=[];({account,variant}=await fixture('x_article','mcp'));variant=await updateRecord('variants',variant.id,{body:'![图片](https://example.test/image.png)'},variant.revision,actor);result=await prepare(variant,account,'draft');assert.equal(result.item.data.status,'draft');assert.equal(writes,2);assert.equal(bodies[1].arguments.content_state.entities[0].value.data.media_items[0].media_id,'x-uploaded-image');
    });
    await t.test('connector inspection is read-only and returns discovered capabilities without secrets',async()=>{
      mode='success';writes=0;const {connector}=await fixture('x_post','mcp');const mcp=await inspectPublishingConnector(actor,connector.id);assert.ok(mcp.tools.includes('create_post'));assert.equal(mcp.identity.username,'fixture');assert.equal(writes,0);assert.equal(JSON.stringify(mcp).includes('contract-test-not-a-real-secret'),false);
      const wordpress=await fixture('wordpress','wordpress');const wp=await inspectPublishingConnector(actor,wordpress.connector.id);assert.equal(wp.identity.id,'71');assert.ok(wp.capabilities?.actions.includes('publish'));assert.equal(writes,0);
      const stalled=await fixture('x_post','mcp',80);await updateRecord('connectors',stalled.connector.id,{baseUrl:base+'/sse-stall',protocol:'sse'},stalled.connector.revision,actor);const started=Date.now();await assert.rejects(()=>inspectPublishingConnector(actor,stalled.connector.id),/初始化或工具发现失败/);assert.ok(Date.now()-started<2000);assert.equal(writes,0);
    });
    await t.test('private originals are uploaded from server bytes without exposing cookie URLs',async()=>{
      const bytes=await sharp({create:{width:3,height:2,channels:3,background:'#002fa7'}}).png().toBuffer();
      const asset=await storeUploadedAsset(new Request('http://127.0.0.1/api/workbench/assets',{method:'POST',headers:{'content-type':'image/png','x-file-name':'fixture.png'},body:new Uint8Array(bytes)}),actor),reference=String(asset.data.url);
      mode='success';writes=0;bodies=[];let {account,variant}=await fixture('wechat','mcp');variant=await updateRecord('variants',variant.id,{cover:reference,body:`![Private original](${reference})`},variant.revision,actor);
      let result=await prepare(variant,account,'draft');assert.equal(result.item.data.status,'draft');assert.equal(writes,3);assert.equal(bodies[0].name,'upload_image_staging');assert.equal(bodies[0].arguments.image_base64,bytes.toString('base64'));assert.equal(bodies[0].arguments.source_url,undefined);assert.doesNotMatch(bodies[2].arguments.content,/\/api\/workbench\/assets/);assert.equal(JSON.stringify(result.item).includes(bytes.toString('base64')),false);
      writes=0;bodies=[];({account,variant}=await fixture('x_article','mcp'));variant=await updateRecord('variants',variant.id,{body:`![Private original](${reference})`},variant.revision,actor);result=await prepare(variant,account,'draft');assert.equal(result.item.data.status,'draft');assert.equal(bodies[0].arguments.media_base64,bytes.toString('base64'));assert.equal(bodies[0].arguments.media_url,undefined);
      writes=0;bodies=[];({account,variant}=await fixture('wordpress','wordpress'));variant=await updateRecord('variants',variant.id,{cover:reference,body:`![Private original](${reference})`},variant.revision,actor);result=await prepare(variant,account,'draft');assert.equal(result.item.data.status,'draft');assert.equal(writes,2);assert.equal(bodies[0].mediaBytes,bytes.length);assert.equal(bodies[1].featured_media,801);assert.match(bodies[1].content,/example\.test\/media\.png/);assert.doesNotMatch(bodies[1].content,/\/api\/workbench\/assets/);
      writes=0;bodies=[];({account,variant}=await fixture('x_post','mcp'));variant=await updateRecord('variants',variant.id,{mediaAssets:[reference]},variant.revision,actor);result=await prepare(variant,account);assert.equal(result.item.data.status,'published');assert.equal(writes,2);assert.equal(bodies[0].arguments.media_base64,bytes.toString('base64'));assert.deepEqual(bodies[1].arguments.media_ids,['x-uploaded-image']);
    });
    await t.test('cancel, manual outcome and readonly verification preserve publication semantics',async()=>{
      mode='success';writes=0;let {account,variant}=await fixture();let result=await prepare(variant,account,'schedule',{scheduledAt:new Date(Date.now()+3600000).toISOString()});result=await publicationAction(actor,{taskId:result.item.id,action:'cancel',revision:result.item.revision});assert.equal(result.item.data.status,'cancelled');await executePublicationTask(result.item.id,actor);assert.equal(writes,0);
      ({account,variant}=await fixture());result=await prepare(variant,account,'manual');result=await publicationAction(actor,{taskId:result.item.id,action:'manual-result',resultUrl:'https://example.test/manual',businessDate:'2026-10-28'});assert.equal(result.item.data.status,'published');assert.equal(result.item.data.source,'manual');assert.equal(result.item.data.verificationSource,'manual');assert.equal(writes,0);
      mode='accepted';({account,variant}=await fixture());result=await prepare(variant,account);assert.equal(result.item.data.status,'submitted');const before=writes;mode='success';result=await publicationAction(actor,{taskId:result.item.id,action:'check-result'});assert.equal(result.item.data.status,'published');assert.equal(result.item.data.verificationSource,'platform');assert.equal(writes,before);
      ({account,variant}=await fixture('wordpress','wordpress'));result=await prepare(variant,account,'draft');const wpBefore=writes;result=await publicationAction(actor,{taskId:result.item.id,action:'check-result'});assert.equal(result.item.data.status,'published');assert.equal(writes,wpBefore);
      ({account,variant}=await fixture('wechat','mcp'));variant=await updateRecord('variants',variant.id,{cover:'existing-thumb'},variant.revision,actor);result=await prepare(variant,account);const wcBefore=writes;result=await publicationAction(actor,{taskId:result.item.id,action:'check-result'});assert.equal(result.item.data.status,'submitted');assert.equal(writes,wcBefore);
    });
    await t.test('only explicit rejection without successful or unknown writes can retry',async()=>{
      mode='reject';writes=0;let {account,variant}=await fixture();let result=await prepare(variant,account);assert.equal(result.item.data.remoteWriteOutcome,'rejected');mode='success';result=await publicationAction(actor,{taskId:result.item.id,action:'retry'});assert.equal(result.item.data.status,'published');assert.equal(writes,2);
      mode='timeout';({account,variant}=await fixture('wordpress','http',80));result=await prepare(variant,account);const timedWrites=writes;await assert.rejects(()=>publicationAction(actor,{taskId:result.item.id,action:'retry'}),/不能直接重试/);assert.equal(writes,timedWrites);
      mode='accepted';({account,variant}=await fixture());result=await prepare(variant,account);await assert.rejects(()=>publicationAction(actor,{taskId:result.item.id,action:'retry'}),/不能直接重试/);
      mode='partial';writes=0;({account,variant}=await fixture('x_thread','mcp'));variant=await updateRecord('variants',variant.id,{body:'One\n\n---\n\nTwo'},variant.revision,actor);result=await prepare(variant,account);assert.equal((result.item.data.partialResults as any[]).length,1);await assert.rejects(()=>publicationAction(actor,{taskId:result.item.id,action:'retry'}),/不能直接重试/);mode='success';result=await publicationAction(actor,{taskId:result.item.id,action:'check-result'});assert.equal(result.item.data.status,'failed');assert.equal((result.item.data.partialChecks as any[]).length,1);assert.equal(writes,2);
    });
  }finally{
    await new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections();});
    const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};await (await state.readerEmbedded)?.close();state.readerEmbedded=undefined;
  }
});
