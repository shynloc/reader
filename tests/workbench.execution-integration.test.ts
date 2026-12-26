import {listenFetchFixture} from './helpers/fetch-fixture';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import dns from 'node:dns/promises';
import {syncBuiltinESMExports} from 'node:module';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import sharp from 'sharp';
import {query} from '../src/lib/db';
import {modelCompletion,syncRSS} from '../src/lib/workbench/actions';
import {searchWeb} from '../src/lib/workbench/search';
import {captureMetricScreenshot} from '../src/lib/workbench/metrics-capture';
import {storeUploadedAsset} from '../src/lib/workbench/assets';
import {createRecord,listRecords} from '../src/lib/workbench/records';
import {defaultExecutionPolicy,getExecutionPolicy,updateExecutionPolicy,getExecutionUsage,getExecutionNotifications,type ExecutionPolicy} from '../src/lib/workbench/execution-policy';
import type {Actor,WBRecord} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-execution-integration-'));process.env.WB_MEDIA_DIR=mkdtempSync(join(process.cwd(),'var','wb-execution-integration-media-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');Object.assign(process.env,{NODE_ENV:'test'});
const owner:Actor={id:'execution-integration-owner',name:'Execution integration fixture',type:'owner',scopes:['*']},secret='fixture-never-expose-provider-key';
const isCode=(code:string)=>(error:unknown)=>(error as {code:string}).code===code;
async function policy(change?:(policy:ExecutionPolicy)=>void,clear=true){const current=await getExecutionPolicy(owner),next=defaultExecutionPolicy();change?.(next);await updateExecutionPolicy(owner,{revision:current.revision,policy:next});if(clear){await query('DELETE FROM wb_execution_usage');await query('DELETE FROM wb_execution_notifications');}}

