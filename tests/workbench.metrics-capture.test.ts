import {listenFetchFixture} from './helpers/fetch-fixture';
import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import http from 'node:http';
import sharp from 'sharp';
import {captureMetricScreenshot,MAX_METRIC_CAPTURE_IMAGE_BYTES,MAX_METRIC_CAPTURE_RESPONSE_BYTES} from '../src/lib/workbench/metrics-capture';
import {storeUploadedAsset} from '../src/lib/workbench/assets';
import {createRecord,getRecord,listRecords,updateRecord} from '../src/lib/workbench/records';
import {WorkbenchError,errorResponse} from '../src/lib/workbench/errors';
import type {Actor,WBRecord} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','metrics-capture-test-'));process.env.WB_MEDIA_DIR=mkdtempSync(join(process.cwd(),'var','metrics-capture-media-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');
const owner:Actor={id:'capture-test-owner',name:'Capture fixture Owner',type:'owner',scopes:['*']},secret='capture-fixture-key/only-local';
const listen=listenFetchFixture;
const close=(server:http.Server)=>new Promise<void>((resolve,reject)=>{server.closeAllConnections();server.close(error=>error?reject(error):resolve());});
const baseCandidate=()=>({schemaVersion:1,platform:'X',accountHint:'@fixture',asOf:'2026-10-28',period:'过去7天',periodFrom:'2026-10-22',periodTo:'2026-10-28',timezone:null,contentTitle:null,contentUrl:null,metrics:[{key:'views',label:'单帖浏览',rawValue:'24.6K',value:24600,precision:'exact',level:'content',scope:'单帖全站',period:'过去7天',unit:'次',notes:null},{key:'likes',label:'点赞',rawValue:'0',value:0,precision:'exact',level:'content',scope:'单帖',period:'过去7天',unit:'次',notes:null},{key:'followers',label:'粉丝',rawValue:'2,992',value:2992,precision:'exact',level:'content',scope:'总粉丝',period:'观测时点',unit:'人',notes:null},{key:'comments',label:'评论',rawValue:'--',value:0,precision:'exact',level:'unknown',scope:null,period:null,unit:null,notes:null}],warnings:[]});
after(async()=>{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;});

