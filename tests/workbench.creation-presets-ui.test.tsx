import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {createRequire} from 'node:module';
import type {WBRecord} from '../src/components/workbench/api';

test('CreationPage keeps one preset panel through repeated reconciliation and marks a repaired default dirty',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true});
  const original=new Map<string,PropertyDescriptor|undefined>();
  for(const [name,value] of Object.entries({window:dom.window,Window:dom.window.Window,document:dom.window.document,navigator:dom.window.navigator,MutationObserver:dom.window.MutationObserver,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,DOMRect:dom.window.DOMRect,addEventListener:dom.window.addEventListener.bind(dom.window),removeEventListener:dom.window.removeEventListener.bind(dom.window),getComputedStyle:dom.window.getComputedStyle.bind(dom.window),React,IS_REACT_ACT_ENVIRONMENT:true})){
    original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});
  }
  const req=createRequire(import.meta.url);const oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};
  const {CreationPage}=req('../src/components/workbench/Creation.tsx');
  const stamp='2026-01-01T00:00:00Z',make=(id:string,kind:string,data:Record<string,unknown>):WBRecord=>({id,kind,data,revision:1,createdAt:stamp,updatedAt:stamp});
  const project=make('project-1','projects',{title:'项目',body:'原项目正文'}),variant=make('variant-1','variants',{projectId:'project-1',platform:'wechat',title:'公众号标题',body:'正文不变',theme:'editorial',typography:{size:'bad'}}),preset=make('preset-1','formatPresets',{name:'默认',platform:'wechat',theme:'editorial',typography:null});
  const store={projects:[project],variants:[variant],formatPresets:[preset],topics:[],accounts:[],models:[],articles:[]};
  const oldFetch=globalThis.fetch;const writes:Array<any>=[];globalThis.fetch=async(input,options)=>{if(options?.method==='PATCH'){writes.push(JSON.parse(String(options.body)));return new Response(JSON.stringify({item:{...variant,revision:2,data:{...variant.data,...writes.at(-1).data}}}),{status:200});}return new Response(JSON.stringify({items:[]}),{status:200});};
  const root=createRoot(dom.window.document.getElementById('root')!);
  try{
    const props={store,selection:'variant-1',ownerId:'fixture-owner',refresh:async()=>{},notify:()=>{},navigate:()=>{}};
    await act(async()=>{root.render(<CreationPage {...props}/>);await new Promise(resolve=>setTimeout(resolve,50));});
    for(let n=0;n<8;n++){await act(async()=>{root.render(<CreationPage {...props} store={{...store}}/>);await new Promise(resolve=>setTimeout(resolve,0));});assert.equal(dom.window.document.querySelectorAll('[aria-label="公众号排版预设"]').length,1);}
    const select=dom.window.document.querySelector<HTMLSelectElement>('[aria-label="公众号排版预设"] select')!;
    await act(async()=>{select.value='preset-1';select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
    const buttons=[...dom.window.document.querySelectorAll('button')];await act(async()=>buttons.find(button=>button.textContent==='应用到当前稿')!.click());
    assert.ok(dom.window.document.body.textContent?.includes('未保存'));
    await act(async()=>{buttons.find(button=>button.textContent==='保存')!.click();await new Promise(resolve=>setTimeout(resolve,20));});
    assert.equal(writes.length,1);assert.equal(writes[0].data.typography,null);assert.equal(writes[0].data.body,'正文不变');
  }finally{await act(async()=>root.unmount());globalThis.fetch=oldFetch;req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor] of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});
