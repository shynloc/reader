import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import {createRequire} from 'node:module';

test('backup UI rejects lossy file tokens before sending and clears the previous preview',async()=>{
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true}),original=new Map<string,PropertyDescriptor|undefined>();
 for(const [name,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,MutationObserver:dom.window.MutationObserver,React,IS_REACT_ACT_ENVIRONMENT:true})){original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});}
 const req=createRequire(import.meta.url),{createRoot}=req('react-dom/client'),oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};const {BackupRestore}=req('../src/components/workbench/BackupRestore.tsx'),oldFetch=globalThis.fetch,sent:any[]=[],messages:string[]=[];
 globalThis.fetch=async(_input,options)=>{sent.push(JSON.parse(String(options?.body)));return new Response(JSON.stringify({previewHash:'a'.repeat(64),canRestore:true,summary:{willCreate:1},issues:[]}));};const root=createRoot(dom.window.document.getElementById('root')!);
 try{
  await act(async()=>root.render(<BackupRestore refresh={async()=>{}} notify={(message:string)=>messages.push(message)}/>));const input=dom.window.document.querySelector('input[type=file]')!;
  const choose=async(name:string,raw:string)=>{Object.defineProperty(input,'files',{configurable:true,value:[{name,size:raw.length,text:async()=>raw}]});await act(async()=>{input.dispatchEvent(new dom.window.Event('change',{bubbles:true}));await new Promise(resolve=>setTimeout(resolve,0));});};
  await choose('safe.json',JSON.stringify({version:1,records:{metrics:[]},number:1e20}));assert.equal(sent.length,1);assert.equal(typeof sent[0].backup.number,'number');assert.equal(sent[0].backup.number,1e20);assert.match(dom.window.document.body.textContent!,/safe.json/);
  await choose('unsafe.json','{"version":1,"records":{"metrics":[{"data":{"values":{"followers":0.1234567890123456789}}}]}}');assert.equal(sent.length,1);assert.match(messages.at(-1)!,/字符串/);assert.doesNotMatch(dom.window.document.body.textContent!,/safe.json|确认恢复此备份/);
  await choose('text.json','{"version":1,"records":{"metrics":[]},"number":"0.1234567890123456789"}');assert.equal(sent.length,2);assert.equal(sent[1].backup.number,'0.1234567890123456789');
 }finally{await act(async()=>root.unmount());globalThis.fetch=oldFetch;req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor] of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});
