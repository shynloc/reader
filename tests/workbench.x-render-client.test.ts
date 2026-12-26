import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {convert} from '../src/lib/vendor/x-editor/convert';
import {sha256,type RenderedPart} from '../src/lib/vendor/x-editor/types';
import {generateXRender} from '../src/lib/workbench/x-render-client';
import {validateXRender} from '../src/lib/workbench/x-render-server';
import {formatPlatform} from '../src/lib/platform-format';

const image=(name:string):RenderedPart=>({blob:new Blob([name],{type:'image/png'}),filename:name,width:100,height:100,source:'fixture',kind:'code_png'});
test('derived image mapping keeps exact Markdown identity and ordered node pages',async()=>{
  const body='Before 😀\n\n```js\nconst x = 1;\n```\n\n| 字段 | 值 |\n| --- | --- |\n| 一 | 二 |',conversion=convert(body),uploads:string[]=[];
  const result=await generateXRender(body,conversion,async node=>node.renderKind==='code'?[image('code-1'),image('code-2')]:[image('table-1')],async(part,sha)=>{uploads.push(part.filename);return {id:'asset-'+randomUUID(),sha256:sha};},()=>{});
  assert.equal(result.bodySha256,await sha256(body));assert.deepEqual(uploads,['code-1','code-2','table-1']);assert.deepEqual(result.parts.map(part=>part.nodeId),conversion.nodes.filter(node=>node.kind==='render').map(node=>node.id));assert.deepEqual(result.parts.map(part=>part.assets.length),[2,1]);assert.equal(body.includes('const x = 1'),true);
});
test('cancelled or oversized generation does not silently associate partial images',async()=>{
  const body='```\nexample\n```',conversion=convert(body);let uploads=0,live=true;
  await assert.rejects(()=>generateXRender(body,conversion,async()=>[image('one'),image('two')],async(_part,sha)=>{uploads++;live=false;return {id:'asset-'+randomUUID(),sha256:sha};},()=>{if(!live)throw new Error('changed');}),/changed/);assert.equal(uploads,1);
  uploads=0;await assert.rejects(()=>generateXRender(body,conversion,async()=>Array.from({length:21},()=>image('page')),async(_part,sha)=>{uploads++;return {id:'asset-'+randomUUID(),sha256:sha};},()=>{}),/分页数量/);assert.equal(uploads,0);
  await assert.rejects(()=>generateXRender(body,conversion,async()=>[image('page')],async()=>({id:'asset-'+randomUUID(),sha256:'0'.repeat(64)}),()=>{}),/校验值/);
});
test('tables containing pictures, links, references or HTML fail before rendering and publication',async()=>{
  const cells=['![图片](https://example.invalid/image.png)','[链接](https://example.invalid/)','[引用][ref]','<img src="https://example.invalid/image.png">','https://example.invalid/'];
  for(const cell of cells){const body=`| 内容 |\n| --- |\n| ${cell} |\n\n[ref]: https://example.invalid/`,conversion=convert(body);assert.ok(conversion.issues.some(issue=>issue.code==='TABLE_NON_TEXT_UNSUPPORTED'&&issue.severity==='error'),cell);assert.ok(formatPlatform({title:'X fixture',body,platform:'x_article'}).issues.some(issue=>issue.code==='TABLE_NON_TEXT_UNSUPPORTED'&&issue.severity==='error'));let renders=0,uploads=0;await assert.rejects(()=>generateXRender(body,conversion,async()=>{renders++;return [image('unused')];},async(_part,sha)=>{uploads++;return {id:'asset-'+randomUUID(),sha256:sha};},()=>{}),/图片、链接或 HTML/);await assert.rejects(()=>validateXRender(body,undefined),(error:any)=>error.code==='x_render_unsupported_table');assert.equal(renders,0);assert.equal(uploads,0);}
  const normal=convert('| **粗体** | 值 |\n| --- | --- |\n| 中文 | 123 |');assert.equal(normal.issues.some(issue=>issue.code==='TABLE_NON_TEXT_UNSUPPORTED'),false);assert.ok(normal.issues.some(issue=>issue.code==='TABLE_IMAGE'&&issue.message.includes('行内样式不保留')));
});
