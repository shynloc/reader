import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {createRequire} from 'node:module';
import {normalizeWechatPreset} from '../src/lib/workbench/wechat-preset';
import {wechatPortableThemeWarning} from '../src/lib/workbench/wechat-portable-compat';
import {formatPlatform} from '../src/lib/platform-format';
import {safeDisplayPreview,wechatPreviewContentError} from '../src/lib/workbench/safe-display-preview';
import type {WBRecord} from '../src/components/workbench/api';

const themeIds=['editorial','klein','ember','red-white-v1','graphite-v1','warm-orange-v1'];

test('safe output keeps ordinary WeChat styles and image attributes for every theme',()=>{
  const body='## 标题\n\n正文 **重点**\n\n![配图](/api/workbench/assets/asset-00000000-0000-0000-0000-000000000001 "描述")';
  for(const theme of themeIds){
    const input=formatPlatform({title:'标题',body,platform:'wechat',theme,typography:{size:18}}),safe=safeDisplayPreview(input.html,body,'wechat');
    assert.equal(safe.error,'',theme);const original=new JSDOM(input.html).window.document,clean=new JSDOM(safe.html).window.document;
    assert.equal(clean.querySelector('h2')?.getAttribute('style'),original.querySelector('h2')?.getAttribute('style'),theme);
    for(const name of ['src','alt','title','style'])assert.equal(clean.querySelector('img')?.getAttribute(name),original.querySelector('img')?.getAttribute(name),theme+' '+name);
    assert.equal(clean.body.textContent,original.body.textContent,theme);
  }
});

test('safe output refuses sanitization that drops WeChat content',()=>{
  const body='## 标题\n\n保留正文',html=formatPlatform({title:'标题',body,platform:'wechat',theme:'klein'}).html;
  assert.equal(wechatPreviewContentError(body,html,'formatted'),'');
  assert.match(wechatPreviewContentError(body,'<section></section>','sanitized'),/清洗无法完整保留/);
});

test('Creation blocks unsafe legacy preview, clipboard and HTML export without altering formatter bytes',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true});
  let writes=0,downloads=0;const notices:string[]=[];
  Object.defineProperty(dom.window.navigator,'clipboard',{value:{writeText:async()=>{writes++;}},configurable:true});
  const original=new Map<string,PropertyDescriptor|undefined>();
  for(const [name,value] of Object.entries({window:dom.window,Window:dom.window.Window,document:dom.window.document,navigator:dom.window.navigator,MutationObserver:dom.window.MutationObserver,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,DOMRect:dom.window.DOMRect,addEventListener:dom.window.addEventListener.bind(dom.window),removeEventListener:dom.window.removeEventListener.bind(dom.window),getComputedStyle:dom.window.getComputedStyle.bind(dom.window),React,IS_REACT_ACT_ENVIRONMENT:true})){
    original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});
  }
  const originalCreate=URL.createObjectURL;URL.createObjectURL=()=>{downloads++;return 'blob:fixture';};
  const req=createRequire(import.meta.url),oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};const {CreationPage}=req('../src/components/workbench/Creation.tsx');
  const stamp='2026-01-01T00:00:00Z',make=(id:string,kind:string,data:Record<string,unknown>):WBRecord=>({id,kind,data,revision:1,createdAt:stamp,updatedAt:stamp});
  const project=make('p','projects',{title:'项目',body:'源稿'}),body='<a title="x > <img src=x onerror=alert(1)>">hey</a>',root=createRoot(dom.window.document.getElementById('root')!);
  const oldFetch=globalThis.fetch;globalThis.fetch=async()=>new Response(JSON.stringify({items:[]}),{status:200});
  try{
    for(const theme of ['editorial','klein','ember']){
      const variant=make('v','variants',{projectId:'p',platform:'wechat',title:'标题',body,theme}),store={projects:[project],variants:[variant],formatPresets:[],topics:[],accounts:[],models:[],articles:[]};
      const originalHTML=formatPlatform({title:'标题',body,platform:'wechat',theme}).html;
      await act(async()=>{root.render(<CreationPage key={theme} store={store} selection="v" ownerId="fixture-owner" refresh={async()=>{}} notify={(message:string)=>notices.push(message)} navigate={()=>{}}/>);await new Promise(resolve=>setTimeout(resolve,80));});
      assert.match(dom.window.document.body.textContent!,/无法完整保留正文/);assert.equal(dom.window.document.querySelector('.wb-article-preview [onerror]'),null);
      for(const label of ['复制公众号 HTML','导出 HTML'])await act(async()=>{[...dom.window.document.querySelectorAll('button')].find(button=>button.textContent===label)!.click();await Promise.resolve();});
      assert.equal(writes,0);assert.equal(downloads,0);assert.match(notices.at(-1)!,/无法完整保留正文/);assert.equal(formatPlatform({title:'标题',body,platform:'wechat',theme}).html,originalHTML);
    }
  }finally{await act(async()=>root.unmount());globalThis.fetch=oldFetch;URL.createObjectURL=originalCreate;req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor] of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});

