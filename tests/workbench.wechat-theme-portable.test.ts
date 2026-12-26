import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {createRecord,getRecord} from '../src/lib/workbench/records';
import {previewEditorExport,exportEditorBundle} from '../src/lib/workbench/portable-editor';
import {parseEditorImport} from '../src/lib/workbench/editor-import-parser';
import {importEditorBundle} from '../src/lib/workbench/import-editors';
import {wechatPortableThemeWarning} from '../src/lib/workbench/wechat-portable-compat';
import type {Actor} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});
delete process.env.DATABASE_URL;
process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-wechat-theme-portable-'));
process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');
Object.assign(process.env,{NODE_ENV:'test'});
const owner:Actor={id:'wechat-theme-portable-owner',name:'Theme portability fixture',type:'owner',scopes:['*']};
after(async()=>{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;});

test('new WeChat theme portable packages preserve Reader theme and warn about older editors',async()=>{
  const body='# 保留标题\n\n正文 **强调** 与列表。\n\n- 第一项\n- 第二项';
  const project=await createRecord('projects',{title:'主题便携测试',body,context:'合成资料'},owner);
  for(const theme of ['red-white-v1','graphite-v1','warm-orange-v1']){
    const variant=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'主题 '+theme,body,theme,typography:{size:18,lineHeight:1.9}},owner);
    const request={projectId:project.id,variantId:variant.id,revision:variant.revision,projectRevision:project.revision};
    const preview=await previewEditorExport(owner,request);assert.equal(preview.canExport,true);assert.ok(preview.warnings.includes(wechatPortableThemeWarning));
    const exported=await exportEditorBundle(owner,{...request,fingerprint:preview.fingerprint}),file={fileName:exported.fileName,bytes:exported.bytes};
    const parsed=parseEditorImport(file);assert.equal(parsed.platform,'wechat');assert.equal(parsed.body,body);assert.ok(parsed.warnings.includes(wechatPortableThemeWarning));
    const importedPreview=await importEditorBundle(owner,file,{dryRun:true});const imported=await importEditorBundle(owner,file,{fingerprint:importedPreview.fingerprint});
    const restored=await getRecord('variants',imported.variant.id,owner);assert.equal(restored.data.theme,theme);assert.equal(restored.data.body,body);assert.deepEqual(restored.data.typography,{size:18,lineHeight:1.9});
  }
  for(const theme of ['editorial','klein','ember']){
    const variant=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'旧版 '+theme,body,theme},owner);
    const request={projectId:project.id,variantId:variant.id,revision:variant.revision,projectRevision:project.revision};
    const preview=await previewEditorExport(owner,request);assert.equal(preview.warnings.includes(wechatPortableThemeWarning),false);
    const exported=await exportEditorBundle(owner,{...request,fingerprint:preview.fingerprint});assert.equal(parseEditorImport({fileName:exported.fileName,bytes:exported.bytes}).warnings.includes(wechatPortableThemeWarning),false);
  }
});
