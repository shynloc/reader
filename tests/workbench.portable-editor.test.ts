import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {randomBytes,randomUUID} from 'node:crypto';
import sharp from 'sharp';
import {unzipSync,zipSync,strToU8,strFromU8} from 'fflate';
import {createRecord,getRecord,updateRecord} from '../src/lib/workbench/records';
import {storeUploadedAsset,assetStoragePath,archiveAsset} from '../src/lib/workbench/assets';
import {previewEditorExport,exportEditorBundle} from '../src/lib/workbench/portable-editor';
import {parseEditorImport,editorHash,editorUnsupportedPortableImages} from '../src/lib/workbench/editor-import-parser';
import {importEditorBundle} from '../src/lib/workbench/import-editors';
import {createSourceBaseline} from '../src/lib/workbench/source-baseline';
import {createAgent} from '../src/lib/workbench/auth';
import {POST} from '../src/app/api/workbench/editor-export/route';
import {query} from '../src/lib/db';
import type {Actor} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-portable-editor-test-'));process.env.WB_MEDIA_DIR=mkdtempSync(join(process.cwd(),'var','wb-portable-media-test-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');
const owner:Actor={id:'portable-editor-owner',name:'Portable editor fixture',type:'owner',scopes:['*']};
after(async()=>{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;});
test('portable native-v3 export round trips actual originals and platform fields without credentials or execution authority',async(t)=>{
  const png=await sharp({create:{width:3,height:2,channels:4,background:{r:0,g:47,b:167,alpha:1}}}).png().toBuffer(),gif=await sharp({create:{width:2,height:2,channels:4,background:{r:255,g:72,b:0,alpha:1}}}).gif().toBuffer();
  const upload=async(bytes:Buffer,mime:string,name:string)=>storeUploadedAsset(new Request('http://fixture/assets',{method:'POST',headers:{'Content-Type':mime,'X-File-Name':encodeURIComponent(name)},body:new Uint8Array(bytes)}),owner);
  const image=await upload(png,'image/png','原始封面.png'),animation=await upload(gif,'image/gif','原始动图.gif');
  const project=await createRecord('projects',{title:'Portable fixture source',body:'Source original',context:'Only source material\n\n![资料图]('+image.data.url+')',connectorId:'NO_CONNECTOR_EXPORT',apiKey:'NO_SECRET_EXPORT'},owner);
  let variant=await createRecord('variants',{projectId:project.id,title:'Portable current title',body:'![正文说明]('+image.data.url+')\n\n<img src="'+animation.data.url+'" alt="动图说明">\n\n```text\n'+image.data.url+'\n```',platform:'wordpress',theme:'ember',summary:'平台摘要',slug:'portable-draft',tags:['AI',12],categories:['观察',7],cover:image.data.url,coverAlt:'封面说明',mediaAssets:[animation.data.url],typography:{fontPreset:'serif',size:18,lineHeight:2,paragraphGap:24,letterSpacing:0.6},sourceBaseline:await createSourceBaseline(project),remoteId:'NO_REMOTE_EXPORT',executionAuthorized:true,_publicationTrusted:true},owner);
  const request=()=>({projectId:project.id,variantId:variant.id,revision:variant.revision,projectRevision:project.revision});
  const preview=await previewEditorExport(owner,request());assert.equal(preview.canExport,true,JSON.stringify(preview.issues));assert.equal(preview.images.length,2);
  const exported=await exportEditorBundle(owner,{...request(),fingerprint:preview.fingerprint}),parsed=parseEditorImport({fileName:exported.fileName,bytes:exported.bytes}),files=unzipSync(exported.bytes),layout=JSON.parse(strFromU8(files['layout.acks.json']));
  assert.equal(parsed.source,'reader-workbench');assert.equal(parsed.platform,'wordpress');assert.equal(parsed.title,variant.data.title);assert.equal(parsed.sourceRevision,variant.revision);assert.equal(parsed.assets.length,2);assert.equal(editorHash(parsed.assets.find(asset=>asset.mime==='image/png')!.bytes!),editorHash(png));assert.equal(editorHash(parsed.assets.find(asset=>asset.mime==='image/gif')!.bytes!),editorHash(gif));
  assert.match(parsed.body,/!\[正文说明\]\(images\/img-/);assert.match(parsed.body,/alt="动图说明"/);assert.match(parsed.body,new RegExp('```text\\n'+String(image.data.url).replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'\\n```'));
  const encoded=JSON.stringify(layout);for(const forbidden of ['NO_CONNECTOR_EXPORT','NO_SECRET_EXPORT','NO_REMOTE_EXPORT','executionAuthorized','_publicationTrusted','accountId','session'])assert.equal(encoded.includes(forbidden),false,forbidden);
  assert.equal(layout.readerWorkbench.fields.coverAlt,'封面说明');assert.deepEqual(layout.readerWorkbench.fields.typography,variant.data.typography);
  await t.test('existing native import creates new draft IDs, restores originals/metadata and preserves edited imported objects',async()=>{
    const file={fileName:exported.fileName,bytes:exported.bytes},plan=await importEditorBundle(owner,file,{dryRun:true}),result=await importEditorBundle(owner,file,{fingerprint:plan.fingerprint});
    assert.notEqual(result.project.id,project.id);assert.notEqual(result.variant.id,variant.id);const restored=await getRecord('variants',result.variant.id,owner),source=await getRecord('projects',result.project.id,owner);
    assert.equal(restored.data.body,variant.data.body);assert.equal(restored.data.cover,image.data.url);assert.equal(restored.data.coverAlt,'封面说明');assert.deepEqual(restored.data.mediaAssets,[animation.data.url]);assert.deepEqual(restored.data.tags,variant.data.tags);assert.deepEqual(restored.data.categories,variant.data.categories);assert.deepEqual(restored.data.typography,variant.data.typography);assert.equal(restored.data.platform,'wordpress');assert.equal(restored.data.status,'draft');assert.equal(restored.data.accountId,null);assert.equal(restored.data.executionAuthorized,undefined);assert.equal(source.data.context,project.data.context);
    const edited=await updateRecord('variants',restored.id,{body:'Owner edited imported draft'},restored.revision,owner);await importEditorBundle(owner,file,{fingerprint:plan.fingerprint});assert.equal((await getRecord('variants',edited.id,owner)).data.body,'Owner edited imported draft');assert.equal((await query("SELECT COUNT(*)::int AS count FROM wb_records WHERE kind='tasks'")).rows[0].count,0);
  });
  await t.test('preview/revision gates and exact read scopes are enforced, including authenticated binary route',async()=>{
    const restricted:Actor={id:'portable-limited-agent',name:'Portable scope fixture',type:'agent',scopes:['projects:read']};await assert.rejects(()=>previewEditorExport(restricted,request()),(error:any)=>error.status===403);
    await assert.rejects(()=>previewEditorExport({...restricted,scopes:['projects:read','variants:read']},request()),(error:any)=>error.status===403);
    await assert.rejects(()=>exportEditorBundle(owner,request()),(error:any)=>error.code==='editor_export_preview_required');
    const agent=await createAgent(owner,{name:'Portable read fixture',scopes:['projects:read','variants:read','assets:read']}),headers={Authorization:'Bearer '+agent.token,'Content-Type':'application/json'};
    const checked=await POST(new Request('http://localhost/api/workbench/editor-export?preview=1',{method:'POST',headers,body:JSON.stringify(request())}));assert.equal(checked.status,200);const report=await checked.json();const response=await POST(new Request('http://localhost/api/workbench/editor-export',{method:'POST',headers,body:JSON.stringify({...request(),fingerprint:report.fingerprint})}));assert.equal(response.status,200);assert.match(response.headers.get('cache-control')||'',/private.*no-store/);assert.match(response.headers.get('content-type')||'',/application\/zip/);assert.equal(parseEditorImport({fileName:'route.zip',bytes:new Uint8Array(await response.arrayBuffer())}).platform,'wordpress');
    assert.equal((await POST(new Request('http://localhost/api/workbench/editor-export?preview=1',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(request())}))).status,401);
    variant=await updateRecord('variants',variant.id,{summary:'Changed after preview'},variant.revision,owner);await assert.rejects(()=>exportEditorBundle(owner,{...request(),fingerprint:preview.fingerprint}),(error:any)=>error.code==='editor_export_preview_changed');
  });
  await t.test('source-only and every current platform use the same readable native carrier',async()=>{
    for(const platform of ['wechat','x_post','x_thread','x_article','manual']){const item=await createRecord('variants',{projectId:project.id,title:'Portable '+platform,body:'Working body',platform},owner),req={projectId:project.id,variantId:item.id,revision:item.revision},plan=await previewEditorExport(owner,req),bundle=await exportEditorBundle(owner,{...req,fingerprint:plan.fingerprint});assert.equal(parseEditorImport({fileName:bundle.fileName,bytes:bundle.bytes}).platform,platform);}
    const req={projectId:project.id,revision:project.revision},plan=await previewEditorExport(owner,req),bundle=await exportEditorBundle(owner,{...req,fingerprint:plan.fingerprint}),file={fileName:bundle.fileName,bytes:bundle.bytes};const imported=await importEditorBundle(owner,file,{dryRun:true});assert.equal(imported.counts.variants,0);assert.equal(imported.variant.visible,false);
  });
  await t.test('missing, unreviewed, remote, unsupported and over-budget material is reported instead of a fake complete ZIP',async()=>{
    for(const data of [{body:'![remote](https://example.invalid/image.png)'},{body:'![remote](//example.invalid'+image.data.url+')'},{body:'![missing](/api/workbench/assets/asset-'+randomUUID()+')'},{body:'<img srcset="https://example.invalid/a.png 2x">'},{body:'<img src='+image.data.url+'>'},{body:'[下载图][original]\n\n[original]: '+image.data.url},{body:'Working',editorImport:{requiresMaterials:true}},{body:'x'.repeat(500001)},{body:Array.from({length:401},(_,i)=>'![x](/api/workbench/assets/asset-00000000-0000-4000-8000-'+String(i).padStart(12,'0')+')').join('\n')}]){const item=await createRecord('variants',{projectId:project.id,title:'Incomplete portable fixture',platform:'manual',...data},owner),req={projectId:project.id,variantId:item.id,revision:item.revision},checked=await previewEditorExport(owner,req);assert.equal(checked.canExport,false,JSON.stringify(data).slice(0,200));assert.ok(checked.issues.length);await assert.rejects(()=>exportEditorBundle(owner,{...req,fingerprint:checked.fingerprint}),(error:any)=>error.code==='editor_export_incomplete');}
    assert.equal(editorUnsupportedPortableImages('`<img src=unquoted.png>`\n\n```html\n<source srcset="x">\n```'),false);
    assert.equal(editorUnsupportedPortableImages('\\<img src=escaped.png>'),false);
    const file=await assetStoragePath(String(image.data.storageKey));try{const changed=Buffer.from(png);changed[changed.length-1]^=1;await writeFile(file,changed);assert.equal((await previewEditorExport(owner,request())).canExport,false);}finally{await writeFile(file,png);}
    await archiveAsset(image.id,image.revision,owner);assert.equal((await previewEditorExport(owner,request())).canExport,true);
  });
  await t.test('aggregate real image bytes cannot exceed the portable budget',async()=>{
    const refs:string[]=[];for(let index=0;index<4;index++){const bytes=Buffer.concat([png,Buffer.alloc(9*1024*1024-png.length,index+1)]),asset=await upload(bytes,'image/png','large-original-'+index+'.png');refs.push(String(asset.data.url));}
    const item=await createRecord('variants',{projectId:project.id,title:'Large actual originals',platform:'manual',body:refs.map((reference,index)=>`![原图${index}](${reference})`).join('\n')},owner),req={projectId:project.id,variantId:item.id,revision:item.revision},checked=await previewEditorExport(owner,req);
    assert.equal(checked.canExport,false);assert.ok(checked.issues.some(issue=>issue.code==='package_too_large'));await assert.rejects(()=>exportEditorBundle(owner,{...req,fingerprint:checked.fingerprint}),(error:any)=>error.code==='editor_export_incomplete');
  });
  await t.test('manifest/body tampering and authority fields cannot be read back as a valid portable document',()=>{
    const changed={...files,'article.md':strToU8('Tampered body')};assert.throws(()=>parseEditorImport({fileName:'tampered.zip',bytes:zipSync(changed,{level:0})}),/校验/);
    const metadata=JSON.parse(strFromU8(files['layout.acks.json']));metadata.readerWorkbench.record.executionAuthorized=true;assert.throws(()=>parseEditorImport({fileName:'authority.zip',bytes:zipSync({...files,'layout.acks.json':strToU8(JSON.stringify(metadata))},{level:0})}),/字段|版本/);
  });
});