test('preset validation shares the six supported theme IDs and preserves strict values',()=>{
  for(const theme of themeIds)assert.deepEqual(normalizeWechatPreset({name:' 排版 ',platform:'wechat',theme,typography:{size:18}}),{name:'排版',platform:'wechat',theme,typography:{size:18}});
  for(const theme of ['','red-white','unknown',null,['klein']])assert.throws(()=>normalizeWechatPreset({name:'排版',platform:'wechat',theme,typography:null}),/公众号排版/);
  assert.throws(()=>normalizeWechatPreset({name:'排版',platform:'wechat',theme:'red-white-v1',typography:{size:'18px;color:red'}}));
});

test('portable export displays the server compatibility warning for the new theme',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true});
  const original=new Map<string,PropertyDescriptor|undefined>();
  for(const [name,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,HTMLElement:dom.window.HTMLElement,React,IS_REACT_ACT_ENVIRONMENT:true})){
    original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});
  }
  Object.defineProperty(dom.window.HTMLDialogElement.prototype,'showModal',{value:function(this:HTMLDialogElement){this.setAttribute('open','');},configurable:true});
  Object.defineProperty(dom.window.HTMLDialogElement.prototype,'close',{value:function(this:HTMLDialogElement){this.removeAttribute('open');},configurable:true});
  const req=createRequire(import.meta.url),oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};
  const {PortableEditorExport}=req('../src/components/workbench/PortableEditorExport.tsx');
  const oldFetch=globalThis.fetch;globalThis.fetch=async()=>new Response(JSON.stringify({canExport:true,fingerprint:'a'.repeat(64),title:'模板测试',platform:'wechat',revision:1,sourceProjectRevision:1,images:[],totalBytes:0,issues:[],warnings:[wechatPortableThemeWarning]}),{status:200});
  const root=createRoot(dom.window.document.getElementById('root')!);
  try{
    await act(async()=>root.render(<PortableEditorExport prepare={async()=>({projectId:'p',variantId:'v',revision:1,projectRevision:1})} signature="stable" notify={()=>{}}/>));
    await act(async()=>{[...dom.window.document.querySelectorAll('button')].find(button=>button.textContent?.startsWith('导出便携'))!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    assert.match(dom.window.document.body.textContent!,/旧版 Reader 或原公众号编辑器可能不支持/);
  }finally{await act(async()=>root.unmount());globalThis.fetch=oldFetch;req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor] of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});

