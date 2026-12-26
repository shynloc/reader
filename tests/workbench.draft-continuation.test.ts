import {listenFetchFixture} from './helpers/fetch-fixture';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {createAgent} from '../src/lib/workbench/auth';
import {handleWorkbenchMcp} from '../src/lib/workbench/mcp';
import {createRecord,getRecord,updateRecord} from '../src/lib/workbench/records';
import {preparePublication,publicationAction} from '../src/lib/workbench/publishing';
import type {Actor,WBRecord} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-native-draft-test-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');Object.assign(process.env,{NODE_ENV:'test'});
const owner:Actor={id:'native-draft-owner',name:'Native draft fixture',type:'owner',scopes:['*']};
const agent=(id:string):Actor=>({id,name:'Fixture '+id,type:'agent',scopes:['variants:read','accounts:read','connectors:read','publish:read','publish:draft','publish:execute']});
const isCode=(code:string)=>(error:unknown)=>(error as {code:string}).code===code;
type Fixture={connector:WBRecord;account:WBRecord;variant:WBRecord};

test('native platform drafts continue without recreating content and retain one public identity',async(t)=>{
  const calls:{name:string;args:any}[]=[],posts:{path:string;body:any}[]=[],wp=new Map<string,any>();let mode='normal',serial=0,failReadbacks=0;
  const timers=new Set<ReturnType<typeof setTimeout>>();
  const server=http.createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const bytes=Buffer.concat(chunks),body=bytes.length?JSON.parse(bytes.toString()):null,path=req.url||'';res.setHeader('Content-Type','application/json');
    if(path==='/mcp'){
      if(req.method!=='POST'){res.statusCode=405;res.end('{}');return;}
      const reply=(value:any)=>res.end(JSON.stringify({jsonrpc:'2.0',id:body.id,result:value}));
      if(body.method==='initialize'){reply({protocolVersion:body.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'native-draft-fixture',version:'1'}});return;}
      if(body.method.startsWith('notifications/')){res.statusCode=202;res.end();return;}
      const tools:Record<string,string[]>={get_me:[],create_draft:['title','content','thumb_media_id'],publish_draft:['media_id','confirmed'],create_article_draft:['title','content_state'],publish_article:['article_id'],save_draft:['text'],create_post:['text']};
      if(body.method==='tools/list'){reply({tools:Object.entries(tools).filter(([name])=>mode!=='missing-publish'||name!=='publish_draft').map(([name,required])=>({name,inputSchema:{type:'object',properties:Object.fromEntries(required.map(key=>[key,{type:key==='confirmed'?'boolean':key==='content_state'?'object':'string'}])),required}}))});return;}
      if(body.method==='tools/call'){
        const name=body.params.name,args=body.params.arguments;if(name==='get_me'){reply({content:[{type:'text',text:JSON.stringify({data:{id:'fixture-account',username:'fixture'}})}]});return;}
        calls.push({name,args});let result:any;
        if(name==='create_draft')result={media_id:'wechat-native-'+(++serial)};else if(name==='create_article_draft')result={article_id:'x-native-'+(++serial)};else if(name==='save_draft')result={draft_id:'local-native-'+(++serial)};else if(name==='publish_draft')result={publish_id:'wechat-submitted-'+args.media_id};else if(name==='publish_article')result=mode==='article-accepted'?{article_id:args.article_id}:{post_id:'x-public-'+args.article_id,url:'https://example.test/'+args.article_id};else result={post_id:'fixture-post'};
        if(mode==='reject-publish'&&name==='publish_draft'){reply({isError:true,content:[{type:'text',text:JSON.stringify({error:'Fixture rejected',status_code:400})}]});return;}
        if(mode==='timeout-publish'&&['publish_draft','publish_article'].includes(name)){const timer=setTimeout(()=>{timers.delete(timer);reply({content:[{type:'text',text:JSON.stringify(result)}]});},900);timers.add(timer);return;}
        reply({content:[{type:'text',text:JSON.stringify(result)}]});return;
      }
    }
    if(path==='/wp-json/wp/v2/users/me?context=edit'){res.end(JSON.stringify({id:1,slug:'fixture',capabilities:{edit_posts:true,publish_posts:true}}));return;}
    const match=/^\/wp-json\/wp\/v2\/posts\/(\d+)(?:\?context=edit)?$/.exec(path);
    const returned=(id:string)=>{const data=wp.get(id);return {id:Number(id),status:data.status,title:{raw:data.title},content:{raw:data.content},excerpt:{raw:data.excerpt||''},slug:data.slug||'fixture-'+id,featured_media:data.featured_media||0,tags:data.tags||[],categories:data.categories||[],link:'https://example.test/wp/'+id};};
    if(match&&req.method==='GET'){
      if(failReadbacks){failReadbacks--;res.statusCode=503;res.end('{}');return;}res.end(JSON.stringify(returned(match[1])));return;
    }
    if(req.method==='POST'&&(path==='/wp-json/wp/v2/posts'||match)){
      posts.push({path,body});const id=match?match[1]:String(++serial);wp.set(id,{...(wp.get(id)||{}),...body});
      if(mode==='wp-fail-readback'&&match)failReadbacks=1;
      if(mode==='wp-timeout'){const timer=setTimeout(()=>{timers.delete(timer);res.end(JSON.stringify(returned(id)));},900);timers.add(timer);return;}
      res.end(JSON.stringify(returned(id)));return;
    }
    if(path==='/capabilities'){res.end(JSON.stringify({protocol:'reader-publisher-v1',platforms:['wordpress'],actions:['draft','publish']}));return;}
    if(path==='/publications'&&req.method==='POST'){posts.push({path,body});res.end(JSON.stringify({id:'generic-'+(++serial),status:'draft'}));return;}
    res.statusCode=404;res.end('{}');
  });await listenFetchFixture(server);const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
  const fixture=async(platform='wechat',transport='mcp',timeoutMs=2000):Promise<Fixture>=>{
    const connector=await createRecord('connectors',{name:'Native fixture connector',baseUrl:base+(transport==='mcp'?'/mcp':''),transport,username:'fixture',timeoutMs,apiKey:'fixture-native-key'},owner),account=await createRecord('accounts',{name:'Native fixture account',platform,handle:'fixture',connectorId:connector.id},owner),project=await createRecord('projects',{title:'Native fixture project'},owner);
    const variant=await createRecord('variants',{title:'Native fixture title',body:'## Fixture\n\nOriginal native content.',platform,projectId:project.id,cover:platform==='wechat'?'existing-cover-id':''},owner);return {connector,account,variant};
  };
  const make=(f:Fixture,action='draft',extra:Record<string,unknown>={},actor=owner)=>preparePublication(actor,{variantId:f.variant.id,revision:f.variant.revision,accountId:f.account.id,action,...extra});
  const count=(name:string)=>calls.filter(call=>call.name===name).length;
  try{
    await t.test('WeChat uses original media_id exactly once despite new revision and another authorized requester',async()=>{
      const f=await fixture();f.account=await updateRecord('accounts',f.account.id,{agentPublishPolicy:'allow'},f.account.revision,owner);const reporter=agent('draft-owner-agent');const source=(await make(f,'draft',{},reporter)).item,original=structuredClone(source.data.snapshot),created=count('create_draft'),published=count('publish_draft');
      const concurrent=await Promise.all([make(f,'publish',{fromDraftTaskId:source.id}),make(f,'publish',{fromDraftTaskId:source.id},reporter)]);assert.equal(concurrent[0].item.id,concurrent[1].item.id);const continued={item:await getRecord('tasks',concurrent[0].item.id,owner)};assert.equal(continued.item.data.status,'submitted');assert.equal(count('create_draft'),created);assert.equal(count('publish_draft'),published+1);assert.equal(calls.filter(call=>call.name==='publish_draft').at(-1)!.args.media_id,source.data.remoteDraftId);
      f.variant=await updateRecord('variants',f.variant.id,{status:'reviewed'},f.variant.revision,owner);const again=await make(f,'publish',{fromDraftTaskId:source.id},reporter);assert.equal(again.item.id,continued.item.id);assert.equal(count('publish_draft'),published+1);assert.deepEqual((await getRecord('tasks',source.id,owner)).data.snapshot,original);
    });
    await t.test('changed content, wrong targets, revoked policy and cross-Agent ownership cannot continue',async()=>{
      const f=await fixture();const creator=agent('owned-draft-agent');const source=(await make(f,'draft',{},creator)).item,before=count('publish_draft');
      await assert.rejects(()=>make(f,'publish',{fromDraftTaskId:source.id},creator),isCode('agent_publication_policy'));f.account=await updateRecord('accounts',f.account.id,{agentPublishPolicy:'allow'},f.account.revision,owner);
      await assert.rejects(()=>make(f,'publish',{fromDraftTaskId:source.id},agent('other-draft-agent')),isCode('publication_actor_mismatch'));
      f.variant=await updateRecord('variants',f.variant.id,{body:'Changed source content.'},f.variant.revision,owner);await assert.rejects(()=>make(f,'publish',{fromDraftTaskId:source.id}),isCode('draft_content_changed'));
      const wrong=await createRecord('accounts',{name:'Wrong target',platform:'wechat',handle:'fixture',connectorId:f.connector.id},owner);await assert.rejects(()=>make({...f,account:wrong},'publish',{fromDraftTaskId:source.id}),isCode('draft_target_mismatch'));assert.equal(count('publish_draft'),before);
      f.connector=await updateRecord('connectors',f.connector.id,{baseUrl:base+'/different-target'},f.connector.revision,owner);await assert.rejects(()=>make(f,'publish',{fromDraftTaskId:source.id}),isCode('draft_target_mismatch'));
    });
    await t.test('X Article calls publish_article with existing draft ID and never create_article_draft again',async()=>{
      const f=await fixture('x_article'),source=(await make(f)).item,created=count('create_article_draft'),published=count('publish_article');const result=await make(f,'publish',{fromDraftTaskId:source.id});assert.equal(result.item.data.status,'published');assert.equal(count('create_article_draft'),created);assert.equal(count('publish_article'),published+1);assert.equal(calls.filter(call=>call.name==='publish_article').at(-1)!.args.article_id,source.data.remoteDraftId);
      const duplicate=await Promise.all([make(f,'publish',{fromDraftTaskId:source.id}),make(f,'publish',{fromDraftTaskId:source.id})]);assert.ok(duplicate.every(item=>item.item.id===result.item.id));assert.equal(count('publish_article'),published+1);
    });
    await t.test('X article acceptance without a public post ID remains submitted rather than guessed published',async()=>{
      const f=await fixture('x_article'),source=(await make(f)).item;mode='article-accepted';const result=await make(f,'publish',{fromDraftTaskId:source.id});mode='normal';assert.equal(result.item.data.status,'submitted');assert.equal(result.item.data.remoteKind,'article');assert.equal(result.item.data.remoteId,source.data.remoteDraftId);assert.equal(result.item.data.requiresVerification,true);
    });
    await t.test('local X drafts, generic HTTP drafts and missing continuation tools report real capability limits',async()=>{
      for(const [platform,transport]of [['x_post','mcp'],['wordpress','http']]){const f=await fixture(platform,transport),source=(await make(f)).item;assert.equal((source.data.draftCapabilities as {canPublish?:boolean}|undefined)?.canPublish,false);await assert.rejects(()=>make(f,'publish',{fromDraftTaskId:source.id}),error=>['draft_remote_id_missing','draft_continuation_unsupported'].includes((error as {code:string}).code));}
      const f=await fixture(),source=(await make(f)).item;mode='missing-publish';await assert.rejects(()=>make(f,'publish',{fromDraftTaskId:source.id}),isCode('unsupported_capability'));mode='normal';
    });
    await t.test('WordPress updates the same draft with a new frozen task and publishes that original ID once',async()=>{
      const f=await fixture('wordpress','wordpress'),source=(await make(f)).item,original=structuredClone(source.data.snapshot),id=String(source.data.remoteId),created=posts.filter(post=>post.path==='/wp-json/wp/v2/posts').length;
      f.variant=await updateRecord('variants',f.variant.id,{body:'## Updated\n\nThe new native draft body.'},f.variant.revision,owner);await assert.rejects(()=>make(f,'publish',{fromDraftTaskId:source.id}),isCode('draft_content_changed'));
      const updated=(await make(f,'update-draft',{fromDraftTaskId:source.id})).item;assert.equal(updated.data.status,'draft');assert.equal(updated.data.remoteId,id);assert.equal(wp.get(id).status,'draft');assert.match(wp.get(id).content,/new native draft body/);assert.deepEqual((await getRecord('tasks',source.id,owner)).data.snapshot,original);assert.equal((await getRecord('tasks',source.id,owner)).data.supersededByDraftTaskId,updated.id);
      assert.equal((await make(f,'update-draft',{fromDraftTaskId:source.id})).item.id,updated.id);const published=(await make(f,'publish',{fromDraftTaskId:updated.id})).item;assert.equal(published.data.status,'published');assert.equal(wp.get(id).status,'publish');assert.equal(posts.filter(post=>post.path==='/wp-json/wp/v2/posts').length,created);assert.ok(posts.filter(post=>post.path==='/wp-json/wp/v2/posts/'+id).some(post=>post.body.status==='publish'&&Object.keys(post.body).length===1));
      f.variant=await updateRecord('variants',f.variant.id,{status:'done'},f.variant.revision,owner);assert.equal((await make(f,'publish',{fromDraftTaskId:updated.id})).item.id,published.id);await assert.rejects(()=>make(f,'update-draft',{fromDraftTaskId:updated.id}),isCode('draft_publication_exists'));
    });
    await t.test('WordPress detects platform-side edits before publishing and explicit update restores the chosen snapshot',async()=>{
      const f=await fixture('wordpress','wordpress'),source=(await make(f)).item,id=String(source.data.remoteId),before=posts.length;wp.get(id).content='Edited outside workbench';await assert.rejects(()=>make(f,'publish',{fromDraftTaskId:source.id}),isCode('draft_remote_content_changed'));assert.equal(posts.length,before);
      const updated=(await make(f,'update-draft',{fromDraftTaskId:source.id})).item;assert.equal(updated.data.remoteId,id);assert.match(wp.get(id).content,/Original native content/);assert.equal((await make(f,'publish',{fromDraftTaskId:updated.id})).item.data.status,'published');
    });
    await t.test('ambiguous native publish timeout remains uncertain and repeated preparation cannot send again',async()=>{
      const f=await fixture('wechat','mcp',350),source=(await make(f)).item,before=count('publish_draft');mode='timeout-publish';const result=await make(f,'publish',{fromDraftTaskId:source.id});assert.equal(result.item.data.status,'uncertain');assert.equal(result.item.data.requiresVerification,true);assert.equal(count('publish_draft'),before+1);
      mode='normal';assert.equal((await make(f,'publish',{fromDraftTaskId:source.id})).item.id,result.item.id);await assert.rejects(()=>publicationAction(owner,{taskId:result.item.id,action:'retry'}),isCode('unsafe_retry'));assert.equal(count('publish_draft'),before+1);
    });
    await t.test('WordPress timeout retains original ID for readonly verification and cannot create another post',async()=>{
      const f=await fixture('wordpress','wordpress',350),source=(await make(f)).item,before=posts.length;mode='wp-timeout';const result=await make(f,'publish',{fromDraftTaskId:source.id});assert.equal(result.item.data.status,'uncertain');assert.equal(result.item.data.remoteId,source.data.remoteId);assert.equal(posts.length,before+1);
      mode='normal';const checked=await publicationAction(owner,{taskId:result.item.id,action:'check-result'});assert.equal(checked.item.data.status,'published');assert.equal(posts.length,before+1);assert.equal((await make(f,'publish',{fromDraftTaskId:source.id})).item.id,result.item.id);
    });
    await t.test('WordPress update readback failure stays uncertain until raw content proves which snapshot was saved',async()=>{
      const f=await fixture('wordpress','wordpress'),source=(await make(f)).item;f.variant=await updateRecord('variants',f.variant.id,{body:'A verified readback body.'},f.variant.revision,owner);mode='wp-fail-readback';const updated=await make(f,'update-draft',{fromDraftTaskId:source.id});assert.equal(updated.item.data.status,'uncertain');assert.equal(updated.item.data.requiresVerification,true);
      mode='normal';const checked=await publicationAction(owner,{taskId:updated.item.id,action:'check-result'});assert.equal(checked.item.data.status,'draft');assert.equal((await getRecord('tasks',source.id,owner)).data.supersededByDraftTaskId,updated.item.id);assert.equal((await make(f,'publish',{fromDraftTaskId:updated.item.id})).item.data.status,'published');
    });
    await t.test('official workbench MCP schema forwards update-draft and fromDraftTaskId to the same native workflow',async()=>{
      const f=await fixture('wordpress','wordpress');f.account=await updateRecord('accounts',f.account.id,{agentPublishPolicy:'allow'},f.account.revision,owner);const credential=await createAgent(owner,{name:'Native workflow SDK fixture',scopes:['mcp:use','variants:read','accounts:read','connectors:read','publish:read','publish:draft','publish:execute']});
      const client=new Client({name:'Native workflow fixture',version:'1'}),origin='http://127.0.0.1:4177';await client.connect(new StreamableHTTPClientTransport(new URL(origin+'/api/mcp'),{requestInit:{headers:{Authorization:'Bearer '+credential.token}},fetch:async(input,init)=>handleWorkbenchMcp(new Request(input,init))}));
      try{
        const schema=(await client.listTools()).tools.find(tool=>tool.name==='prepare_publication')!.inputSchema as any;assert.ok(schema.properties.fromDraftTaskId);assert.ok(schema.properties.action.enum.includes('update-draft'));
        const input={variantId:f.variant.id,revision:f.variant.revision,accountId:f.account.id,action:'draft'},first=await client.callTool({name:'prepare_publication',arguments:input});assert.equal(first.isError,undefined);const source=(first.structuredContent as {item:WBRecord}).item,created=posts.filter(post=>post.path==='/wp-json/wp/v2/posts').length;
        f.variant=await updateRecord('variants',f.variant.id,{body:'A native update sent through the actual SDK schema.'},f.variant.revision,owner);const changed=await client.callTool({name:'prepare_publication',arguments:{...input,revision:f.variant.revision,action:'update-draft',fromDraftTaskId:source.id}});assert.equal(changed.isError,undefined);const updated=(changed.structuredContent as {item:WBRecord}).item;assert.equal(updated.data.remoteId,source.data.remoteId);
        const published=await client.callTool({name:'prepare_publication',arguments:{...input,revision:f.variant.revision,action:'publish',fromDraftTaskId:updated.id}});assert.equal(published.isError,undefined);assert.equal((published.structuredContent as {item:WBRecord}).item.data.status,'published');assert.equal(posts.filter(post=>post.path==='/wp-json/wp/v2/posts').length,created);
      }finally{await client.close();}
    });
  }finally{for(const timer of timers)clearTimeout(timer);server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};await(await state.readerEmbedded)?.close();state.readerEmbedded=undefined;}
});
