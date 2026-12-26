import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {DocumentOutline} from '../src/components/workbench/DocumentOutline';
import {documentOutline} from '../src/lib/workbench/creation-outline';

test('closed outline never parses; rapid long-document edits coalesce and stale navigation is disabled',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true});
  const old=new Map<string,PropertyDescriptor|undefined>();
  for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,React,IS_REACT_ACT_ENVIRONMENT:true})){
    old.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  }
  const root=createRoot(dom.window.document.getElementById('root')!),calls:string[]=[],navigated:string[]=[];
  let disposed=0;const createClient=()=>({request:(value:string)=>{calls.push(value);return Promise.resolve().then(()=>documentOutline(value));},dispose:()=>{disposed++;}});
  const navigate=(_from:number,_to:number,value:string)=>navigated.push(value);
  const long=Array.from({length:1400},(_,i)=>`段落 ${i} 中文 😀\n\n内容\n\n`).join('')+'## 初始标题';
  const render=(body:string)=>root.render(<DocumentOutline body={body} onNavigate={navigate} createClient={createClient}/>);
  const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
  try{
    await act(async()=>{render(long);});await act(async()=>{render(long+'a');await pause(350);});assert.equal(calls.length,0);
    const details=dom.window.document.querySelector<HTMLDetailsElement>('details')!;
    await act(async()=>{details.querySelector<HTMLElement>('summary')!.click();await pause(30);});
    await act(async()=>{await pause(350);});assert.equal(calls.length,1);
    const first=dom.window.document.querySelector<HTMLButtonElement>('nav button')!;assert.ok(first);
    await act(async()=>{render(long+'b');});assert.equal(first.disabled,true);first.click();assert.equal(navigated.length,0);
    await act(async()=>{render(long+'c');await pause(100);});await act(async()=>{render(long+'d');await pause(100);});
    assert.equal(calls.length,1);await act(async()=>{await pause(350);});assert.equal(calls.length,2);assert.equal(calls[1],long+'d');
    const latest=dom.window.document.querySelector<HTMLButtonElement>('nav button')!;assert.equal(latest.disabled,false);await act(async()=>latest.click());assert.deepEqual(navigated,[long+'d']);
    let resolveOld:((headings:ReturnType<typeof documentOutline>)=>void)|undefined,oldDisposed=false;
    const slowFactory=()=>({request:()=>new Promise<ReturnType<typeof documentOutline>>(resolve=>{resolveOld=resolve;}),dispose:()=>{oldDisposed=true;}});
    await act(async()=>{root.render(<DocumentOutline body={long+' slow'} onNavigate={navigate} createClient={slowFactory}/>);});
    await act(async()=>{await pause(350);});assert.ok(resolveOld);
    await act(async()=>{render(long+' newest');});assert.equal(oldDisposed,true);
    await act(async()=>{resolveOld!(documentOutline('# 过期结果'));});assert.doesNotMatch(dom.window.document.querySelector('nav')!.textContent||'',/过期结果/);
    await act(async()=>{await pause(350);});assert.match(dom.window.document.querySelector('nav')!.textContent||'',/初始标题 newest/);
    await act(async()=>{details.querySelector<HTMLElement>('summary')!.click();await pause(30);});
    const beforeClose=calls.length;await act(async()=>{render(long+'e');await pause(350);});assert.equal(calls.length,beforeClose);assert.equal(dom.window.document.querySelector('nav'),null);assert.ok(disposed>=2);
    const failing=()=>{throw new Error('synthetic worker failure');};
    await act(async()=>{root.render(<DocumentOutline body={long} onNavigate={navigate} createClient={failing}/>);details.querySelector<HTMLElement>('summary')!.click();await pause(30);});
    await act(async()=>{await pause(350);});assert.match(dom.window.document.querySelector('[role="alert"]')?.textContent||'',/仍可继续编辑正文/);
  }finally{await act(async()=>root.unmount());dom.window.close();for(const [key,descriptor] of old)descriptor?Object.defineProperty(globalThis,key,descriptor):delete (globalThis as any)[key];}
});