test('screenshot capture uses authorized private bytes and an explicit local vision service, never auto-saving metrics',async t=>{
  let mode='ok',receiverHits=0;const requests:Array<{url:string;authorization:string;body:any}>=[];
  const receiver=http.createServer((req,res)=>{receiverHits++;res.end('{}');});const receiverPort=await listen(receiver);
  const server=http.createServer(async(req,res)=>{
    res.on('error',()=>{});const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));requests.push({url:req.url||'',authorization:String(req.headers.authorization||''),body:JSON.parse(Buffer.concat(chunks).toString('utf8'))});
    if(mode==='redirect'){res.writeHead(307,{Location:'http://127.0.0.1:'+receiverPort+'/never-image'});res.end();return;}
    if(mode==='http-error'){res.writeHead(401,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'echo '+secret}));return;}
    if(mode==='html'){res.writeHead(200,{'Content-Type':'text/html'});res.end(secret);return;}
    if(mode==='large'){res.writeHead(200,{'Content-Type':'application/json'});res.end(' '.repeat(MAX_METRIC_CAPTURE_RESPONSE_BYTES+1));return;}
    if(mode==='declared-large'){res.writeHead(200,{'Content-Type':'application/json','Content-Length':MAX_METRIC_CAPTURE_RESPONSE_BYTES+1});res.end('{}');return;}
    if(mode==='slow'){res.writeHead(200,{'Content-Type':'application/json'});res.write('{"choices":');return;}
    if(mode==='bad-json'){res.writeHead(200,{'Content-Type':'application/json'});res.end('not json '+secret);return;}
    let candidate:any=baseCandidate();if(mode==='bad-candidate')candidate.metrics[0].extra='not allowed';if(mode==='bad-date')candidate.asOf='2026-02-31';if(mode==='redact')candidate.accountHint=secret;
    const content=mode==='bad-content'?'not candidate '+secret:mode==='huge-content'?'x'.repeat(170*1024):JSON.stringify(candidate);
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:mode==='truncated'?'length':'stop',message:{content}}]}));
  });const port=await listen(server);
  let model:WBRecord,asset:WBRecord,png:Buffer;
  const invoke=()=>captureMetricScreenshot(owner,{modelId:model.id,assetId:asset.id});
  try{
    await t.test('authorization and explicit selection reject before files, secrets or network',async()=>{
      await assert.rejects(captureMetricScreenshot({id:'all-scope-agent',name:'Agent',type:'agent',scopes:['*']},{modelId:'missing',assetId:'invalid'}),(e:any)=>e.status===403&&e.code==='owner_required');
      await assert.rejects(captureMetricScreenshot(owner,{}),(e:any)=>e.status===400&&e.code==='metric_capture_input_invalid');assert.equal(requests.length,0);
      model=await createRecord('models',{name:'Only local vision fixture',baseUrl:'http://127.0.0.1:'+port+'/vision/v1/',model:'fixture-vision-model',enabled:true,supportsVision:true,timeoutMs:250,apiKey:secret},owner);
      png=await sharp({create:{width:3,height:2,channels:3,background:'#002fa7'}}).png().toBuffer();asset=await storeUploadedAsset(new Request('http://127.0.0.1/upload',{method:'POST',headers:{'Content-Type':'image/png','X-File-Name':'fixture-capture.png'},body:new Uint8Array(png)}),owner);
    });
    await t.test('image capability and disabled state are enforced without falling back to another model',async()=>{
      const noVision=await createRecord('models',{name:'Text only',model:'text-model',baseUrl:'http://127.0.0.1:'+port+'/v1',enabled:true},owner);
      await assert.rejects(captureMetricScreenshot(owner,{assetId:asset.id,modelId:noVision.id}),(e:any)=>e.code==='metric_capture_vision_required');
      const disabled=await createRecord('models',{name:'Disabled vision',model:'disabled',baseUrl:'http://127.0.0.1:'+port+'/v1',enabled:false,supportsVision:true},owner);
      await assert.rejects(captureMetricScreenshot(owner,{assetId:asset.id,modelId:disabled.id}),(e:any)=>e.code==='metric_capture_model_disabled');assert.equal(requests.length,0);
    });
    await t.test('only the chosen original bytes and model reach vision chat completions',async()=>{
      const result=await invoke(),request=requests.at(-1)!;assert.equal(request.url,'/vision/v1/chat/completions');assert.equal(request.authorization,'Bearer '+secret);assert.equal(request.body.model,'fixture-vision-model');assert.equal(request.body.stream,false);
      const image=request.body.messages[1].content.find((block:any)=>block.type==='image_url');assert.deepEqual(Buffer.from(image.image_url.url.split(',')[1],'base64'),png);assert.equal(image.image_url.url.startsWith('data:image/png;base64,'),true);assert.equal(JSON.stringify(request.body).includes('/api/workbench/assets/'),false);
      assert.equal(result.evidence.assetSha256,createHash('sha256').update(png).digest('hex'));assert.equal(result.candidate.metrics[0].precision,'approximate');assert.equal(result.candidate.metrics[0].value,null);assert.equal(result.candidate.metrics[0].rawValue,'24.6K');assert.equal(result.candidate.metrics[1].value,0);assert.equal(result.candidate.metrics[2].level,'account');assert.equal(result.candidate.metrics[3].value,null);assert.equal(result.candidate.metrics[3].precision,'unknown');assert.ok(result.candidate.metrics.every(row=>row.needsReview));assert.equal((await listRecords('metrics',owner)).length,0);
      assert.equal(JSON.stringify(await getRecord('models',model.id,owner)).includes(secret),false);
    });
    await t.test('original image limits and animation checks reject before model transmission',async()=>{
      const before=requests.length;asset=await updateRecord('assets',asset.id,{size:MAX_METRIC_CAPTURE_IMAGE_BYTES+1},asset.revision,owner);await assert.rejects(invoke(),(e:any)=>e.code==='metric_capture_image_too_large');asset=await updateRecord('assets',asset.id,{size:png.length,pages:2},asset.revision,owner);await assert.rejects(invoke(),(e:any)=>e.code==='metric_capture_image_animated');asset=await updateRecord('assets',asset.id,{pages:1},asset.revision,owner);assert.equal(requests.length,before);
    });
    await t.test('model output credentials are removed from candidates and retained raw evidence',async()=>{mode='redact';const result=await invoke();assert.equal(JSON.stringify(result).includes(secret),false);assert.match(result.candidate.accountHint,/隐藏/);assert.match(result.evidence.rawSource,/隐藏/);});
    await t.test('malformed, oversized, truncated and invalid-schema responses produce sanitized errors',async()=>{
      for(const next of ['http-error','html','bad-json','large','declared-large','bad-content','huge-content','bad-candidate','bad-date','truncated']){mode=next;try{await invoke();assert.fail('must reject '+next);}catch(e){assert.ok(e instanceof WorkbenchError);assert.equal(e.status,502);const serialized=await errorResponse(e).text();assert.equal(serialized.includes(secret),false);}}
    });
    await t.test('redirects never forward image bytes or authorization and body stalls obey the total deadline',async()=>{
      mode='redirect';await assert.rejects(invoke(),(e:any)=>e.code==='metric_capture_connection_failed');assert.equal(receiverHits,0);
      mode='slow';const started=Date.now();await assert.rejects(invoke(),(e:any)=>e.status===504&&e.code==='metric_capture_timeout');assert.ok(Date.now()-started<2000);assert.equal((await listRecords('metrics',owner)).length,0);
    });
  }finally{await close(server);await close(receiver);}
});
