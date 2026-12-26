import {listenFetchFixture} from './helpers/fetch-fixture';
import {after,test} from 'node:test';
import {createServer} from 'node:http';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import sharp from 'sharp';
import {strFromU8,strToU8,unzipSync,zipSync} from 'fflate';
import {createRecord,getRecord,updateRecord} from '../src/lib/workbench/records';
import {storeUploadedAsset} from '../src/lib/workbench/assets';
import {previewEditorExport,exportEditorBundle} from '../src/lib/workbench/portable-editor';
import {parseEditorImport,editorHash} from '../src/lib/workbench/editor-import-parser';
import {importEditorBundle} from '../src/lib/workbench/import-editors';
import {validateXRender} from '../src/lib/workbench/x-render-server';
import {preparePublication} from '../src/lib/workbench/publishing';
import {reviewXRenderImport,xRenderReviewDigest} from '../src/lib/workbench/x-render-review';
import {convert} from '../src/lib/vendor/x-editor/convert';
import {query} from '../src/lib/db';
import type {Actor} from '../src/lib/workbench/types';
import type {XRender} from '../src/lib/workbench/x-render-shared';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-portable-x-'));process.env.WB_MEDIA_DIR=mkdtempSync(join(process.cwd(),'var','wb-portable-x-media-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');Object.assign(process.env,{NODE_ENV:'test'});
const owner:Actor={id:'portable-x-owner',name:'Isolated fixture',type:'owner',scopes:['*']};
after(async()=>{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;});

