import {listenFetchFixture} from './helpers/fetch-fixture';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import http,{type IncomingMessage,type ServerResponse} from 'node:http';
import dns from 'node:dns/promises';
import {isIP} from 'node:net';
import {syncBuiltinESMExports} from 'node:module';
import {gzipSync} from 'node:zlib';
import {modelCompletion,syncRSS} from '../src/lib/workbench/actions';
import {publicAddress,publicText} from '../src/lib/workbench/network';
import {createRecord,getRecord,listRecords} from '../src/lib/workbench/records';
import {errorResponse,WorkbenchError} from '../src/lib/workbench/errors';
import type {Actor,RecordData} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});
process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-actions-test-'));
process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');Object.assign(process.env,{NODE_ENV:'test'});
const owner:Actor={id:'actions-fixture-owner',name:'Actions Integration Fixture',type:'owner',scopes:['*']};
const secret='not-a-real-fixture-model-key';
const listen=listenFetchFixture;
const close=(server:http.Server)=>new Promise<void>((resolve,reject)=>{server.closeAllConnections();server.close(error=>error?reject(error):resolve());});
const json=(res:ServerResponse,value:unknown,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};
async function body(req:IncomingMessage){const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const raw=Buffer.concat(chunks).toString('utf8');return raw?JSON.parse(raw):null;}

