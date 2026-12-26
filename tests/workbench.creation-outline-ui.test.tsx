import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {createRequire} from 'node:module';
import {EditorView} from '@codemirror/view';
import {documentOutline} from '../src/lib/workbench/creation-outline';
import type {WBRecord} from '../src/components/workbench/api';

test('outline follows unsaved draft, focuses exact duplicate heading and does not trigger blur save',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true});
  const original=new Map<string,PropertyDescriptor|undefined>();
  class SyntheticWorker {onmessage:((event:{data:unknown})=>void)|null=null;onerror=null;onmessageerror=null;closed=false;postMessage(message:{id:number;source:string}){queueMicrotask(()=>{if(!this.closed)this.onmessage?.({data:{id:message.id,ok:true,headings:documentOutline(message.source)}});});}terminate(){this.closed=true;}}
  for(const [name,value] of Object.entries({window:dom.window,Window:dom.window.Window,document:dom.window.document,navigator:dom.window.navigator,MutationObserver:dom.window.MutationObserver,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,DOMRect:dom.window.DOMRect,Worker:SyntheticWorker,addEventListener:dom.window.addEventListener.bind(dom.window),removeEventListener:dom.window.removeEventListener.bind(dom.window),getComputedStyle:dom.window.getComputedStyle.bind(dom.window),React,IS_REACT_ACT_ENVIRONMENT:true})){
    original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});
  }
  const req=createRequire(import.meta.url),oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};
  const {CreationPage}=req('../src/components/workbench/Creation.tsx');
  const stamp='2026-01-01T00:00:00Z',make=(id:string,kind:string,data:Record<string,unknown>):WBRecord=>({id,kind,data,revision:1,createdAt:stamp,updatedAt:stamp});
  const body='# 同名\n\n正文\n\n## 同名',project=make('project-1','projects',{title:'合成项目',body});
  const store={projects:[project],variants:[],topics:[],accounts:[],models:[],articles:[]};
  const oldFetch=globalThis.fetch,writes:any[]=[];globalThis.fetch=async(_input,options)=>{if(options?.method==='PATCH'){const payload=JSON.parse(String(options.body));writes.push(payload);return new Response(JSON.stringify({item:{...project,revision:2,data:{...project.data,...payload.data}}}),{status:200});}return new Response(JSON.stringify({items:[]}),{status:200});};
  const root=createRoot(dom.window.document.getElementById('root')!);
  try{
    await act(async()=>{root.render(<CreationPage store={store} selection="project-1" ownerId="fixture-owner" refresh={async()=>{}} notify={()=>{}} navigate={()=>{}}/>);await new Promise(resolve=>setTimeout(resolve,30));});
    const content=dom.window.document.querySelector<HTMLElement>('.cm-content')!,view=EditorView.findFromDOM(content)!;assert.ok(view);
    const outline=dom.window.document.querySelector<HTMLDetailsElement>('.wb-document-outline')!;
    await act(async()=>{outline.querySelector<HTMLElement>('summary')!.click();await new Promise(resolve=>setTimeout(resolve,30));});
    const addition='\n\n## 未保存标题';await act(async()=>{view.dispatch({changes:{from:view.state.doc.length,insert:addition}});});
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,350));});
    const buttons=[...outline.querySelectorAll('button')];assert.equal(buttons.length,3);assert.match(buttons[2].textContent!,/未保存标题/);
    await act(async()=>{content.focus();outline.querySelector<HTMLElement>('summary')!.focus();buttons[1].click();});
    assert.equal(writes.length,0);assert.equal(view.state.doc.toString(),body+addition);assert.equal(view.state.selection.main.from,body.indexOf('## 同名'));assert.equal(view.state.selection.main.to,view.state.selection.main.from);
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,1550));});
    assert.equal(writes.length,1);assert.equal(writes[0].data.body,body+addition);
  }finally{await act(async()=>root.unmount());globalThis.fetch=oldFetch;req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor] of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});
