import {listenFetchFixture} from './helpers/fetch-fixture';
import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {lstatSync,mkdtempSync,mkdirSync,writeFileSync} from 'node:fs';
import {lstat,readFile,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,join} from 'node:path';
import {randomBytes} from 'node:crypto';
import http from 'node:http';
import sharp from 'sharp';
import {buildOpenAICompatibleRequest} from '../src/lib/workbench/openai-compatible-request';
import {modelCompletion} from '../src/lib/workbench/actions';
import {captureMetricScreenshot} from '../src/lib/workbench/metrics-capture';
import {createRecord,listRecords,updateRecord} from '../src/lib/workbench/records';
import {storeUploadedAsset} from '../src/lib/workbench/assets';
import {getExecutionPolicy,getExecutionUsage,updateExecutionPolicy} from '../src/lib/workbench/execution-policy';
import {modelTokenReservation} from '../src/lib/workbench/execution-runner';
import type {Actor,RecordData,WBRecord} from '../src/lib/workbench/types';

const root=mkdtempSync(join(tmpdir(),'reader-model-request-fixture-')),rootIdentity=lstatSync(root),marker=randomBytes(16).toString('hex');
writeFileSync(join(root,'.fixture-marker'),marker,{flag:'wx',mode:0o600});mkdirSync(join(root,'media'),{mode:0o700});
Object.assign(process.env,{LOCAL_PGLITE_PATH:join(root,'database'),WB_MEDIA_DIR:join(root,'media'),WB_MASTER_KEY:randomBytes(32).toString('hex')});
const owner:Actor={id:'model-request-fixture-owner',name:'Local protocol fixture',type:'owner',scopes:['*']},secret='fixture-model-key/not-a-real-service-key';
after(async()=>{
  const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;
  const current=await lstat(root);assert.ok(current.isDirectory()&&!current.isSymbolicLink());assert.equal(current.dev,rootIdentity.dev);assert.equal(current.ino,rootIdentity.ino);
  assert.equal(await realpath(root),join(await realpath(tmpdir()),basename(root)));assert.equal(await readFile(join(root,'.fixture-marker'),'utf8'),marker);await rm(root,{recursive:true});
});
const isCode=(code:string)=>(error:unknown)=>!!error&&typeof error==='object'&&'code' in error&&error.code===code;

test('request builder preserves defaults and emits only fixed authentication and completion fields',()=>{
  const base={baseUrl:'https://example.invalid/custom/v1///',model:'fixture-model'},messages=[{role:'user',content:'Fixture input'}];
  const old=buildOpenAICompatibleRequest({model:base,apiKey:secret,messages,outputLimit:37});assert.equal(old.url.href,'https://example.invalid/custom/v1/chat/completions');assert.deepEqual(old.headers,{'Content-Type':'application/json',Accept:'application/json',Authorization:'Bearer '+secret});assert.deepEqual(JSON.parse(old.body),{model:'fixture-model',messages,stream:false,max_tokens:37});
  const unauthenticated=buildOpenAICompatibleRequest({model:base,messages,outputLimit:1});assert.equal('Authorization' in unauthenticated.headers,false);assert.equal('api-key' in unauthenticated.headers,false);
  for(const authMode of ['bearer','api-key'])for(const outputTokenField of ['max_tokens','max_completion_tokens'])for(const thinkingMode of ['default','enabled','disabled']){
    const built=buildOpenAICompatibleRequest({model:{...base,authMode,outputTokenField,thinkingMode,headers:{'X-Not-Allowed':'ignored'}},apiKey:secret,messages,outputLimit:41}),body=JSON.parse(built.body);
    assert.equal(built.headers[authMode==='bearer'?'Authorization':'api-key'],authMode==='bearer'?'Bearer '+secret:secret);assert.equal(Object.keys(built.headers).filter(name=>['Authorization','api-key'].includes(name)).length,1);assert.equal('X-Not-Allowed' in built.headers,false);assert.equal(body[outputTokenField],41);assert.equal(Object.keys(body).filter(name=>['max_tokens','max_completion_tokens'].includes(name)).length,1);assert.deepEqual(body.thinking,thinkingMode==='default'?undefined:{type:thinkingMode});
  }
});

