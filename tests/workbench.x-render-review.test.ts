import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import sharp from 'sharp';
import {createRecord,getRecord,updateRecord} from '../src/lib/workbench/records';
import {storeUploadedAsset} from '../src/lib/workbench/assets';
import {reviewXRenderImport,xRenderReviewDigest,assertXRenderImportReview} from '../src/lib/workbench/x-render-review';
import {preparePublication} from '../src/lib/workbench/publishing';
import {previewBackup,restoreBackup} from '../src/lib/workbench/backup';
import {convert} from '../src/lib/vendor/x-editor/convert';
import {query} from '../src/lib/db';
import {setupOwner,createAgent} from '../src/lib/workbench/auth';
import {POST} from '../src/app/api/workbench/[...path]/route';
import type {Actor,WBRecord} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});
process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-x-review-'));
process.env.WB_MEDIA_DIR=mkdtempSync(join(process.cwd(),'var','wb-x-review-media-'));
process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');Object.assign(process.env,{NODE_ENV:'test'});
const owner:Actor={id:'owner-x-review',name:'Owner fixture',type:'owner',scopes:['*']};
const agent:Actor={id:'agent-x-review',name:'Agent fixture',type:'agent',scopes:['variants:read','variants:write','accounts:read','assets:read','publish:draft']};
const sha=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex');

