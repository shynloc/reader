import {listenFetchFixture} from './helpers/fetch-fixture';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {createRecord} from '../src/lib/workbench/records';
import {preparePublicationBatch,startPublicationBatchRow} from '../src/lib/workbench/publication-batches';
import type {Actor} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','batch-mcp-test-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');Object.assign(process.env,{NODE_ENV:'test'});
const owner:Actor={id:'batch-mcp-owner',type:'owner',name:'Fixture',scopes:['*']};
test('definitive rejection after a successful platform side effect remains uncertain',async t=>{
  let mode='publish-fails';const called:string[]=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const input=chunks.length?JSON.parse(Buffer.concat(chunks).toString('utf8')):{};
    if(req.method!=='POST'){res.writeHead(405);res.end();return;}res.setHeader('Content-Type','application/json');const reply=(result:unknown)=>res.end(JSON.stringify({jsonrpc:'2.0',id:input.id,result}));
    if(input.method==='initialize'){reply({protocolVersion:input.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture-publisher',version:'1.0'}});return;}
    if(input.method?.startsWith('notifications/')){res.statusCode=202;res.end();return;}
    if(input.method==='tools/list'){const fields:Record<string,string[]>={create_draft:['title','content','thumb_media_id'],publish_draft:['media_id','confirmed'],upload_image_from_url:['url','kind']};reply({tools:Object.entries(fields).map(([name,required])=>({name,inputSchema:{type:'object',properties:Object.fromEntries(required.map(key=>[key,{type:key==='confirmed'?'boolean':'string'}])),required}}))});return;}
    if(input.method==='tools/call'){
      const name=String(input.params.name);called.push(name);
      const reject=(name==='publish_draft'&&mode==='publish-fails')||(name==='create_draft'&&mode==='draft-fails');
      const value=reject?{errcode:40001}:{media_id:name==='upload_image_from_url'?'fixture-upload':'fixture-draft'};
      reply({...(reject?{isError:true}:{}),content:[{type:'text',text:JSON.stringify(value)}]});return;
    }reply({});
  });
  await listenFetchFixture(server);const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
  try{
    const connector=await createRecord('connectors',{name:'MCP fixture',transport:'mcp',baseUrl:base,timeoutMs:2000},owner),account=await createRecord('accounts',{name:'WeChat fixture',platform:'wechat',connectorId:connector.id},owner),project=await createRecord('projects',{title:'Fixture project'},owner);
    await t.test('draft created, publication rejected: stop batch for verification',async()=>{
      const variant=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'Fixture',body:'Fixture body',cover:'native-thumb'},owner);
      const plan=(await preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'wechat-partial-draft',rows:[{variantId:variant.id,revision:variant.revision,accountId:account.id,action:'publish'}]})).batch;
      const result=await startPublicationBatchRow(owner,plan.id,'row-1',{batchRevision:plan.revision,confirmed:true});assert.equal(result.batch.rows[0].taskStatus,'failed');assert.equal(result.batch.rows[0].status,'uncertain');assert.deepEqual(called,['create_draft','publish_draft']);
    });
    await t.test('media uploaded, draft rejected: stop batch for verification',async()=>{
      mode='draft-fails';called.length=0;const variant=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'Fixture',body:'Fixture body',cover:'https://example.test/cover.png'},owner);
      const plan=(await preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'wechat-partial-media',rows:[{variantId:variant.id,revision:variant.revision,accountId:account.id,action:'draft'}]})).batch;
      const result=await startPublicationBatchRow(owner,plan.id,'row-1',{batchRevision:plan.revision,confirmed:true});assert.equal(result.batch.rows[0].taskStatus,'failed');assert.equal(result.batch.rows[0].status,'uncertain');assert.deepEqual(called,['upload_image_from_url','create_draft']);
    });
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;}
});
