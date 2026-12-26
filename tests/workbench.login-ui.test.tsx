import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {createRequire} from 'node:module';

test('first registration creates an administrator and existing accounts use the login form',async()=>{
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true});
 const original=new Map<string,PropertyDescriptor|undefined>();
 for(const [name,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,FormData:dom.window.FormData,React,IS_REACT_ACT_ENVIRONMENT:true})){
  original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});
 }
 const req=createRequire(import.meta.url),oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};
 const {Login}=req('../src/components/workbench/Login.tsx'),root=createRoot(dom.window.document.getElementById('root')!);
 const oldFetch=globalThis.fetch,calls:{url:string;body:any}[]=[];let successes=0;
 globalThis.fetch=async(input,init)=>{calls.push({url:String(input),body:JSON.parse(String(init?.body))});return new Response(JSON.stringify({user:{id:'fixture-owner'}}),{status:200});};
 const render=async(initialized:boolean)=>{await act(async()=>root.render(<Login initialized={initialized} theme="light" onTheme={()=>{}} onSuccess={async()=>{successes++;}}/>));};
 const field=(name:string,value:string)=>{(dom.window.document.querySelector(`[name="${name}"]`) as HTMLInputElement).value=value;};
 try{
  await render(false);assert.match(dom.window.document.body.textContent!,/第一个注册的账户将成为管理员/);assert.equal(dom.window.document.querySelector('[name="setupToken"]'),null);
  field('name','Fixture');field('email','owner@example.invalid');field('password','fixture-password-123');field('confirmPassword','different-password-123');
  await act(async()=>{dom.window.document.querySelector('form')!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));});assert.equal(calls.length,0);assert.match(dom.window.document.body.textContent!,/密码不一致/);
  field('confirmPassword','fixture-password-123');await act(async()=>{dom.window.document.querySelector('form')!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));});
  assert.equal(calls[0].url,'/api/workbench/auth/setup');assert.deepEqual(calls[0].body,{name:'Fixture',email:'owner@example.invalid',password:'fixture-password-123'});assert.equal(successes,1);
  await render(true);assert.equal(dom.window.document.querySelector('[name="name"]'),null);assert.equal(dom.window.document.querySelector('[name="confirmPassword"]'),null);
  field('email','owner@example.invalid');field('password','fixture-password-123');await act(async()=>{dom.window.document.querySelector('form')!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));});
  assert.equal(calls[1].url,'/api/workbench/auth/login');assert.deepEqual(calls[1].body,{email:'owner@example.invalid',password:'fixture-password-123'});assert.equal(successes,2);
 }finally{await act(async()=>root.unmount());globalThis.fetch=oldFetch;req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor] of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});