test('X derived PNG v2 round trip retains Markdown and safely rebinds duplicate pages',async(t)=>{
  const make=async(colour:string)=>sharp({create:{width:8,height:5,channels:3,background:colour}}).png().toBuffer(),ordinary=await make('#e84921'),derived=await make('#002fa7');
  const upload=(value:Buffer,name:string)=>storeUploadedAsset(new Request('http://fixture/assets',{method:'POST',headers:{'content-type':'image/png','x-file-name':name},body:new Uint8Array(value)}),owner);
  const original=await upload(ordinary,'original.png'),pageA=await upload(derived,'page-a.png'),pageB=await upload(derived,'page-b.png');
  const body=`![普通图片](${original.data.url})\n\n\`\`\`js\nconsole.log('fixture');\n\`\`\`\n\n| 姓名 | 结果 |\n| --- | --- |\n| 合成 | 通过 |`,conversion=convert(body),nodes=conversion.nodes.filter(node=>node.kind==='render');assert.equal(nodes.length,2);
  const mapping:XRender={version:1,converterVersion:conversion.converterVersion,targetProfileVersion:conversion.targetProfileVersion,bodySha256:editorHash(body),parts:[{nodeId:nodes[0].id,assets:[{id:pageA.id,sha256:editorHash(derived)},{id:pageB.id,sha256:editorHash(derived)}]},{nodeId:nodes[1].id,assets:[{id:pageA.id,sha256:editorHash(derived)}]}]};
  const project=await createRecord('projects',{title:'Portable X fixture',body:'Source fixture',context:'Fixture context'},owner),variant=await createRecord('variants',{projectId:project.id,platform:'x_article',title:'Portable X',body,xRender:mapping},owner),request={projectId:project.id,variantId:variant.id,revision:variant.revision};
  const noAssets:Actor={id:'fixture-agent',name:'Fixture agent',type:'agent',scopes:['projects:read','variants:read']};
  const codeOnlyBody='```js\n1\n```',codeOnlyConversion=convert(codeOnlyBody),codeOnlyNode=codeOnlyConversion.nodes.find(node=>node.kind==='render')!;
  const codeOnly=await createRecord('variants',{projectId:project.id,platform:'x_article',title:'Derived permission',body:codeOnlyBody,xRender:{version:1,converterVersion:codeOnlyConversion.converterVersion,targetProfileVersion:codeOnlyConversion.targetProfileVersion,bodySha256:editorHash(codeOnlyBody),parts:[{nodeId:codeOnlyNode.id,assets:[{id:pageA.id,sha256:editorHash(derived)}]}]}},owner);
  await assert.rejects(()=>previewEditorExport(noAssets,{projectId:project.id,variantId:codeOnly.id,revision:codeOnly.revision}),(error:any)=>error.status===403);
  const preview=await previewEditorExport(owner,request);assert.equal(preview.canExport,true,JSON.stringify(preview.issues));assert.equal(preview.images.length,2);assert.ok(preview.warnings.some(value=>value.includes('派生 PNG 已包含')));
  const exported=await exportEditorBundle(owner,{...request,fingerprint:preview.fingerprint}),file={fileName:exported.fileName,bytes:exported.bytes},files=unzipSync(exported.bytes),layout=JSON.parse(strFromU8(files['layout.acks.json']));
  assert.equal(layout.readerWorkbench.version,2);assert.notEqual(layout.readerWorkbench.bodySha256,editorHash(body));assert.equal(layout.readerWorkbench.xRender.parts[0].assets.length,2);assert.equal(layout.readerWorkbench.xRender.parts[0].assets[0].path,layout.readerWorkbench.xRender.parts[0].assets[1].path);
  const parsed=parseEditorImport(file);assert.equal(parsed.platform,'x_article');assert.equal(parsed.assets.length,2);assert.match(parsed.body,/```js\nconsole\.log\('fixture'\);\n```/);
  await t.test('tampered PNG, missing page, stale format versions and node mappings fail before import',()=>{
    const imagePath=layout.readerWorkbench.xRender.parts[0].assets[0].path,altered={...files,[imagePath]:new Uint8Array([1,2,3])};assert.throws(()=>parseEditorImport({fileName:'tampered.zip',bytes:zipSync(altered,{level:0})}),/校验/);
    const missing={...files};delete missing[imagePath];assert.throws(()=>parseEditorImport({fileName:'missing.zip',bytes:zipSync(missing,{level:0})}),/清单|缺少|图片/);
    for(const [field,value] of [['converterVersion','obsolete'],['targetProfileVersion','obsolete']] as const){const copy=JSON.parse(strFromU8(files['layout.acks.json']));copy.readerWorkbench.xRender[field]=value;assert.throws(()=>parseEditorImport({fileName:'version.zip',bytes:zipSync({...files,'layout.acks.json':strToU8(JSON.stringify(copy))},{level:0})}),/版本|改变|映射/);}
    const changed=JSON.parse(strFromU8(files['layout.acks.json']));changed.readerWorkbench.xRender.parts[0].nodeId='b999';assert.throws(()=>parseEditorImport({fileName:'node.zip',bytes:zipSync({...files,'layout.acks.json':strToU8(JSON.stringify(changed))},{level:0})}),/顺序|无效/);
  });
  await t.test('after an isolated destination reset, v2 remaps originals and creates distinct IDs for identical pages',async()=>{
    assert.match(process.env.LOCAL_PGLITE_PATH!,/wb-portable-x-/);await query('DELETE FROM wb_records WHERE kind=$1 AND id=ANY($2::text[])',['assets',[original.id,pageA.id,pageB.id]]);
    const plan=await importEditorBundle(owner,file,{dryRun:true});assert.equal(plan.counts.assets,3);assert.ok(plan.warnings.some(value=>value.includes('人工核对')));
    const done=await importEditorBundle(owner,file,{fingerprint:plan.fingerprint}),restored=await getRecord('variants',done.variant.id,owner),parsedMapping=restored.data.xRender as XRender;
    assert.equal(restored.data.platform,'x_article');assert.match(String(restored.data.body),/```js\nconsole\.log\('fixture'\);\n```/);assert.notEqual(restored.data.body,parsed.body);assert.equal(parsedMapping.bodySha256,editorHash(String(restored.data.body)));assert.notEqual(parsedMapping.parts[0].assets[0].id,parsedMapping.parts[0].assets[1].id);assert.equal(parsedMapping.parts[0].assets[0].sha256,parsedMapping.parts[0].assets[1].sha256);
    assert.equal((restored.data.editorImport as any).requiresMaterials,true);assert.equal((restored.data.editorImport as any).derivedReviewRequired,true);
    const verified=await validateXRender(String(restored.data.body),parsedMapping);assert.equal(verified.assets.size,2);assert.deepEqual(verified.mapping,parsedMapping);
    const calls:Array<{name:string;arguments:Record<string,any>}>=[];
    const server=createServer(async(req,res)=>{const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));res.setHeader('content-type','application/json');if(req.method!=='POST'){res.statusCode=405;res.end('{}');return;}const request=JSON.parse(Buffer.concat(chunks).toString()),reply=(result:unknown)=>res.end(JSON.stringify({jsonrpc:'2.0',id:request.id,result}));
      if(request.method==='initialize'){reply({protocolVersion:request.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}});return;}
      if(request.method.startsWith('notifications/')){res.statusCode=202;res.end();return;}
      if(request.method==='tools/list'){reply({tools:[{name:'upload_media',inputSchema:{type:'object',properties:{media_base64:{type:'string'},media_type:{type:'string'},filename:{type:'string'}},required:['media_base64','media_type']}},{name:'create_article_draft',inputSchema:{type:'object',properties:{title:{type:'string'},content_state:{type:'object'}},required:['title','content_state']}}]});return;}
      if(request.method==='tools/call'){calls.push(request.params);reply({content:[{type:'text',text:JSON.stringify(request.params.name==='upload_media'?{media_id:'media-'+calls.length}:{article_id:'fixture'})}]});return;}reply({});});
    await listenFetchFixture(server);
    let reviewed=restored;
    try{
      const connector=await createRecord('connectors',{name:'Local fixture',transport:'mcp',baseUrl:'http://127.0.0.1:'+(server.address() as {port:number}).port},owner),account=await createRecord('accounts',{name:'Local fixture',platform:'x_article',connectorId:connector.id},owner);
      await assert.rejects(()=>preparePublication(owner,{variantId:restored.id,revision:restored.revision,accountId:account.id,action:'draft'}),(error:any)=>error.code==='publication_materials_required');assert.equal(calls.length,0);
      await reviewXRenderImport(owner,{variantId:restored.id,revision:restored.revision,bodySha256:editorHash(String(restored.data.body)),xRenderSha256:xRenderReviewDigest(restored.data.xRender),confirmed:true,note:'Synthetic review'});reviewed=await getRecord('variants',restored.id,owner);
      const result=await preparePublication(owner,{variantId:reviewed.id,revision:reviewed.revision,accountId:account.id,action:'draft'});assert.equal(result.item.data.status,'draft');
      assert.deepEqual(calls.filter(call=>call.name==='upload_media').map(call=>call.arguments.media_base64),[ordinary,derived,derived].map(value=>value.toString('base64')));
      const draft=calls.find(call=>call.name==='create_article_draft')!;assert.deepEqual(draft.arguments.content_state.entities.filter((entity:any)=>entity.value.type==='image').map((entity:any)=>entity.value.data.media_items[0].media_id),['media-1','media-2','media-3','media-2']);
    }finally{await new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections();});}
    const edited=await updateRecord('variants',reviewed.id,{body:'Owner edit'},reviewed.revision,owner);await importEditorBundle(owner,file,{fingerprint:plan.fingerprint});assert.equal((await getRecord('variants',edited.id,owner)).data.body,'Owner edit');
  });
  await t.test('derived PNGs count toward the full portable bundle byte limit',async()=>{
    const code='```js\n1\n```',conversion=convert(code),node=conversion.nodes.find(item=>item.kind==='render')!,bigPages:Array<{id:string;sha256:string}>=[];
    for(let index=0;index<4;index++){const bytes=Buffer.concat([derived,Buffer.alloc(9*1024*1024,index+1)]),asset=await upload(bytes,`large-${index}.png`);bigPages.push({id:asset.id,sha256:editorHash(bytes)});}
    const item=await createRecord('variants',{projectId:project.id,platform:'x_article',title:'Budget fixture',body:code,xRender:{version:1,converterVersion:conversion.converterVersion,targetProfileVersion:conversion.targetProfileVersion,bodySha256:editorHash(code),parts:[{nodeId:node.id,assets:bigPages}]}},owner),report=await previewEditorExport(owner,{projectId:project.id,variantId:item.id,revision:item.revision});
    assert.equal(report.canExport,false);assert.ok(report.issues.some(issue=>issue.code==='package_too_large'));
  });
  await t.test('missing or outdated generated mapping never silently produces a complete v2 bundle',async()=>{
    const missing=await createRecord('variants',{projectId:project.id,platform:'x_article',title:'No derived',body:'```js\n1\n```'},owner),req={projectId:project.id,variantId:missing.id,revision:missing.revision},check=await previewEditorExport(owner,req);assert.equal(check.canExport,true);assert.ok(check.warnings.some(value=>value.includes('尚无派生图片')));const bundle=await exportEditorBundle(owner,{...req,fingerprint:check.fingerprint});assert.equal(JSON.parse(strFromU8(unzipSync(bundle.bytes)['layout.acks.json'])).readerWorkbench.version,1);
    const stale=await createRecord('variants',{projectId:project.id,platform:'x_article',title:'Stale',body,xRender:{...mapping,targetProfileVersion:'obsolete'}},owner),bad=await previewEditorExport(owner,{projectId:project.id,variantId:stale.id,revision:stale.revision});assert.equal(bad.canExport,false);assert.ok(bad.issues.some(issue=>issue.code==='x_render_invalid'));
  });
});