test('invalid protocols, URLs and header values fail with fixed non-secret errors',()=>{
  const base={baseUrl:'https://example.invalid/v1',model:'fixture-model'},invoke=(data:RecordData,outputLimit=64,apiKey=secret)=>buildOpenAICompatibleRequest({model:{...base,...data},apiKey,messages:[],outputLimit});
  for(const [field,invalid] of [['authMode','both'],['outputTokenField','max_secret_tokens'],['thinkingMode','auto'],['authMode',''],['authMode',null],['thinkingMode',{}]] as const)assert.throws(()=>invoke({[field]:invalid}),isCode('model_protocol_invalid'));
  for(const baseUrl of ['file:///fixture','javascript:fixture','/relative','https://user:fixture-secret@example.invalid/v1','https://@example.invalid/v1','https://example.invalid/v1?key=fixture-secret','https://example.invalid/v1?','https://example.invalid/v1#fixture-secret','https://example.invalid/v1#']){
    try{invoke({baseUrl});assert.fail('invalid URL must reject');}catch(error){assert.ok(isCode('model_endpoint_invalid')(error));assert.equal(String(error).includes('fixture-secret'),false);assert.equal(String(error).includes(baseUrl),false);}
  }
  for(const outputLimit of [0,128001,NaN,1.5])assert.throws(()=>invoke({},outputLimit),isCode('model_request_invalid'));
  assert.throws(()=>invoke({model:''}),isCode('model_request_invalid'));assert.throws(()=>invoke({},64,'fixture\r\nX-Header: value'),isCode('model_credentials_invalid'));
});