test('derived import review is Owner-only, bound to the exact revision and cannot be forged by record writes',async(t)=>{
  const project=await createRecord('projects',{title:'Synthetic review project'},owner);
  const account=await createRecord('accounts',{name:'Synthetic account',platform:'x_article'},owner);
  const body='Before\n\n```js\nconst value = 1;\n```\n\nAfter',conversion=convert(body),node=conversion.nodes.find(item=>item.kind==='render')!;
  const bytes=await sharp({create:{width:3,height:3,channels:3,background:'#123456'}}).png().toBuffer();
  const asset=await storeUploadedAsset(new Request('http://localhost/assets',{method:'POST',headers:{'content-type':'image/png'},body:new Uint8Array(bytes)}),owner);
  const mapping={version:1,converterVersion:conversion.converterVersion,targetProfileVersion:conversion.targetProfileVersion,bodySha256:sha(body),parts:[{nodeId:node.id,assets:[{id:asset.id,sha256:sha(bytes)}]}]};
  const provenance={source:'reader-workbench',derivedReviewRequired:true,requiresMaterials:false,materialsReview:{verification:'forged'}};
  let variant=await createRecord('variants',{projectId:project.id,platform:'x_article',title:'Fixture',body,xRender:mapping,editorImport:provenance},owner);
  const data=(record:WBRecord)=>({variantId:record.id,revision:record.revision,bodySha256:sha(String(record.data.body||'')),xRenderSha256:xRenderReviewDigest(record.data.xRender),confirmed:true as const});
  try{
    assert.equal((variant.data.editorImport as any).requiresMaterials,true);assert.equal((variant.data.editorImport as any).materialsReview,undefined);
    await t.test('Agent and generic Owner writes cannot clear or forge review provenance',async()=>{
      for(const actor of [agent,owner])for(const patch of [{editorImport:{...provenance,requiresMaterials:false}},{editorImport:null},{editorImport:{derivedReviewRequired:false}}])await assert.rejects(()=>updateRecord('variants',variant.id,patch,variant.revision,actor),(e:any)=>e.code==='derived_review_protected');
      await assert.rejects(()=>updateRecord('variants',variant.id,{projectId:project.id,platform:'x_article',body},variant.revision,agent,{replace:true}),(e:any)=>e.code==='derived_review_protected');
      await assert.rejects(()=>reviewXRenderImport(agent,data(variant)),(e:any)=>e.code==='owner_required');
      await assert.rejects(()=>preparePublication(owner,{variantId:variant.id,revision:variant.revision,accountId:account.id,action:'draft'}),(e:any)=>e.code==='publication_materials_required');
    });
    await t.test('explicit Owner confirmation checks content, proof and saved revision',async()=>{
      await assert.rejects(()=>reviewXRenderImport(owner,{...data(variant),confirmed:false}),(e:any)=>e.code==='invalid_x_render_review');
      await assert.rejects(()=>reviewXRenderImport(owner,{...data(variant),bodySha256:'0'.repeat(64)}),(e:any)=>e.code==='x_render_review_changed');
      await assert.rejects(()=>reviewXRenderImport(owner,{...data(variant),xRenderSha256:'0'.repeat(64)}),(e:any)=>e.code==='x_render_review_changed');
      const stale=variant;variant=await updateRecord('variants',variant.id,{title:'A newer edit'},variant.revision,owner);
      await assert.rejects(()=>reviewXRenderImport(owner,data(stale)),(e:any)=>e.code==='revision_conflict');
      const before=variant;variant=await reviewXRenderImport(owner,{...data(variant),note:'Owner inspected synthetic pages'});
      assert.equal(variant.revision,before.revision+1);assert.equal((variant.data.editorImport as any).requiresMaterials,false);assert.doesNotThrow(()=>assertXRenderImportReview(variant));
      const review=(variant.data.editorImport as any).materialsReview;assert.equal(review.reviewedRecordRevision,before.revision);assert.equal(review.acknowledgmentRecordRevision,variant.revision);assert.equal(review.bodySha256,sha(body));assert.equal(review.xRenderSha256,xRenderReviewDigest(mapping));assert.equal(review.ownerId,owner.id);
      assert.equal((await query("SELECT id FROM wb_audit WHERE action='x_render.reviewed' AND resource_id=$1",[variant.id])).rows.length,1);
    });
    await t.test('copying an unreviewed mapping or supplying a forged proof cannot bypass review',async()=>{
      const proof=variant.data.xRenderReview as Record<string,unknown>;
      const copied=await createRecord('variants',{projectId:project.id,platform:'x_article',title:'Agent copy',body,xRender:mapping,xRenderReview:proof},agent);
      assert.equal(copied.data.xRenderReview,undefined);
      await assert.rejects(()=>preparePublication(agent,{variantId:copied.id,revision:copied.revision,accountId:account.id,action:'draft'}),(e:any)=>e.code==='x_render_review_required');
      await assert.rejects(()=>updateRecord('variants',copied.id,{xRenderReview:proof},copied.revision,agent),(e:any)=>e.code==='derived_review_protected');
      const alias=await createRecord('variants',{projectId:project.id,platform:'xarticle',title:'Alias copy',body,xRender:mapping},agent);
      await assert.rejects(()=>preparePublication(agent,{variantId:alias.id,revision:alias.revision,accountId:account.id,action:'draft'}),(e:any)=>e.code==='x_render_review_required');
      const reviewedAlias=await reviewXRenderImport(owner,data(alias));assert.doesNotThrow(()=>assertXRenderImportReview(reviewedAlias));
    });
    await t.test('ordinary backup restore discards derived review proofs and warns before restore',async()=>{
      const existing=await getRecord('variants',variant.id,owner),stamp='2026-10-29T00:00:00.000Z';
      const forged={...(existing.data.xRenderReview as Record<string,unknown>),recordId:'synthetic-restored-review'};
      const ordinaryData={...existing.data};delete ordinaryData.editorImport;
      const backup={version:1,records:{variants:[{id:'synthetic-restored-review',kind:'variants',revision:existing.revision,createdAt:stamp,updatedAt:stamp,data:{...existing.data,xRenderReview:forged}},{id:'synthetic-restored-copy',kind:'variants',revision:existing.revision,createdAt:stamp,updatedAt:stamp,data:{...ordinaryData,xRenderReview:{...forged,recordId:'synthetic-restored-copy'}}}]}};
      const preview=await previewBackup(owner,backup);assert.equal(preview.canRestore,true);assert.ok(preview.issues.some(issue=>issue.code==='x_render_review_reset'));
      await restoreBackup(owner,{backup,previewHash:preview.previewHash});const restored=await getRecord('variants','synthetic-restored-review',owner);
      assert.equal(restored.data.xRenderReview,undefined);assert.equal((restored.data.editorImport as any).requiresMaterials,true);assert.equal((restored.data.editorImport as any).materialsReview,undefined);assert.throws(()=>assertXRenderImportReview(restored),(e:any)=>e.code==='x_render_review_required');
      const ordinary=await getRecord('variants','synthetic-restored-copy',owner);assert.equal(ordinary.data.xRenderReview,undefined);assert.throws(()=>assertXRenderImportReview(ordinary),(e:any)=>e.code==='x_render_review_required');
    });
    await t.test('any later write invalidates the previous review and publication',async()=>{
      const reviewed=variant;variant=await updateRecord('variants',variant.id,{title:'Changed after review'},variant.revision,agent);
      assert.equal((variant.data.editorImport as any).requiresMaterials,true);assert.equal((variant.data.editorImport as any).materialsReview,undefined);assert.throws(()=>assertXRenderImportReview(variant),(e:any)=>e.code==='x_render_review_required');
      await assert.rejects(()=>preparePublication(owner,{variantId:variant.id,revision:variant.revision,accountId:account.id,action:'draft'}),(e:any)=>e.code==='publication_materials_required');
      await assert.rejects(()=>reviewXRenderImport(owner,data(reviewed)),(e:any)=>e.code==='revision_conflict');
      assert.equal((await getRecord('variants',variant.id,owner)).revision,variant.revision);
    });
    await t.test('concurrent confirmations of the same revision cannot both succeed',async()=>{
      const result=await Promise.allSettled([reviewXRenderImport(owner,data(variant)),reviewXRenderImport(owner,data(variant))]);
      assert.equal(result.filter(item=>item.status==='fulfilled').length,1);assert.equal(result.filter(item=>item.status==='rejected').length,1);
      variant=await getRecord('variants',variant.id,owner);assert.doesNotThrow(()=>assertXRenderImportReview(variant));
    });
    await t.test('HTTP route requires the expected authenticated Owner',async()=>{
      const origin='http://127.0.0.1:4177';process.env.APP_URL=origin;
      const setup=await setupOwner(new Request(origin+'/api/workbench/auth/setup',{method:'POST',headers:{origin}}),{email:'review-fixture@example.test',name:'Owner',password:'Synthetic password 2026!'}),cookie=setup.cookie.split(';')[0];
      const actualOwner:Actor={id:setup.user.id,name:setup.user.name,type:'owner',scopes:['*']},client=await createAgent(actualOwner,{name:'Agent',scopes:['variants:write']});
      const pending=await createRecord('variants',{projectId:project.id,platform:'xarticle',title:'Route fixture',body,xRender:mapping},owner);
      const invoke=(headers:Record<string,string>)=>POST(new Request(origin+'/api/workbench/x-render-review',{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(data(pending))}),{params:Promise.resolve({path:['x-render-review']})});
      const foreign=await invoke({authorization:'Bearer '+client.token,'x-workbench-expected-owner':actualOwner.id});assert.equal(foreign.status,409);
      const missing=await invoke({cookie,origin});assert.equal(missing.status,409);
      const wrong=await invoke({cookie,origin,'x-workbench-expected-owner':'other-owner'});assert.equal(wrong.status,409);
      assert.equal((await getRecord('variants',variant.id,owner)).revision,variant.revision);
      const good=await invoke({cookie,origin,'x-workbench-expected-owner':actualOwner.id});assert.equal(good.status,200);const result=await good.json();assert.equal(result.item.data.xRenderReview.ownerId,actualOwner.id);assert.equal(result.item.revision,pending.revision+1);
    });
  }finally{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;}
});
