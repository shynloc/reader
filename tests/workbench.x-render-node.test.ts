import {test} from 'node:test';
import assert from 'node:assert/strict';
import {renderXNode,X_RENDER_MAX_PARTS} from '../src/lib/vendor/x-editor/renderNode';
import type {RenderNode} from '../src/lib/vendor/x-editor/types';

type FakeCanvas={width:number;height:number;texts:string[];getContext:(kind:string)=>unknown;toBlob:(callback:(blob:Blob|null)=>void,type:string)=>void};
function fixture(callback?:(done:(blob:Blob|null)=>void)=>void){
  const previous=Object.getOwnPropertyDescriptor(globalThis,'document'),canvases:FakeCanvas[]=[];
  const document={createElement(kind:string){assert.equal(kind,'canvas');const texts:string[]=[],ctx={font:'',textBaseline:'',fillStyle:'',strokeStyle:'',scale(){},fillRect(){},strokeRect(){},fillText(value:string){texts.push(value);},measureText(value:string){return {width:Array.from(value).length*10};}};
    const element:FakeCanvas={width:0,height:0,texts,getContext:()=>ctx,toBlob(done,type){assert.equal(type,'image/png');if(callback)callback(done);else done(new Blob([new Uint8Array([1,2,3])],{type:'image/png'}));}};canvases.push(element);return element;}};
  Object.defineProperty(globalThis,'document',{value:document,configurable:true});return {canvases,restore(){previous?Object.defineProperty(globalThis,'document',previous):delete (globalThis as any).document;}};
}
const node=(kind:'code'|'table',source:string,extra:Partial<RenderNode>={}):RenderNode=>({kind:'render',id:'b1',renderKind:kind,source,line:1,from:0,to:source.length,...extra});

test('code images paginate in source order, preserve Unicode and retain original Markdown source',async()=>{
  const env=fixture(),source=Array.from({length:40},(_,i)=>`第${i+1}行 👩‍💻`).join('\n');
  try{const parts=await renderXNode(node('code',source,{lang:'js'}));assert.equal(parts.length,2);assert.deepEqual(parts.map(p=>p.filename),['code-1.png','code-2.png']);assert.ok(parts.every(p=>p.kind==='code_png'&&p.source===source&&p.width===1440&&p.blob.type==='image/png'));
    const pages=env.canvases.slice(1);assert.ok(pages[0].texts.includes('第1行 👩‍💻'));assert.ok(pages[0].texts.includes('第36行 👩‍💻'));assert.ok(pages[1].texts.includes('第37行 👩‍💻'));assert.ok(pages[1].texts.includes('第40行 👩‍💻'));assert.ok(pages[1].texts.includes('js · 2 / 2'));
  }finally{env.restore();}
});
test('long tables repeat their header, keep row order, and never mutate the original node',async()=>{
  const env=fixture(),rows=[['名称','值'],...Array.from({length:60},(_,i)=>[`第${i+1}项`,`值${i+1} 😀`])],original=structuredClone(rows),source='| source Markdown |';
  try{const parts=await renderXNode(node('table',source,{rows}));assert.ok(parts.length>1);assert.ok(parts.every(p=>p.kind==='table_png'&&p.source===source&&p.width===1440));const pages=env.canvases.slice(1);assert.ok(pages.every(p=>p.texts.includes('名称')&&p.texts.includes('值')));const content=pages.flatMap(p=>p.texts.filter(s=>/^第\d+项$/.test(s)));assert.deepEqual(content,Array.from({length:60},(_,i)=>`第${i+1}项`));assert.deepEqual(rows,original);
  }finally{env.restore();}
});
test('invalid dimensions, excessive work and empty output fail explicitly',async()=>{
  const env=fixture();try{
    await assert.rejects(()=>renderXNode(node('table','table',{rows:[]})),/表格无效/);
    await assert.rejects(()=>renderXNode(node('table','table',{rows:[Array(11).fill('a')]})),/10 列/);
    await assert.rejects(()=>renderXNode(node('table','table',{rows:[Array(10).fill('x'.repeat(10001))]})),/内容过长/);
    await assert.rejects(()=>renderXNode(node('code','x\n'.repeat(36*X_RENDER_MAX_PARTS))),/超过 20 张/);
    await assert.rejects(()=>renderXNode(node('code','x'.repeat(100001))),/100,000/);
  }finally{env.restore();}
  const empty=fixture(done=>done(null));try{await assert.rejects(()=>renderXNode(node('code','x')),/图片生成失败/);}finally{empty.restore();}
});
test('table cell line breaks remain visible as distinct lines',async()=>{
  const env=fixture();try{await renderXNode(node('table','source',{rows:[['表头'],['第一行\n第二行']]}));const page=env.canvases[1];assert.ok(page.texts.includes('第一行'));assert.ok(page.texts.includes('第二行'));}finally{env.restore();}
});
test('abort between canvas encoding and completion never returns a partial result',async()=>{
  let complete:(blob:Blob|null)=>void=()=>{};const env=fixture(done=>{complete=done;}),controller=new AbortController();
  try{const pending=renderXNode(node('code','x'),{signal:controller.signal});controller.abort();complete(new Blob([new Uint8Array([1])],{type:'image/png'}));await assert.rejects(pending,(error:any)=>error.name==='AbortError');}finally{env.restore();}
});