test('Creation chooses supported styles and applies a new preset without changing the body',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true});
  let copiedHtml='',copiedPlain='';
  class FakeClipboardItem{constructor(public data:Record<string,Blob>){}}
  const clipboard={write:async(items:FakeClipboardItem[])=>{copiedHtml=await items[0].data['text/html'].text();copiedPlain=await items[0].data['text/plain'].text();},writeText:async(value:string)=>{copiedHtml=value;}};
  Object.defineProperty(dom.window.navigator,'clipboard',{value:clipboard,configurable:true});
  const original=new Map<string,PropertyDescriptor|undefined>();
  for(const [name,value] of Object.entries({window:dom.window,Window:dom.window.Window,document:dom.window.document,navigator:dom.window.navigator,ClipboardItem:FakeClipboardItem,MutationObserver:dom.window.MutationObserver,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,DOMRect:dom.window.DOMRect,addEventListener:dom.window.addEventListener.bind(dom.window),removeEventListener:dom.window.removeEventListener.bind(dom.window),getComputedStyle:dom.window.getComputedStyle.bind(dom.window),React,IS_REACT_ACT_ENVIRONMENT:true})){
    original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});
  }
  const req=createRequire(import.meta.url),oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};
  const {CreationPage}=req('../src/components/workbench/Creation.tsx');
  const stamp='2026-01-01T00:00:00Z',make=(id:string,kind:string,data:Record<string,unknown>):WBRecord=>({id,kind,data,revision:1,createdAt:stamp,updatedAt:stamp});
  const project=make('project-1','projects',{title:'项目',body:'原稿'}),variant=make('variant-1','variants',{projectId:'project-1',platform:'wechat',title:'公众号标题',body:'# 原有正文\n\n保留正文',theme:'editorial'}),preset=make('preset-1','formatPresets',{name:'红白',platform:'wechat',theme:'red-white-v1',typography:{size:18}});
  const store={projects:[project],variants:[variant],formatPresets:[preset],topics:[],accounts:[],models:[],articles:[]},writes:any[]=[];
  const oldFetch=globalThis.fetch;globalThis.fetch=async(_input,options)=>{if(options?.method==='PATCH'){writes.push(JSON.parse(String(options.body)));return new Response(JSON.stringify({item:{...variant,revision:2,data:{...variant.data,...writes.at(-1).data}}}),{status:200});}return new Response(JSON.stringify({items:[]}),{status:200});};
  const root=createRoot(dom.window.document.getElementById('root')!);
  try{
    await act(async()=>{root.render(<CreationPage store={store} selection="variant-1" ownerId="fixture-owner" refresh={async()=>{}} notify={()=>{}} navigate={()=>{}}/>);await new Promise(resolve=>setTimeout(resolve,50));});
    const themeLabel=[...dom.window.document.querySelectorAll('label')].find(label=>label.textContent?.startsWith('公众号排版'))!;
    const themeSelect=themeLabel.querySelector('select')!;assert.deepEqual([...themeSelect.options].map(option=>option.value),themeIds);
    const presetSelect=dom.window.document.querySelector<HTMLSelectElement>('[aria-label="公众号排版预设"] select')!;
    await act(async()=>{presetSelect.value='preset-1';presetSelect.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
    await act(async()=>{[...dom.window.document.querySelectorAll('button')].find(button=>button.textContent==='应用到当前稿')!.click();});
    assert.equal(themeSelect.value,'red-white-v1');assert.match(dom.window.document.body.textContent!,/未保存/);
    for(const theme of themeIds){
      await act(async()=>{themeSelect.value=theme;themeSelect.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
      copiedHtml='';copiedPlain='';
      await act(async()=>{[...dom.window.document.querySelectorAll('button')].find(button=>button.textContent==='复制公众号 HTML')!.click();});
      const expected=formatPlatform({title:'公众号标题',body:'# 原有正文\n\n保留正文',platform:'wechat',theme,cover:'',summary:'',typography:{size:18}});
      assert.equal(copiedHtml,expected.html,theme);assert.equal(copiedPlain,variant.data.body,theme);
    }
    await act(async()=>{themeSelect.value='red-white-v1';themeSelect.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
    delete (clipboard as {write?:unknown}).write;
    copiedHtml='';
    await act(async()=>{[...dom.window.document.querySelectorAll('button')].find(button=>button.textContent==='复制公众号 HTML')!.click();});
    assert.equal(copiedHtml,formatPlatform({title:'公众号标题',body:'# 原有正文\n\n保留正文',platform:'wechat',theme:'red-white-v1',cover:'',summary:'',typography:{size:18}}).html);
    await act(async()=>{[...dom.window.document.querySelectorAll('button')].find(button=>button.textContent==='保存')!.click();await new Promise(resolve=>setTimeout(resolve,20));});
    assert.equal(writes.length,1);assert.equal(writes[0].data.theme,'red-white-v1');assert.equal(writes[0].data.body,variant.data.body);
    await act(async()=>{[...dom.window.document.querySelectorAll('button')].find(button=>button.textContent==='用正文标题作为稿件标题')!.click();});
    const titleLabel=[...dom.window.document.querySelectorAll('label')].find(label=>label.textContent?.startsWith('稿件标题'))!;
    assert.equal(titleLabel.querySelector('input')?.value,'原有正文');
    copiedHtml='';await act(async()=>{[...dom.window.document.querySelectorAll('button')].find(button=>button.textContent==='复制公众号 HTML')!.click();});
    assert.equal(copiedHtml,formatPlatform({title:'原有正文',body:'保留正文',platform:'wechat',theme:'red-white-v1',cover:'',summary:'',typography:{size:18}}).html);
    assert.equal(project.data.body,'原稿');
  }finally{await act(async()=>root.unmount());globalThis.fetch=oldFetch;req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor] of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});
