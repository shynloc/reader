import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {createRequire} from 'node:module';
import type {WBRecord} from '../src/components/workbench/api';
import {canonical} from '../src/lib/workbench/idempotency-canonical';

test('X creation generates private images and binds them to the unchanged saved Markdown',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true}),original=new Map<string,PropertyDescriptor|undefined>();
  for(const [name,value] of Object.entries({window:dom.window,Window:dom.window.Window,document:dom.window.document,navigator:dom.window.navigator,MutationObserver:dom.window.MutationObserver,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,DOMRect:dom.window.DOMRect,addEventListener:dom.window.addEventListener.bind(dom.window),removeEventListener:dom.window.removeEventListener.bind(dom.window),getComputedStyle:dom.window.getComputedStyle.bind(dom.window),React,IS_REACT_ACT_ENVIRONMENT:true})){original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});}
  const context={scale(){},fillRect(){},fillText(){},strokeRect(){},measureText(value:string){return {width:value.length*8};}};
  dom.window.HTMLCanvasElement.prototype.getContext=function(){return context as unknown as CanvasRenderingContext2D;};
  dom.window.HTMLCanvasElement.prototype.toBlob=function(callback){callback(new Blob(['synthetic-png'],{type:'image/png'}));};
  const req=createRequire(import.meta.url),oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};const {CreationPage}=req('../src/components/workbench/Creation.tsx');
  const stamp='2026-01-01T00:00:00Z',make=(id:string,kind:string,data:Record<string,unknown>):WBRecord=>({id,kind,data,revision:1,createdAt:stamp,updatedAt:stamp});
  const body='文本\n\n```js\nconst a = 1\n```\n\n| 列 | 值 |\n| --- | --- |\n| a | b |',project=make('project-1','projects',{title:'项目',body}),variant=make('variant-1','variants',{projectId:'project-1',platform:'xarticle',title:'X 稿',body}),store={projects:[project],variants:[variant],formatPresets:[],topics:[],accounts:[],models:[],articles:[]};
  const oldFetch=globalThis.fetch,uploads:string[]=[],patches:any[]=[],reviews:any[]=[];let savedVariant=variant;
  globalThis.fetch=async(input,options)=>{
    const url=String(input),headers=options?.headers as Record<string,string>|undefined;if(url.endsWith('/assets')&&options?.method==='POST'){assert.equal(headers?.['X-Workbench-Expected-Owner'],'fixture-owner');const blob=options.body as Blob,bytes=Buffer.from(await blob.arrayBuffer()),hash=createHash('sha256').update(bytes).digest('hex'),id='asset-'+randomUUID();uploads.push(id);return new Response(JSON.stringify({item:{id,data:{sha256:hash}}}),{status:201});}
    if(url.includes('/records/variants/')&&options?.method==='PATCH'){assert.equal(headers?.['X-Workbench-Expected-Owner'],'fixture-owner');const patch=JSON.parse(String(options.body));patches.push(patch);savedVariant={...variant,revision:2,data:{...variant.data,...patch.data}};return new Response(JSON.stringify({item:savedVariant}),{status:200});}
    if(url.endsWith('/x-render-review')&&options?.method==='POST'){assert.equal(headers?.['X-Workbench-Expected-Owner'],'fixture-owner');const input=JSON.parse(String(options.body));reviews.push(input);savedVariant={...savedVariant,revision:3,data:{...savedVariant.data,xRenderReview:{verification:'explicit-owner-x-render-review/1',recordId:variant.id,reviewedRecordRevision:2,acknowledgmentRecordRevision:3}}};return new Response(JSON.stringify({item:savedVariant}),{status:200});}
    return new Response(JSON.stringify({items:[]}),{status:200});
  };
  const root=createRoot(dom.window.document.getElementById('root')!);
  try{
    await act(async()=>{root.render(<CreationPage store={store} selection="variant-1" ownerId="fixture-owner" refresh={async()=>{}} notify={()=>{}} navigate={()=>{}}/>);await new Promise(resolve=>setTimeout(resolve,100));});
    const button=[...dom.window.document.querySelectorAll('button')].find(element=>element.textContent==='生成代码与表格图片')!;assert.ok(button);assert.equal(button.disabled,false);
    await act(async()=>{button.click();button.click();await new Promise(resolve=>setTimeout(resolve,150));});assert.equal(uploads.length,2);assert.equal(patches.length,1);assert.equal(patches[0].revision,1);assert.equal('body' in patches[0].data,false);const mapped=patches[0].data.xRender;assert.equal(mapped.bodySha256,createHash('sha256').update(body).digest('hex'));assert.equal(mapped.parts.length,2);assert.deepEqual(mapped.parts.flatMap((part:any)=>part.assets.map((asset:any)=>asset.id)),uploads);assert.equal(dom.window.document.querySelectorAll('[aria-label="X 长文代码和表格图片"] img').length,2);
    const checkbox=dom.window.document.querySelector<HTMLInputElement>('[aria-label="X 派生图片复核"] input[type=checkbox]')!;assert.ok(checkbox);await act(async()=>checkbox.click());const confirm=[...dom.window.document.querySelectorAll('button')].find(element=>element.textContent==='确认复核当前派生图片')!;assert.ok(confirm);await act(async()=>{confirm.click();await new Promise(resolve=>setTimeout(resolve,80));});assert.equal(reviews.length,1);assert.equal(reviews[0].revision,2);assert.equal(reviews[0].bodySha256,createHash('sha256').update(body).digest('hex'));assert.equal(reviews[0].xRenderSha256,createHash('sha256').update(canonical(mapped)).digest('hex'));
  }finally{await act(async()=>root.unmount());globalThis.fetch=oldFetch;req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor] of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});