test('text and private-image paths use the same actual HTTP protocol and budget output limit',async t=>{
  const requests:Array<{path:string;headers:http.IncomingHttpHeaders;body:any}>=[];let mode='ok',receiverHits=0;
  const receiver=http.createServer((_req,res)=>{receiverHits++;res.end('{}');});await listenFetchFixture(receiver);
  const server=http.createServer(async(req,res)=>{
    const parts:Buffer[]=[];for await(const part of req)parts.push(Buffer.from(part));const body=JSON.parse(Buffer.concat(parts).toString('utf8'));requests.push({path:req.url||'',headers:req.headers,body});
    if(mode==='redirect'){res.writeHead(307,{Location:'http://127.0.0.1:'+(receiver.address() as {port:number}).port+'/never'});res.end();return;}
    res.setHeader('Content-Type','application/json');if(mode==='unauthorized'){res.statusCode=401;res.end(JSON.stringify({error:secret}));return;}
    const candidate={schemaVersion:1,platform:null,accountHint:null,asOf:null,period:null,periodFrom:null,periodTo:null,timezone:null,contentTitle:null,contentUrl:null,metrics:[],warnings:['Local fixture image only']};
    const image=Array.isArray(body.messages.at(-1)?.content);res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:image?JSON.stringify(candidate):'Local fixture reply'}}],usage:{prompt_tokens:7,completion_tokens:4,total_tokens:11}}));
  });await listenFetchFixture(server);const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
  let textModel:WBRecord,visionModel:WBRecord;
  const image=await sharp({create:{width:4,height:3,channels:3,background:'#002fa7'}}).png().toBuffer();
  const asset=await storeUploadedAsset(new Request(base+'/upload',{method:'POST',headers:{'Content-Type':'image/png','X-File-Name':'protocol-fixture.png'},body:new Uint8Array(image)}),owner);
  const invokeText=()=>modelCompletion(owner,{modelId:textModel.id,instruction:'Local fixture instruction'}),invokeVision=()=>captureMetricScreenshot(owner,{modelId:visionModel.id,assetId:asset.id});
  try{
    textModel=await createRecord('models',{name:'Local text protocol fixture',baseUrl:base+'/text/v1///',model:'fixture-text',apiKey:secret,maxOutputTokens:137,enabled:true},owner);
    visionModel=await createRecord('models',{name:'Local image protocol fixture',baseUrl:base+'/vision/v1/',model:'fixture-image',apiKey:secret,maxOutputTokens:211,supportsVision:true,enabled:true},owner);
    await t.test('missing fields retain legacy Bearer/max_tokens and no thinking on both paths',async()=>{
      await invokeText();await invokeVision();for(const row of requests){assert.equal(row.headers.authorization,'Bearer '+secret);assert.equal(row.headers['api-key'],undefined);assert.equal(row.body.thinking,undefined);assert.equal(row.body.max_completion_tokens,undefined);assert.equal(row.body.max_tokens,row.path.startsWith('/text')?137:211);}
    });
    await t.test('all explicit auth, output and thinking combinations reach both loopback services',async()=>{
      for(const authMode of ['bearer','api-key'])for(const outputTokenField of ['max_tokens','max_completion_tokens'])for(const thinkingMode of ['default','enabled','disabled']){
        const patch={authMode,outputTokenField,thinkingMode};textModel=await updateRecord('models',textModel.id,patch,textModel.revision,owner);visionModel=await updateRecord('models',visionModel.id,patch,visionModel.revision,owner);
        await invokeText();const result=await invokeVision();assert.equal(result.candidate.metrics.length,0);
        for(const row of requests.slice(-2)){assert.ok(['/text/v1/chat/completions','/vision/v1/chat/completions'].includes(row.path));assert.equal(row.headers[authMode==='bearer'?'authorization':'api-key'],authMode==='bearer'?'Bearer '+secret:secret);assert.equal(row.headers[authMode==='bearer'?'api-key':'authorization'],undefined);assert.equal(row.body[outputTokenField],row.path.startsWith('/text')?137:211);assert.equal(row.body[outputTokenField==='max_tokens'?'max_completion_tokens':'max_tokens'],undefined);assert.deepEqual(row.body.thinking,thinkingMode==='default'?undefined:{type:thinkingMode});assert.equal(row.body.stream,false);}
        const part=requests.at(-1)!.body.messages[1].content.find((item:any)=>item.type==='image_url');assert.deepEqual(Buffer.from(part.image_url.url.split(',')[1],'base64'),image);
      }
      const usage=await getExecutionUsage(owner,{limit:200});assert.equal(usage.items.length,requests.length);for(const model of [textModel,visionModel]){const example=requests.find(row=>row.body.model===model.data.model)!,expected=modelTokenReservation(example.body.messages,Number(model.data.maxOutputTokens)),rows=usage.items.filter(row=>row.resourceId===model.id);assert.equal(rows.length,13);assert.ok(rows.every(row=>row.reservedTokens===expected&&row.actualTokens===11&&row.status==='succeeded'));}assert.equal((await listRecords('metrics',owner)).length,0);
    });
    await t.test('invalid stored options and URLs reject before HTTP and budget reservation on either path',async()=>{
      const before=requests.length,usageBefore=(await getExecutionUsage(owner,{limit:200})).items.length;
      for(const patch of [{authMode:'both'},{outputTokenField:'unknown'},{thinkingMode:'auto'},{baseUrl:base+'/v1?ordinary=disallowed'},{baseUrl:base+'/v1#disallowed'}]){
        const valid={authMode:'api-key',outputTokenField:'max_completion_tokens',thinkingMode:'disabled'};
        textModel=await updateRecord('models',textModel.id,{...valid,baseUrl:base+'/text/v1',...patch},textModel.revision,owner);visionModel=await updateRecord('models',visionModel.id,{...valid,baseUrl:base+'/vision/v1',...patch},visionModel.revision,owner);
        for(const invoke of [invokeText,invokeVision])await assert.rejects(invoke,isCode('baseUrl' in patch?'model_endpoint_invalid':'model_protocol_invalid'));
      }
      assert.equal(requests.length,before);assert.equal((await getExecutionUsage(owner,{limit:200})).items.length,usageBefore);
    });
    await t.test('both upstream failures are sanitized without retry or forwarding redirects',async()=>{
      textModel=await updateRecord('models',textModel.id,{baseUrl:base+'/text/v1'},textModel.revision,owner);visionModel=await updateRecord('models',visionModel.id,{baseUrl:base+'/vision/v1'},visionModel.revision,owner);
      for(const next of ['unauthorized','redirect']){mode=next;const before=requests.length;for(const invoke of [invokeText,invokeVision])await assert.rejects(invoke,(error:unknown)=>{assert.equal(String(error).includes(secret),false);return !!error&&typeof error==='object'&&'status' in error&&error.status===502;});assert.equal(requests.length,before+2);}assert.equal(receiverHits,0);mode='ok';
    });
    await t.test('quota uses the same configured output limit before either remote call',async()=>{
      const current=await getExecutionPolicy(owner),next=structuredClone(current.policy);for(const [model,task] of [[textModel,'creation'],[visionModel,'analysis']] as const){const example=requests.find(row=>row.body.model===model.data.model)!;next.tasks[task].single.tokens=modelTokenReservation(example.body.messages,Number(model.data.maxOutputTokens))-1;}
      await updateExecutionPolicy(owner,{revision:current.revision,policy:next});const before=requests.length;for(const invoke of [invokeText,invokeVision])await assert.rejects(invoke,isCode('execution_budget_exceeded'));assert.equal(requests.length,before);
    });
  }finally{for(const service of [server,receiver]){service.closeAllConnections();await new Promise<void>((done,reject)=>service.close(error=>error?reject(error):done()));}}
});
