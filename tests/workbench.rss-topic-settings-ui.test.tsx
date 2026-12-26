import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import {createRequire} from 'node:module';

test('RSS settings lead to unified reading management that edits the effective topic and preserves historical behavior',async()=>{
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true}),original=new Map<string,PropertyDescriptor|undefined>();
 for(const [name,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,MutationObserver:dom.window.MutationObserver,FormData:dom.window.FormData,React,IS_REACT_ACT_ENVIRONMENT:true})){original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});}
 Object.defineProperty(dom.window.HTMLDialogElement.prototype,'showModal',{value:function(this:HTMLDialogElement){this.setAttribute('open','');},configurable:true});
 Object.defineProperty(dom.window.HTMLDialogElement.prototype,'close',{value:function(this:HTMLDialogElement){this.removeAttribute('open');},configurable:true});
 const req=createRequire(import.meta.url),{createRoot}=req('react-dom/client'),oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};
 const {SettingsPage}=req('../src/components/workbench/Operations.tsx'),{ReadingPage}=req('../src/components/workbench/ReadingTopics.tsx'),oldFetch=globalThis.fetch,sent:any[]=[],destinations:string[][]=[];
 globalThis.fetch=async(_input,options)=>{sent.push(JSON.parse(String(options?.body)));return new Response(JSON.stringify({item:{id:'fixture'}}),{status:200});};
 const root=createRoot(dom.window.document.getElementById('root')!),stamp='2025-01-01T00:00:00Z';
 try{
  for(const sample of [{readingTopic:'Current topic',topic:'Stale legacy',shown:'Current topic',write:'Updated topic'},{topic:'Legacy only',shown:'Legacy only',write:'Fresh topic'},{readingTopic:'Old topic',topic:'Legacy topic',shown:'Old topic',write:''}]){
   const source={id:'fixture',kind:'sources',revision:2,createdAt:stamp,updatedAt:stamp,data:{name:'Fixture feed',url:'https://example.test/feed',enabled:true,intervalMinutes:60,...sample}};
   await act(async()=>root.render(<SettingsPage store={{sources:[source]}} refresh={async()=>{}} notify={()=>{}} navigate={(...destination:string[])=>destinations.push(destination)}/>));
   const tab=[...dom.window.document.querySelectorAll('button')].find(button=>button.textContent==='RSS 订阅');assert.ok(tab);await act(async()=>tab.click());
   const manage=[...dom.window.document.querySelectorAll('button')].find(button=>button.textContent==='打开 RSS 订阅管理');assert.ok(manage);await act(async()=>manage.click());assert.deepEqual(destinations.at(-1),['read','rss']);
   await act(async()=>root.render(<ReadingPage ownerId="fixture-owner" store={{sources:[source]}} selection="rss" refresh={async()=>{}} notify={()=>{}} navigate={()=>{}}/>));
   const edit=[...dom.window.document.querySelectorAll('button')].find(button=>button.textContent==='编辑');assert.ok(edit);await act(async()=>edit.click());
   const form=dom.window.document.querySelector('dialog[aria-label="编辑 RSS 订阅"] form')!,input=form.querySelector('input[name=readingTopic]') as HTMLInputElement;
   assert.equal(input.value,sample.shown);assert.match(form.textContent!,/已有来源记录保持不变/);input.value=sample.write;
   await act(async()=>{form.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));await new Promise(resolve=>setTimeout(resolve,0));});
   assert.equal(sent.at(-1).data.readingTopic,sample.write);assert.equal(sent.at(-1).data.topic,sample.write);assert.equal(sent.at(-1).revision,2);
  }
 }finally{await act(async()=>root.unmount());globalThis.fetch=oldFetch;req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor] of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});
