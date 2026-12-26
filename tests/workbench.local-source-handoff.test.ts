import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import React,{act} from 'react';
import {LocalSourceHandoff,parseLocalSourceHandoffStatus} from '../src/components/workbench/LocalSourceHandoff';

const {JSDOM}=createRequire(import.meta.url)('jsdom');
const source={sourceId:'a'.repeat(64),bootId:'10000000-0000-4000-8000-000000000001',instanceId:'20000000-0000-4000-8000-000000000002'};
const ready={local:true,canFreeze:true,phase:'open',source};
const privateText='PRIVATE_MASTER_KEY_DIRECTORY_ERROR_MUST_NOT_APPEAR';
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(yes=>{resolve=yes;});return {promise,resolve};}

async function mounted(value:unknown){
  const dom=new JSDOM('<!doctype html><html><body><div id="fixture"></div></body></html>',{url:'http://handoff.example.invalid/settings'}),globals=globalThis as unknown as Record<string,unknown>,original=new Map<string,PropertyDescriptor|undefined>();
  for(const [key,next]of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,HTMLElement:dom.window.HTMLElement,React,IS_REACT_ACT_ENVIRONMENT:true})){original.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value:next,writable:true,configurable:true});}
  original.set('fetch',Object.getOwnPropertyDescriptor(globalThis,'fetch'));let response=async()=>Response.json(value);const calls:{input:string;options:RequestInit}[]=[];
  globals.fetch=async(input:RequestInfo|URL,options:RequestInit={})=>{calls.push({input:String(input),options});return response();};
  const {createRoot}=await import('react-dom/client'),host=dom.window.document.getElementById('fixture') as HTMLDivElement,root=createRoot(host);
  await act(async()=>{root.render(React.createElement(LocalSourceHandoff));});
  return {host,window:dom.window,calls,setResponse(next:()=>Promise<Response>){response=next;},async click(selector:string){await act(async()=>{(host.querySelector(selector) as HTMLElement).click();});},async submit(){let event!:Event;await act(async()=>{event=new dom.window.Event('submit',{bubbles:true,cancelable:true});host.querySelector('form')!.dispatchEvent(event);});return event;},async frame(body:string){const frame=host.querySelector('iframe') as HTMLIFrameElement;frame.contentDocument!.body.textContent=body;await act(async()=>{frame.dispatchEvent(new dom.window.Event('load'));});},async close(){await act(async()=>{root.unmount();});dom.window.close();for(const [key,descriptor]of original)if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globals[key];}};
}

test('status parser keeps only the public identity and refuses malformed or contradictory readiness',()=>{
  assert.deepEqual(parseLocalSourceHandoffStatus({...ready,path:privateText,counts:{operations:99},source:{...source,key:privateText}}),ready);
  for(const value of [null,{}, {...ready,source:undefined},{...ready,phase:'closed'},{...ready,local:false},{...ready,phase:privateText},{...ready,source:{...source,bootId:[source.bootId]}},{...ready,source:{...source,sourceId:privateText}}])assert.throws(()=>parseLocalSourceHandoffStatus(value),error=>error instanceof Error&&!error.message.includes(privateText));
});

test('nonlocal deployments do not render a handoff entry and status reads use the fixed Owner endpoint',async()=>{
  const f=await mounted({local:false,canFreeze:false,phase:'not-local'});try{assert.equal(f.host.textContent,'');assert.equal(f.host.querySelector('form'),null);assert.equal(f.calls.length,1);assert.equal(f.calls[0].input,'/api/workbench/freeze');assert.equal(f.calls[0].options.cache,'no-store');}finally{await f.close();}
});

test('tracking-disabled local entry stays collapsed and explains normal editing without exposing internals',async()=>{
  const f=await mounted({local:true,canFreeze:false,phase:'tracking-disabled',path:privateText,environment:privateText,counts:{operations:55}});try{assert.equal((f.host.querySelector('details') as HTMLDetailsElement).open,false);assert.equal(f.host.querySelector('summary')!.textContent,'迁移交接');assert.match(f.host.textContent!,/维护流程尚未进入切换阶段，仍可正常编辑/);assert.equal((f.host.querySelector('[type=submit]') as HTMLButtonElement).disabled,true);assert.doesNotMatch(f.host.innerHTML,/PRIVATE_|operations|tracking-disabled/);assert.equal((await f.submit()).defaultPrevented,true);}finally{await f.close();}
});

