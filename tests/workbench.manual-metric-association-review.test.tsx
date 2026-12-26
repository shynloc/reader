import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import {createRequire} from 'node:module';
import {resolveRecordSelection} from '../src/components/workbench/useRecordSelection';
import type {WBRecord} from '../src/components/workbench/api';

const row=(kind:string,id:string,data:Record<string,unknown>):WBRecord=>({kind,id,data,revision:1,createdAt:'2026-10-30T00:00:00Z',updatedAt:'2026-10-30T00:00:00Z'});

test('analytics task navigation loads its account even outside the initial page',async()=>{
 const task=row('tasks','task-id',{type:'publish',accountId:'account-id'}),account=row('accounts','account-id',{platform:'x'}),calls:string[]=[];
 const fetcher:typeof fetch=async(input)=>{const path=String(input);calls.push(path);const [kind,id]=path.split('/').slice(-2),found=[task,account].find(item=>item.kind===kind&&item.id===id);return Response.json(found?{item:found}:{error:'missing'},{status:found?200:404});};
 const result=await resolveRecordSelection({page:'analytics',selection:task.id,store:{}},{fetcher});
 assert.equal(result.error,'');assert.deepEqual(result.extraRecords,[task,account]);assert.equal(calls.filter(path=>path.endsWith('/accounts/account-id')).length,1);
 const loaded=await resolveRecordSelection({page:'analytics',selection:task.id,store:{accounts:[account]}},{fetcher});assert.equal(loaded.error,'');assert.deepEqual(loaded.extraRecords,[task]);
 for(const status of [403,404]){
  const missing:typeof fetch=async(input)=>String(input).endsWith('/tasks/task-id')?Response.json({item:task}):Response.json({error:'missing'},{status});
  const result=await resolveRecordSelection({page:'analytics',selection:task.id},{fetcher:missing});assert.deepEqual(result.extraRecords,[task]);assert.match(result.error,/关联账号已移除、不存在或无权访问/);
 }
});

test('manual entry filters cross-platform variants and rechecks the association before writing',async()=>{
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true}),original=new Map<string,PropertyDescriptor|undefined>();
 for(const [name,value]of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,MutationObserver:dom.window.MutationObserver,FormData:dom.window.FormData,React,IS_REACT_ACT_ENVIRONMENT:true})){original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});}
 Object.defineProperty(dom.window.HTMLDialogElement.prototype,'showModal',{value:function(this:HTMLDialogElement){this.setAttribute('open','');},configurable:true});Object.defineProperty(dom.window.HTMLDialogElement.prototype,'close',{value:function(this:HTMLDialogElement){this.removeAttribute('open');},configurable:true});
 const req=createRequire(import.meta.url),{createRoot}=req('react-dom/client'),{ManualMetricEntry}=req('../src/components/workbench/ManualMetricEntry.tsx'),oldFetch=globalThis.fetch;let writes=0;
 globalThis.fetch=async()=>{writes++;return Response.json({item:{id:'fake'}});};
 const account=row('accounts','account-id',{name:'【隔离夹具】X',platform:'twitter'}),task=row('tasks','task-id',{type:'publish',accountId:account.id,platform:'x_thread',variantId:'x-variant'}),x=row('variants','x-variant',{title:'X',platform:'x_post'}),wechat=row('variants','wechat-variant',{title:'公众号',platform:'wechat'}),root=createRoot(dom.window.document.getElementById('root')!);
 const props={ownerId:'owner',initialTask:task,refresh:async()=>{},notify:()=>{},onClose:()=>{}};
 try{
  await act(async()=>root.render(<ManualMetricEntry {...props} store={{accounts:[account],tasks:[task],variants:[x,wechat]}}/>));
  const form=dom.window.document.querySelector('form')!,selectors=form.querySelectorAll('select');
  await act(async()=>{selectors[1].value='variant';selectors[1].dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
  const select=form.querySelectorAll('select')[2];assert.match(select.textContent!,/X/);assert.doesNotMatch(select.textContent!,/公众号/);
  await act(async()=>{select.value=x.id;select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
  await act(async()=>root.render(<ManualMetricEntry {...props} store={{accounts:[account],tasks:[task],variants:[{...x,data:{...x.data,platform:'wechat'}},wechat]}}/>));
  (form.querySelector('input[name=views]') as HTMLInputElement).value='10';
  await act(async()=>{form.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));await Promise.resolve();});
  assert.equal(writes,0);assert.match(form.textContent!,/平台不匹配/);
 }finally{await act(async()=>root.unmount());globalThis.fetch=oldFetch;dom.window.close();for(const [name,descriptor]of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});