test('quota policy gates real workbench HTTP paths and records actual model results and incidents',async(t)=>{
  const requests:{path:string;body:any;authorization:string}[]=[],originalLookup=dns.lookup,originalRequest=http.request;let modelMode='usage',dnsRequests=0;
  const server=http.createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const bytes=Buffer.concat(chunks),body=bytes.length?JSON.parse(bytes.toString()):null,path=req.url||'';requests.push({path,body,authorization:String(req.headers.authorization||'')});
    if(path==='/feed'){res.writeHead(200,{'Content-Type':'application/rss+xml'});res.end('<rss version="2.0"><channel><title>Budget feed fixture</title><item><title>Budget RSS source item</title><guid>budget-fixture-item</guid><link>https://example.test/budget-item</link></item></channel></rss>');return;}
    res.setHeader('Content-Type','application/json');
    if(path.startsWith('/search?')){res.end(JSON.stringify({results:[{title:'Budget search fixture',url:'https://example.test/search-item',summary:'A fixture result'}]}));return;}
    if(path==='/model/chat/completions'){
      if(modelMode==='error'){res.statusCode=503;res.end(JSON.stringify({error:'provider diagnostic '+secret}));return;}
      res.end(JSON.stringify({choices:[{message:{content:'A real local HTTP model fixture reply'}}],...(modelMode==='no-usage'?{}:modelMode==='invalid-usage'?{usage:{total_tokens:'not-a-number'}}:{usage:{prompt_tokens:5,completion_tokens:3,total_tokens:8}})}));return;
    }
    if(path==='/vision/chat/completions'){
      const candidate={schemaVersion:1,platform:null,accountHint:null,asOf:null,period:null,periodFrom:null,periodTo:null,timezone:null,contentTitle:null,contentUrl:null,metrics:[],warnings:['Fixture image has no real platform metrics']};
      res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify(candidate)}}],usage:{prompt_tokens:7,completion_tokens:5,total_tokens:12}}));return;
    }
    res.statusCode=404;res.end('{}');
  });
  await listenFetchFixture(server);const port=(server.address() as {port:number}).port,base='http://127.0.0.1:'+port;
  let model:WBRecord,vision:WBRecord,source:WBRecord,search:WBRecord,asset:WBRecord;
  const completion=(task?:'summary'|'analysis')=>modelCompletion(owner,{modelId:model.id,messages:[{role:'user',content:'An integration fixture instruction'}],...(task?{task}:{})});
  const capture=()=>captureMetricScreenshot(owner,{modelId:vision.id,assetId:asset.id});
  try{
    // Only the public RSS DNS/socket boundary is redirected; all other HTTP calls use
    // Owner-configured loopback services and every actual byte stays on this fixture.
    dns.lookup=(async(host:string)=>{assert.equal(host,'rss-budget.fixture.test');dnsRequests++;return [{address:'93.184.216.34',family:4}];}) as unknown as typeof dns.lookup;
    http.request=((input:any,options:any,callback:any)=>{const target=new URL(String(input));assert.equal(target.hostname,'rss-budget.fixture.test');target.hostname='127.0.0.1';target.port=String(port);return originalRequest(target,{...options,lookup:undefined},callback);}) as typeof http.request;syncBuiltinESMExports();
    model=await createRecord('models',{name:'Budget text fixture',baseUrl:base+'/model',model:'fixture-model',maxOutputTokens:128,apiKey:secret,enabled:true},owner);
    vision=await createRecord('models',{name:'Budget vision fixture',baseUrl:base+'/vision',model:'fixture-vision',maxOutputTokens:64,supportsVision:true,apiKey:secret,enabled:true},owner);
    source=await createRecord('sources',{name:'Budget RSS fixture',url:'http://rss-budget.fixture.test/feed',enabled:true},owner);
    search=await createRecord('search',{name:'Budget search fixture',provider:'custom',baseUrl:base+'/search',apiKey:secret,enabled:true},owner);
    const bytes=await sharp({create:{width:16,height:16,channels:3,background:'#0047ff'}}).png().toBuffer();asset=await storeUploadedAsset(new Request(base+'/upload',{method:'POST',headers:{'Content-Type':'image/png','X-File-Name':'budget-fixture.png'},body:bytes}),owner);
    await t.test('single calls=0 stops model, RSS, search and screenshot before any HTTP or DNS request',async()=>{
      await policy(next=>{for(const task of ['collection','summary','creation','analysis'] as const)next.tasks[task].single.calls=0;});
      for(const call of [()=>completion(),()=>syncRSS(owner,source.id),()=>searchWeb(owner,{serviceId:search.id,query:'fixture query'}),capture,()=>completion('summary')])await assert.rejects(call,isCode('execution_budget_exceeded'));
      assert.equal(requests.length,0);assert.equal(dnsRequests,0);const usage=await getExecutionUsage(owner);assert.equal(usage.items.length,5);assert.ok(usage.items.every(row=>row.status==='blocked'));assert.equal(usage.summary.day.byTask.collection.calls,0);assert.equal(usage.summary.day.byTask.creation.calls,0);
    });
    await t.test('actual model and screenshot usage is persisted while output constraints reach the provider',async()=>{
      await policy();modelMode='usage';const reply=await completion();assert.match(reply.text,/local HTTP/);const captureResult=await capture();assert.equal(captureResult.candidate.metrics.length,0);assert.equal((await listRecords('metrics',owner)).length,0);
      const textRequest=requests.find(row=>row.path==='/model/chat/completions')!,imageRequest=requests.find(row=>row.path==='/vision/chat/completions')!;assert.equal(textRequest.body.max_tokens,128);assert.equal(imageRequest.body.max_tokens,64);assert.equal(textRequest.authorization,'Bearer '+secret);assert.ok(imageRequest.body.messages[1].content.some((part:any)=>part.type==='image_url'));
      const usage=await getExecutionUsage(owner);assert.equal(usage.summary.day.byTask.creation.actualTokens,8);assert.equal(usage.summary.day.byTask.analysis.actualTokens,12);assert.equal(usage.items.find(row=>row.resourceId===model.id)?.usageStatus,'reported');assert.ok(usage.items.find(row=>row.resourceId===model.id)!.reservedTokens>128);assert.equal(JSON.stringify(usage).includes(secret),false);
    });
    await t.test('missing or malformed provider usage stays unreported and prevents excess subsequent token reservation',async()=>{
      await policy();modelMode='no-usage';await completion();let usage=await getExecutionUsage(owner),record=usage.items[0];assert.equal(record.actualTokens,null);assert.equal(record.usageStatus,'unreported');assert.ok(record.reservedTokens>128);assert.equal(usage.summary.day.byTask.creation.unreportedHeldTokens,record.reservedTokens);
      const before=requests.length;await policy(next=>{next.tasks.creation.day.tokens=record.reservedTokens*2-1;},false);await assert.rejects(()=>completion(),isCode('execution_budget_exceeded'));assert.equal(requests.length,before);
      await policy();modelMode='invalid-usage';await completion();usage=await getExecutionUsage(owner);assert.equal(usage.items[0].usageStatus,'unreported');assert.equal(usage.items[0].actualTokens,null);assert.equal(usage.summary.day.byTask.creation.actualTokens,0);
    });
    await t.test('upstream failures merge without diagnostic secrets and a real successful retry updates the incident to recovered',async()=>{
      await policy();modelMode='error';for(let i=0;i<2;i++)await assert.rejects(()=>completion(),isCode('model_upstream_error'));
      let notices=await getExecutionNotifications(owner);assert.equal(notices.items.length,1);assert.equal(notices.items[0].errorCode,'model_upstream_error');assert.equal(notices.items[0].failureCount,2);assert.equal(notices.items[0].status,'open');assert.equal(JSON.stringify(notices).includes(secret),false);const id=notices.items[0].id;
      modelMode='usage';await completion();notices=await getExecutionNotifications(owner);assert.equal(notices.items.length,1);assert.equal(notices.items[0].id,id);assert.equal(notices.items[0].status,'recovered');assert.ok(notices.items[0].recoveredAt);const usage=await getExecutionUsage(owner);assert.equal(usage.summary.day.byTask.creation.actualTokens,8);assert.equal(usage.summary.day.byTask.creation.unreportedExecutions,2);
    });
    await t.test('allowed RSS/search calls share collection limits, create real local results and stop the next network attempt',async()=>{
      await policy(next=>{next.tasks.collection.day.calls=2;});const before=requests.length;const rss=await syncRSS(owner,source.id);assert.equal(rss.created,1);const found=await searchWeb(owner,{serviceId:search.id,query:'fixture query'});assert.equal(found.results[0].url,'https://example.test/search-item');assert.equal(requests.length,before+2);assert.equal(dnsRequests,1);
      const after=requests.length;await assert.rejects(()=>searchWeb(owner,{serviceId:search.id,query:'blocked query'}),isCode('execution_budget_exceeded'));assert.equal(requests.length,after);const usage=await getExecutionUsage(owner);assert.equal(usage.summary.day.byTask.collection.calls,2);assert.equal(usage.summary.day.byTask.collection.actualTokens,0);assert.ok(usage.items.filter(row=>row.status==='succeeded').every(row=>row.usageStatus==='not_applicable'));
    });
  }finally{dns.lookup=originalLookup;http.request=originalRequest;syncBuiltinESMExports();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};await(await state.readerEmbedded)?.close();state.readerEmbedded=undefined;}
});