test('ready handoff uses a native POST form and exact hidden identity to download without replacing the current UI',async()=>{
  const f=await mounted(ready);try{const form=f.host.querySelector('form')!,frame=f.host.querySelector('iframe')!;assert.equal(form.getAttribute('method'),'post');assert.equal(form.getAttribute('action'),'/api/workbench/freeze');assert.equal(form.getAttribute('target'),frame.getAttribute('name'));assert.equal(frame.hasAttribute('hidden'),true);assert.deepEqual([...form.querySelectorAll('input')].map(input=>[input.name,input.value]),[['action','freeze'],['sourceId',source.sourceId],['bootId',source.bootId],['instanceId',source.instanceId]]);assert.equal((form.querySelector('[type=submit]') as HTMLButtonElement).disabled,false);assert.match(f.host.textContent!,/下载最终交接包并封存本机/);assert.match(f.host.textContent!,/封存后，本机停止写入，源数据保留/);}finally{await f.close();}
});

test('submission remains native, prevents duplicates and never claims a successful close or polls a sealed GET',async()=>{
  const f=await mounted(ready);try{assert.equal((await f.submit()).defaultPrevented,false);assert.equal((f.host.querySelector('[type=submit]') as HTMLButtonElement).disabled,true);assert.match(f.host.textContent!,/提交请求不代表封存已完成/);assert.doesNotMatch(f.host.textContent!,/本机已封存/);assert.equal((await f.submit()).defaultPrevented,true);await f.frame('');await f.frame('not JSON '+privateText);assert.match(f.host.textContent!,/交接请求已提交，请查看浏览器下载/);assert.equal(f.calls.length,1);assert.doesNotMatch(f.host.textContent!,new RegExp(privateText));}finally{await f.close();}
});

test('only an actual iframe JSON failure ends waiting, with a fixed private-safe error and disabled stale CTA',async()=>{
  const f=await mounted(ready);try{await f.submit();await f.frame(JSON.stringify({error:privateText,path:privateText}));assert.match(f.host.textContent!,/无法完成迁移交接，请刷新页面核对状态/);assert.doesNotMatch(f.host.textContent!,new RegExp(privateText));assert.doesNotMatch(f.host.textContent!,/本机已封存/);assert.equal((f.host.querySelector('[type=submit]') as HTMLButtonElement).disabled,true);assert.equal((f.host.querySelector('[type=button]') as HTMLButtonElement).disabled,false);assert.equal((await f.submit()).defaultPrevented,true);}finally{await f.close();}
});

test('a status refresh failure never echoes server text or keeps an old ready capability enabled',async()=>{
  const f=await mounted(ready);try{f.setResponse(async()=>Response.json({error:privateText},{status:503}));await f.click('[type=button]');assert.match(f.host.textContent!,/暂时无法读取交接状态，请稍后重试/);assert.doesNotMatch(f.host.textContent!,new RegExp(privateText));assert.equal((f.host.querySelector('[type=submit]') as HTMLButtonElement).disabled,true);f.setResponse(async()=>Response.json({...ready,canFreeze:false,phase:'closed'}));await f.click('[type=button]');assert.match(f.host.textContent!,/本机已封存并停止写入，源数据保留/);}finally{await f.close();}
});

test('a refresh in flight disables submission until a fresh capability is available',async()=>{
  const f=await mounted(ready),pending=deferred<Response>();try{f.setResponse(()=>pending.promise);await f.click('[type=button]');assert.equal((f.host.querySelector('[type=submit]') as HTMLButtonElement).disabled,true);assert.equal((await f.submit()).defaultPrevented,true);await act(async()=>{pending.resolve(Response.json(ready));});assert.equal((f.host.querySelector('[type=submit]') as HTMLButtonElement).disabled,false);}finally{pending.resolve(Response.json(ready));await f.close();}
});

test('settings mounts the entry only in the existing import and backup data area',async()=>{
  const text=await readFile(new URL('../src/components/workbench/Operations.tsx',import.meta.url),'utf8');assert.match(text,/import \{LocalSourceHandoff\} from '\.\/LocalSourceHandoff'/);assert.equal([...text.matchAll(/<LocalSourceHandoff\/>/g)].length,1);assert.match(text,/tab==='data'&&<div className="wb-stack"><SourceSnapshotExport notify=\{notify\}\/><LocalSourceHandoff\/>/);
});
