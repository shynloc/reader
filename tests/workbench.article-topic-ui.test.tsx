import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import {createRequire} from 'node:module';

test('reading one-click uses server action, handles refresh failure and isolates owner changes',async()=>{
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true}),original=new Map<string,PropertyDescriptor|undefined>();
 for(const [name,value]of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,MutationObserver:dom.window.MutationObserver,FormData:dom.window.FormData,React,IS_REACT_ACT_ENVIRONMENT:true})){original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});}
 const req=createRequire(import.meta.url),{createRoot}=req('react-dom/client'),oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};
 const {ReadingPage}=req('../src/components/workbench/ReadingTopics.tsx'),oldFetch=globalThis.fetch,requests:any[]=[],notifications:string[]=[],navigations:any[]=[];let resolveSecond:(v:Response)=>void=()=>{};
 globalThis.fetch=async(input,options)=>{requests.push({url:String(input),headers:options?.headers,body:JSON.parse(String(options?.body))});if(requests.length===1)return new Response(JSON.stringify({item:{id:'topic-existing'},reused:true}),{status:200});return new Promise<Response>(resolve=>resolveSecond=resolve);};
 const stamp='2025-01-01T00:00:00Z',article={id:'article-one',kind:'articles',revision:4,createdAt:stamp,updatedAt:stamp,data:{title:'真实资料',read:true}},topic={id:'cached-topic',kind:'topics',revision:1,createdAt:stamp,updatedAt:stamp,data:{title:'已有',articleIds:['article-one']}};
 const props={store:{articles:[article],topics:[topic],sources:[]},ownerId:'owner-a',refresh:async()=>{throw Error('refresh failed');},refreshStrict:async()=>{throw Error('refresh failed');},notify:(s:string)=>notifications.push(s),navigate:(...args:any[])=>navigations.push(args)};
 const root=createRoot(dom.window.document.getElementById('root')!);
 try{
  await act(async()=>root.render(<ReadingPage {...props}/>));const button=()=>[...dom.window.document.querySelectorAll('button')].find(x=>x.textContent?.includes('查看关联选题'))!;assert.ok(button());
  await act(async()=>{button().click();await new Promise(resolve=>setTimeout(resolve,0));});
  assert.equal(requests[0].url,'/api/workbench/article-topic');assert.deepEqual(requests[0].body,{articleId:'article-one',revision:4});assert.equal(requests[0].headers['X-Workbench-Expected-Owner'],'owner-a');assert.match(notifications.at(-1)!,/刷新失败/);assert.equal(navigations.length,0);
  const before=notifications.length;await act(async()=>{button().click();await Promise.resolve();});await act(async()=>root.render(<ReadingPage {...props} ownerId="owner-b"/>));
  await act(async()=>{resolveSecond(new Response(JSON.stringify({item:{id:'old-topic'},reused:false}),{status:200}));await Promise.resolve();});assert.equal(notifications.length,before);assert.equal(navigations.length,0);
 }finally{await act(async()=>root.unmount());globalThis.fetch=oldFetch;req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor]of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});
