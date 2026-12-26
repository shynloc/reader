import {listenFetchFixture} from './helpers/fetch-fixture';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import sharp from 'sharp';
import {createRecord,updateRecord,getRecord} from '../src/lib/workbench/records';
import {assetStoragePath,storeUploadedAsset} from '../src/lib/workbench/assets';
import {executePublicationTask,preparePublication} from '../src/lib/workbench/publishing';
import {convert} from '../src/lib/vendor/x-editor/convert';
import {reviewXRenderImport,xRenderReviewDigest} from '../src/lib/workbench/x-render-review';
import {query} from '../src/lib/db';
import {canonical} from '../src/lib/workbench/idempotency-canonical';
import type {Actor,WBRecord} from '../src/lib/workbench/types';
import type {XRender} from '../src/lib/workbench/x-render-shared';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-x-render-'));process.env.WB_MEDIA_DIR=mkdtempSync(join(process.cwd(),'var','wb-x-render-media-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');Object.assign(process.env,{NODE_ENV:'test'});
const owner:Actor={id:'x-render-owner',type:'owner',name:'Isolated X fixture',scopes:['*']},sha=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex');

test('X article derived images freeze, validate and upload in source order using only a local mock MCP',async(t)=>{
  const calls:Array<{name:string;arguments:Record<string,any>}>=[];let initialized=0,onInitialize:(()=>Promise<void>)|undefined;
  const server=createServer(async(req,res)=>{const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));res.setHeader('content-type','application/json');if(req.method!=='POST'){res.statusCode=405;res.end('{}');return;}const body=JSON.parse(Buffer.concat(chunks).toString()),reply=(result:unknown)=>res.end(JSON.stringify({jsonrpc:'2.0',id:body.id,result}));
    if(body.method==='initialize'){initialized++;if(onInitialize){const action=onInitialize;onInitialize=undefined;await action();}reply({protocolVersion:body.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'local-x-render-fixture',version:'1'}});return;}
    if(body.method.startsWith('notifications/')){res.statusCode=202;res.end();return;}
    if(body.method==='tools/list'){reply({tools:[{name:'upload_media',inputSchema:{type:'object',properties:{media_base64:{type:'string'},media_type:{type:'string'},filename:{type:'string'}},required:['media_base64','media_type']}},{name:'create_article_draft',inputSchema:{type:'object',properties:{title:{type:'string'},content_state:{type:'object'},publish:{type:'boolean'}},required:['title','content_state']}},{name:'publish_article',inputSchema:{type:'object',properties:{article_id:{type:'string'}},required:['article_id']}}]});return;}
    if(body.method==='tools/call'){calls.push(body.params);const result=body.params.name==='upload_media'?{media_id:'media-'+calls.length}:body.params.name==='create_article_draft'?{article_id:'article-fixture'}:{post_id:'post-fixture'};reply({content:[{type:'text',text:JSON.stringify(result)}]});return;}reply({});
  });
  await listenFetchFixture(server);const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
  try{
    const connector=await createRecord('connectors',{name:'Fixture',transport:'mcp',baseUrl:base},owner),account=await createRecord('accounts',{name:'Fixture',platform:'x_article',connectorId:connector.id},owner),project=await createRecord('projects',{title:'Fixture project'},owner);
    const body='引言\n\n```js\nconsole.log("A")\n```\n\n中间\n\n| 列一 | 列二 |\n| --- | --- |\n| A | B |\n\n结尾',nodes=convert(body).nodes.filter(node=>node.kind==='render');assert.equal(nodes.length,2);
    const bytes:Buffer[]=[],assets:WBRecord[]=[];
    for(const colour of ['#002fa7','#e84921','#000000']){const image=await sharp({create:{width:3,height:2,channels:3,background:colour}}).png().toBuffer();bytes.push(image);assets.push(await storeUploadedAsset(new Request('http://127.0.0.1/api/workbench/assets',{method:'POST',headers:{'content-type':'image/png','x-file-name':'fixture.png'},body:new Uint8Array(image)}),owner));}
    const mapping:XRender={version:1,converterVersion:convert(body).converterVersion,targetProfileVersion:convert(body).targetProfileVersion,bodySha256:sha(body),parts:[{nodeId:nodes[0].id,assets:[{id:assets[0].id,sha256:sha(bytes[0])},{id:assets[1].id,sha256:sha(bytes[1])}]},{nodeId:nodes[1].id,assets:[{id:assets[2].id,sha256:sha(bytes[2])}]}]};
    let variant=await createRecord('variants',{projectId:project.id,platform:'x_article',title:'Fixture X article',body,xRender:mapping},owner);
    const review=(item:WBRecord)=>reviewXRenderImport(owner,{variantId:item.id,revision:item.revision,bodySha256:sha(String(item.data.body||'')),xRenderSha256:xRenderReviewDigest(item.data.xRender),confirmed:true});
    variant=await review(variant);
    const prepare=(item:WBRecord,extra:Record<string,unknown>={})=>preparePublication(owner,{variantId:item.id,revision:item.revision,accountId:account.id,action:'draft',...extra});
    await t.test('missing, stale, reordered, malformed, duplicated and hash-mismatched derivations block before connector discovery',async()=>{
      const cases:unknown[]=[undefined,{...mapping,converterVersion:'retired'},{...mapping,targetProfileVersion:'retired'},{...mapping,bodySha256:'0'.repeat(64)},{...mapping,parts:[...mapping.parts].reverse()},{...mapping,parts:[mapping.parts[0]]},{...mapping,extra:true},{...mapping,parts:[{...mapping.parts[0],assets:[mapping.parts[0].assets[0],mapping.parts[0].assets[0]]},mapping.parts[1]]},{...mapping,parts:[{...mapping.parts[0],assets:[{...mapping.parts[0].assets[0],sha256:'0'.repeat(64)}]},mapping.parts[1]]}];
      for(const xRender of cases){const item=await createRecord('variants',{projectId:project.id,platform:'x_article',title:'Invalid fixture',body,...(xRender===undefined?{}:{xRender})},owner);await assert.rejects(()=>prepare(item),(error:any)=>error.status===409);assert.equal(initialized,0);assert.equal(calls.length,0);}
      const missing=await createRecord('variants',{projectId:project.id,platform:'x_article',title:'Missing file',body,xRender:{...mapping,parts:[{...mapping.parts[0],assets:[{id:'asset-11111111-1111-1111-1111-111111111111',sha256:'0'.repeat(64)}]},mapping.parts[1]]}},owner);await assert.rejects(()=>prepare(missing));assert.equal(initialized,0);
      const noAssets:Actor={id:'agent',name:'Agent',type:'agent',scopes:['variants:read','accounts:read','connectors:read','publish:draft']};await assert.rejects(()=>preparePublication(noAssets,{variantId:variant.id,revision:variant.revision,accountId:account.id,action:'draft'}),(error:any)=>error.status===403&&error.code==='insufficient_scope');assert.equal(initialized,0);
    });
    await t.test('a revision changed during connector discovery cannot create or send a stale snapshot',async()=>{
      const item=await review(await createRecord('variants',{projectId:project.id,platform:'x_article',title:'Concurrent fixture',body,xRender:mapping},owner)),before=calls.length;
      onInitialize=async()=>{await updateRecord('variants',item.id,{body:'Later edit'},item.revision,owner);};
      await assert.rejects(()=>prepare(item),(error:any)=>error.status===409&&error.code==='revision_conflict');assert.equal(calls.length,before);
    });
    await t.test('frozen mapping survives later edits and uploads derived pages in order',async()=>{
      const scheduled=await prepare(variant,{action:'schedule',scheduledAt:new Date(Date.now()+60000).toISOString()});assert.equal(scheduled.item.data.status,'scheduled');assert.deepEqual((scheduled.item.data.snapshot as any).xRender,mapping);
      variant=await updateRecord('variants',variant.id,{body:'Changed current draft'},variant.revision,owner);
      await query("UPDATE wb_records SET data=jsonb_set(data,'{scheduledAt}',$2::jsonb) WHERE id=$1",[scheduled.item.id,JSON.stringify(new Date(Date.now()-1000).toISOString())]);
      const path=await assetStoragePath(String(assets[0].data.storageKey)),replacement=await sharp({create:{width:3,height:2,channels:3,background:'#ff0000'}}).png().toBuffer();
      onInitialize=async()=>{await writeFile(path,replacement);assets[0]=await updateRecord('assets',assets[0].id,{sha256:sha(replacement),size:replacement.length},assets[0].revision,owner);};
      const done=await executePublicationTask(scheduled.item.id,owner);assert.equal(done.item.data.status,'published');assert.deepEqual((await getRecord('tasks',done.item.id,owner)).data.snapshot,scheduled.item.data.snapshot);
      const uploaded=calls.filter(call=>call.name==='upload_media');assert.equal(uploaded.length,3);assert.deepEqual(uploaded.map(call=>call.arguments.media_base64),bytes.map(value=>value.toString('base64')));
      const draft=calls.find(call=>call.name==='create_article_draft')!;assert.ok(draft);const state=draft.arguments.content_state,images=state.entities.filter((entity:any)=>entity.value.type==='image');assert.deepEqual(images.map((entity:any)=>entity.value.data.media_items[0].media_id),['media-1','media-2','media-3']);assert.equal(state.blocks.filter((block:any)=>block.type==='atomic').length,3);assert.equal((done.item.data.snapshot as any).body,body);
      await writeFile(path,bytes[0]);assets[0]=await updateRecord('assets',assets[0].id,{sha256:sha(bytes[0]),size:bytes[0].length},assets[0].revision,owner);
    });
    await t.test('an older frozen converter version fails without rewriting its snapshot or contacting the connector',async()=>{
      const item=await review(await createRecord('variants',{projectId:project.id,platform:'x_article',title:'Old version fixture',body,xRender:mapping},owner)),scheduled=await prepare(item,{action:'schedule',scheduledAt:new Date(Date.now()+60000).toISOString()});
      const oldSnapshot={...(scheduled.item.data.snapshot as any),xRender:{...mapping,converterVersion:'1.0.1-reader'}},oldHash=sha(canonical(oldSnapshot)),beforeInit=initialized,beforeCalls=calls.length;
      await query("UPDATE wb_records SET data=jsonb_set(jsonb_set(jsonb_set(data,'{snapshot}',$2::jsonb),'{snapshotHash}',to_jsonb($3::text)),'{scheduledAt}',$4::jsonb) WHERE id=$1",[scheduled.item.id,JSON.stringify(oldSnapshot),oldHash,JSON.stringify(new Date(Date.now()-1000).toISOString())]);
      const failed=await executePublicationTask(scheduled.item.id,owner);assert.equal(failed.item.data.status,'failed');assert.match(String(failed.item.data.message),/重新生成并复核图片.*新建发布任务/);assert.deepEqual(failed.item.data.snapshot,oldSnapshot);assert.equal(failed.item.data.snapshotHash,oldHash);assert.equal(initialized,beforeInit);assert.equal(calls.length,beforeCalls);
    });
    await t.test('captured asset corruption after scheduling blocks before connector or uploads',async()=>{
      const item=await review(await createRecord('variants',{projectId:project.id,platform:'x_article',title:'Fixture corrupt',body,xRender:mapping},owner)),scheduled=await prepare(item,{action:'schedule',scheduledAt:new Date(Date.now()+60000).toISOString()}),beforeInit=initialized,beforeCalls=calls.length;
      await query("UPDATE wb_records SET data=jsonb_set(data,'{sha256}',to_jsonb($2::text)) WHERE id=$1",[assets[0].id,'0'.repeat(64)]);
      await query("UPDATE wb_records SET data=jsonb_set(data,'{scheduledAt}',$2::jsonb) WHERE id=$1",[scheduled.item.id,JSON.stringify(new Date(Date.now()-1000).toISOString())]);
      const failed=await executePublicationTask(scheduled.item.id,owner);assert.equal(failed.item.data.status,'failed');assert.equal(initialized,beforeInit);assert.equal(calls.length,beforeCalls);
    });
  }finally{await new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections();});const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;}
});