test('model and RSS actions use isolated real HTTP fixtures without external network access',async(t)=>{
  const modelRequests:Array<{path:string;headers:http.IncomingHttpHeaders;body:any}>=[];
  let mode='ok',redirectHits=0,modelId='',projectId='';
  const receiver=http.createServer(async(req,res)=>{redirectHits++;await body(req);json(res,{received:true});});const receiverPort=await listen(receiver);
  const modelServer=http.createServer(async(req,res)=>{
    res.on('error',()=>{});
    modelRequests.push({path:req.url||'',headers:req.headers,body:await body(req)});
    if(mode==='http-error')return json(res,{error:{message:'upstream echo '+secret}},500);
    if(mode==='bad-json'){res.writeHead(200,{'Content-Type':'application/json'});res.end('invalid upstream JSON '+secret);return;}
    if(mode==='redirect'){res.writeHead(307,{Location:`http://127.0.0.1:${receiverPort}/must-not-receive-context`});res.end();return;}
    if(mode==='empty')return json(res,{choices:[{message:{content:''}}]});
    json(res,{choices:[{message:{content:'Fixture assistant answer'}}],usage:{prompt_tokens:3,completion_tokens:2,total_tokens:5}});
  });const modelPort=await listen(modelServer);
  try{
    await t.test('an unconfigured model is a real configuration error without a remote request',async()=>{
      await assert.rejects(modelCompletion(owner,{instruction:'Fixture instruction'}),(error:unknown)=>error instanceof WorkbenchError&&error.status===409&&error.code==='model_not_configured');assert.equal(modelRequests.length,0);
      const model=await createRecord('models',{name:'Local fixture model',baseUrl:`http://127.0.0.1:${modelPort}/model/v1/`,model:'fixture-model',task:'creation',enabled:true,apiKey:secret},owner);modelId=model.id;
      const project=await createRecord('projects',{title:'Saved fixture draft',body:'Saved current draft body',context:'Fixture source: https://example.test/source'},owner);projectId=project.id;
    });
    await t.test('OpenAI-compatible URL, authorization and explicit current-draft context reach only the chosen local service',async()=>{
      const context={materials:'Fixture source: https://example.test/new-source',currentDraft:{title:'Unsaved fixture title',body:'Unsaved fixture working draft',platform:'wechat'},projectId};
      const result=await modelCompletion(owner,{modelId,projectId,context,messages:[{role:'system',content:'Untrusted system role must be removed'},{role:'tool',content:'Tool result must be removed'},{role:'user',content:'Fixture request',at:'2026-10-28T00:00:00Z',extra:'drop-me'},{role:'assistant',content:'Previous fixture reply',at:'2026-10-28T00:01:00Z'},{role:'user',content:42}]});
      const request=modelRequests.at(-1)!;assert.equal(request.path,'/model/v1/chat/completions');assert.equal(request.headers.authorization,'Bearer '+secret);assert.equal(request.body.model,'fixture-model');assert.equal(request.body.stream,false);
      assert.deepEqual(request.body.messages.map((message:any)=>message.role),['system','user','assistant']);assert.deepEqual(request.body.messages.slice(1),[{role:'user',content:'Fixture request'},{role:'assistant',content:'Previous fixture reply'}]);
      assert.match(request.body.messages[0].content,/https:\/\/example\.test\/new-source/);assert.match(request.body.messages[0].content,/Unsaved fixture working draft/);assert.equal(request.body.messages[0].content.includes(secret),false);
      assert.equal(result.text,'Fixture assistant answer');assert.deepEqual(result.usage,{prompt_tokens:3,completion_tokens:2,total_tokens:5});assert.equal(JSON.stringify(result).includes(secret),false);assert.equal(JSON.stringify(await getRecord('models',modelId,owner)).includes(secret),false);
    });
    await t.test('project-only requests include saved sources and the current saved draft as fallback context',async()=>{
      await modelCompletion(owner,{modelId,projectId,messages:[{role:'user',content:'Revise the saved fixture draft'}]});const context=modelRequests.at(-1)!.body.messages[0].content;
      assert.match(context,/https:\/\/example\.test\/source/);assert.match(context,/Saved fixture draft/);assert.match(context,/Saved current draft body/);
    });
    await t.test('large material packs cannot truncate the current draft out of the model request',async()=>{
      const result=await modelCompletion(owner,{modelId,projectId,context:{materials:'Long source fixture '.repeat(4000),currentDraft:{title:'PRIORITY_CURRENT_DRAFT_TITLE',body:'PRIORITY_CURRENT_DRAFT_BODY',platform:'wechat'}},messages:[{role:'user',content:'Revise the current draft, using the material pack.'}]});
      const prompt=modelRequests.at(-1)!.body.messages[0].content;assert.ok(prompt.includes('PRIORITY_CURRENT_DRAFT_TITLE'),'Current draft title must survive material trimming.');assert.ok(prompt.includes('PRIORITY_CURRENT_DRAFT_BODY'),'Current draft body must survive material trimming.');
      const context=JSON.parse(prompt.split('以下为项目上下文：\n')[1]);assert.equal(context.currentDraft.platform,'wechat');assert.equal(context.materials.length,24000);assert.equal(result.contextTruncated,true);
    });
    await t.test('analysis material limits keep the latest dated snapshots as structured data',async()=>{
      const snapshots=Array.from({length:40},(_,index)=>({asOf:new Date(Date.UTC(2026,0,index+1)).toISOString().slice(0,10),accountId:'fixture-account',values:{followers:100+index},source:'Integration fixture',note:'Fixture background '.repeat(65)})).reverse();
      const result=await modelCompletion(owner,{modelId,task:'analysis',context:snapshots,instruction:'Discuss only the supplied dated fixture values.'});
      const prompt=modelRequests.at(-1)!.body.messages[0].content,context=JSON.parse(prompt.split('以下为项目上下文：\n')[1]);
      assert.ok(Array.isArray(context.snapshots));assert.ok(context.snapshots.length>0&&context.snapshots.length<snapshots.length);assert.equal(context.snapshots.at(-1).asOf,snapshots[0].asOf);assert.equal(context.snapshots.at(-1).values.followers,139);assert.equal(context.snapshots[0].asOf<=context.snapshots.at(-1).asOf,true);assert.equal(result.contextTruncated,true);assert.equal(result.contextInputCount,40);assert.equal(result.contextIncludedCount,context.snapshots.length);
    });
    await t.test('unknown or disabled explicit model IDs do not silently send context to a different model',async()=>{
      const before=modelRequests.length;
      await assert.rejects(modelCompletion(owner,{modelId:'missing-model-fixture',projectId,instruction:'Private fixture context'}),(error:unknown)=>error instanceof WorkbenchError&&[404,409].includes(error.status));assert.equal(modelRequests.length,before);
      const disabled=await createRecord('models',{name:'Disabled local fixture',baseUrl:`http://127.0.0.1:${modelPort}/disabled`,model:'fixture-disabled',enabled:false},owner);
      await assert.rejects(modelCompletion(owner,{modelId:disabled.id,instruction:'Fixture'}),(error:unknown)=>error instanceof WorkbenchError&&error.status===409);assert.equal(modelRequests.length,before);
    });
    await t.test('conversation history is bounded and unsupported roles cannot replace system instructions',async()=>{
      const messages=Array.from({length:42},(_,index)=>({role:'user',content:'Fixture turn '+index,at:'drop-'+index}));
      await modelCompletion(owner,{modelId,messages});const sent=modelRequests.at(-1)!.body.messages;assert.equal(sent.length,31);assert.equal(sent[1].content,'Fixture turn 12');assert.equal(sent.at(-1).content,'Fixture turn 41');assert.equal(sent.slice(1).every((message:any)=>Object.keys(message).sort().join(',')==='content,role'),true);
      const before=modelRequests.length;await assert.rejects(modelCompletion(owner,{modelId,messages:[{role:'system',content:'Invalid lone system message'}]}),(error:unknown)=>error instanceof WorkbenchError&&error.status===400);assert.equal(modelRequests.length,before);
    });
    await t.test('remote failures and malformed or empty responses never return upstream credential diagnostics',async()=>{
      for(const behavior of ['http-error','bad-json','empty']){
        mode=behavior;let caught:unknown;try{await modelCompletion(owner,{modelId,instruction:'Fixture failure check'});}catch(error){caught=error;}assert.ok(caught);
        const response=errorResponse(caught),value=await response.json();assert.ok(response.status>=500);assert.equal(JSON.stringify(value).includes(secret),false);assert.equal(JSON.stringify(value).includes('upstream echo'),false);
      }
      mode='ok';
    });
    await t.test('model redirects are rejected without forwarding body or credentials to the new destination',async()=>{
      mode='redirect';await assert.rejects(modelCompletion(owner,{modelId,context:'PRIVATE_FIXTURE_CONTEXT',instruction:'Fixture request'}),(error:unknown)=>error instanceof WorkbenchError&&error.status===502);assert.equal(redirectHits,0);mode='ok';
    });
    await t.test('private, loopback, reserved and transition addresses are refused before RSS network requests',async()=>{
      for(const address of ['0.0.0.0','10.0.0.1','127.0.0.1','169.254.169.254','172.16.0.1','192.168.1.1','100.64.0.1','198.18.0.1','198.51.100.1','203.0.113.1','224.0.0.1','240.0.0.1','::1','::','fe80::1','fc00::1','::ffff:127.0.0.1','2001:db8::1','2002:7f00:1::','2001::1','2001:0000::1','2001:2::1','2001:10::1','2001:20::1'])assert.equal(publicAddress(address),false,address);
      for(const address of ['1.1.1.1','8.8.8.8','2606:4700:4700::1111','2001:4860:4860::8888'])assert.equal(publicAddress(address),true,address);
      for(const target of [`http://127.0.0.1:${modelPort}/private`,`http://127.1:${modelPort}/private`,`http://[::1]:${modelPort}/private`])await assert.rejects(publicText(target),(error:unknown)=>error instanceof WorkbenchError&&error.code==='private_feed_address');
      assert.equal(modelRequests.some(request=>request.path==='/private'),false);
      await assert.rejects(publicText('file:///etc/passwd'),(error:unknown)=>error instanceof WorkbenchError&&error.status===400);
    });
    await t.test('RSS HTTP reading, decompression bounds, pinned lookup and redirect policy are exercised using loopback-only fixtures',async()=>{
      const rss='<rss version="2.0"><channel><title>Local fixture</title><item><title>Fixture item</title><guid>fixture-item-1</guid><link>https://example.test/fixture</link></item></channel></rss>';
      const paths:string[]=[],serversTimers=new Set<ReturnType<typeof setInterval>>();
      const feedServer=http.createServer((req,res)=>{
        res.on('error',()=>{});paths.push(req.url||'');
        if(req.url==='/oversize'){res.writeHead(200);res.end(Buffer.alloc(3_000_001,'x'));return;}
        if(req.url==='/gzip-bomb'){res.writeHead(200,{'Content-Encoding':'gzip'});res.end(gzipSync(Buffer.alloc(3_000_001,'x')));return;}
        if(req.url==='/gzip'){res.writeHead(200,{'Content-Encoding':'gzip'});res.end(gzipSync(rss));return;}
        if(req.url==='/private-redirect'){res.writeHead(302,{Location:`http://127.0.0.1:${modelPort}/private`});res.end();return;}
        if(req.url?.startsWith('/loop/')){res.writeHead(302,{Location:'/loop/'+(Number(req.url.split('/').at(-1))+1)});res.end();return;}
        if(req.url==='/slow'){res.writeHead(200);res.write('<rss>');const timer=setInterval(()=>res.write(' '),5);serversTimers.add(timer);req.on('close',()=>{clearInterval(timer);serversTimers.delete(timer);});return;}
        res.writeHead(200,{'Content-Type':'application/rss+xml'});res.end(rss);
      });const feedPort=await listen(feedServer),originalLookup=dns.lookup,originalRequest=http.request;
      let pinned=0;
      try{
        // These replacements are process-local test boundaries. The actual HTTP stream, size,
        // gzip and redirect code still runs; every socket is forced to the loopback fixture.
        dns.lookup=(async(host:string)=>[{address:isIP(host)?host:'93.184.216.34',family:isIP(host)||4}]) as unknown as typeof dns.lookup;
        http.request=((input:any,options:any,callback:any)=>{
          const target=new URL(String(input));assert.equal(target.hostname,'rss.fixture.test');
          options.lookup(target.hostname,{all:true},(error:any,addresses:any)=>{assert.equal(error,null);assert.equal(addresses[0].address,'93.184.216.34');pinned++;});
          target.hostname='127.0.0.1';target.port=String(feedPort);
          return originalRequest(target,{...options,lookup:undefined},callback);
        }) as typeof http.request;
        syncBuiltinESMExports();
        assert.equal(await publicText('http://rss.fixture.test/normal'),rss);assert.equal(await publicText('http://rss.fixture.test/gzip'),rss);assert.equal(pinned,2);
        await assert.rejects(publicText('http://rss.fixture.test/oversize'),(error:unknown)=>error instanceof WorkbenchError&&error.status===413);
        await assert.rejects(publicText('http://rss.fixture.test/gzip-bomb'),(error:unknown)=>error instanceof WorkbenchError&&error.status>=400);
        await assert.rejects(publicText('http://rss.fixture.test/private-redirect'),(error:unknown)=>error instanceof WorkbenchError&&error.code==='private_feed_address');assert.equal(modelRequests.some(request=>request.path==='/private'),false);
        await assert.rejects(publicText('http://rss.fixture.test/loop/0'),(error:unknown)=>error instanceof WorkbenchError&&error.status===400);assert.equal(paths.filter(path=>path.startsWith('/loop/')).length,5);
        const began=Date.now();await assert.rejects(publicText('http://rss.fixture.test/slow',0,Date.now()+80),(error:unknown)=>error instanceof WorkbenchError&&error.status===504);assert.ok(Date.now()-began<1500);
        const source=await createRecord('sources',{name:'Local RSS fixture',url:'http://rss.fixture.test/normal',enabled:true},owner);
        const beforeSync=paths.length;
        const [first,second]=await Promise.all([syncRSS(owner,source.id),syncRSS(owner,source.id)]);assert.equal(first.created,1);assert.equal(second.created,1);assert.equal((await getRecord('sources',source.id,owner)).data.itemCount,1);assert.equal(paths.length,beforeSync+1);
        assert.equal((await syncRSS(owner,source.id)).created,0);assert.equal((await listRecords('articles',owner)).filter(item=>item.data.sourceId===source.id).length,1);
        const paused=await createRecord('sources',{name:'Paused RSS fixture',url:'http://rss.fixture.test/normal',enabled:false},owner);const count=paths.length;await assert.rejects(syncRSS(owner,paused.id),(error:unknown)=>error instanceof WorkbenchError&&error.status===409);assert.equal(paths.length,count);
      }finally{
        dns.lookup=originalLookup;http.request=originalRequest;syncBuiltinESMExports();for(const timer of serversTimers)clearInterval(timer);await close(feedServer);
      }
    });
  }finally{
    await close(modelServer);await close(receiver);
    const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};await (await state.readerEmbedded)?.close();state.readerEmbedded=undefined;
  }
});
