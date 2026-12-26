import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import {createRequire} from 'node:module';

test('topic creation uses the shared service even if articles and projects are not fully loaded',async()=>{
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true}),original=new Map<string,PropertyDescriptor|undefined>();
 for(const [name,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,MutationObserver:dom.window.MutationObserver,FormData:dom.window.FormData,React,IS_REACT_ACT_ENVIRONMENT:true})){original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});}
 const req=createRequire(import.meta.url),{createRoot}=req('react-dom/client'),oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};
 const {TopicsPage}=req('../src/components/workbench/ReadingTopics.tsx'),oldFetch=globalThis.fetch,requests:any[]=[],destinations:any[]=[],notifications:string[]=[];let reused=false,conflict=false;
 globalThis.fetch=async(input,options)=>{requests.push({url:String(input),method:options?.method,headers:options?.headers,body:JSON.parse(String(options?.body))});return conflict?new Response(JSON.stringify({error:'存在多个项目'}),{status:409}):new Response(JSON.stringify({item:{id:'project-1'},reused,topicStatus:reused?'reused':'updated'}),{status:200});};
 const root=createRoot(dom.window.document.getElementById('root')!),stamp='2025-01-01T00:00:00Z';
 try{
  const topic={id:'topic-1',kind:'topics',revision:3,createdAt:stamp,updatedAt:stamp,data:{title:'Fixture topic',articleIds:['not-yet-loaded'],status:'pending'}};
  await act(async()=>root.render(<TopicsPage store={{topics:[topic],articles:[],projects:[],accounts:[]}} ownerId="owner-1" coverage={{projects:{hasMore:true},articles:{hasMore:true}}} refresh={async()=>{}} notify={()=>{}} navigate={(...value:any[])=>destinations.push(value)}/>));
  const start=[...dom.window.document.querySelectorAll('button')].find(button=>button.textContent==='开始创作');assert.ok(start);
  await act(async()=>{start.click();await new Promise(resolve=>setTimeout(resolve,0));});
  assert.equal(requests[0].url,'/api/workbench/topic-project');assert.deepEqual(requests[0].body,{topicId:'topic-1',revision:3,markCreating:true});assert.equal(requests[0].headers['X-Workbench-Expected-Owner'],'owner-1');
  assert.equal(requests.length,1);assert.deepEqual(destinations,[['create','project-1']]);
  const localProjects=[{id:'old-1',kind:'projects',revision:1,createdAt:stamp,updatedAt:stamp,data:{topicId:topic.id}},{id:'old-2',kind:'projects',revision:1,createdAt:stamp,updatedAt:stamp,data:{topicId:topic.id}}];reused=true;conflict=true;requests.length=0;destinations.length=0;
  await act(async()=>root.render(<TopicsPage store={{topics:[{...topic,data:{...topic.data,status:'completed'}}],articles:[],projects:localProjects,accounts:[]}} ownerId="owner-1" refresh={async()=>{throw Error('refresh failed');}} notify={(message:string)=>notifications.push(message)} navigate={(...value:any[])=>destinations.push(value)}/>));
  const filter=dom.window.document.querySelector('select') as HTMLSelectElement;await act(async()=>{filter.value='completed';filter.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
  const resume=[...dom.window.document.querySelectorAll('button')].find(button=>button.textContent==='继续创作');assert.ok(resume);
  await act(async()=>{resume.click();await new Promise(resolve=>setTimeout(resolve,0));});
  assert.equal(requests.length,1);assert.equal(requests[0].url,'/api/workbench/topic-project');assert.equal(destinations.length,0);assert.ok(notifications.some(message=>message.includes('多个项目')));
  conflict=false;requests.length=0;await act(async()=>{resume.click();await new Promise(resolve=>setTimeout(resolve,0));});assert.equal(requests.length,1);assert.equal(destinations.length,0);assert.ok(notifications.some(message=>message.includes('列表刷新失败')));
  let resolveRequest!:(response:Response)=>void;requests.length=0;destinations.length=0;notifications.length=0;
  globalThis.fetch=async(input,options)=>{requests.push({url:String(input),headers:options?.headers});return new Promise<Response>(resolve=>{resolveRequest=resolve;});};
  await act(async()=>root.render(<TopicsPage store={{topics:[topic],articles:[],projects:[],accounts:[]}} ownerId="owner-1" refresh={async()=>{}} notify={(message:string)=>notifications.push(message)} navigate={(...value:any[])=>destinations.push(value)}/>));
  const nextFilter=dom.window.document.querySelector('select') as HTMLSelectElement;await act(async()=>{nextFilter.value='all';nextFilter.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
  const startAgain=[...dom.window.document.querySelectorAll('button')].find(button=>button.textContent==='开始创作');assert.ok(startAgain);await act(async()=>{startAgain.click();});
  await act(async()=>root.render(<TopicsPage store={{topics:[],articles:[],projects:[],accounts:[]}} ownerId="owner-2" refresh={async()=>{}} notify={(message:string)=>notifications.push(message)} navigate={(...value:any[])=>destinations.push(value)}/>));
  await act(async()=>{resolveRequest(new Response(JSON.stringify({item:{id:'old-project'},reused:false,topicStatus:'updated'}),{status:200}));await new Promise(resolve=>setTimeout(resolve,0));});
  assert.equal(requests.length,1);assert.equal(requests[0].headers['X-Workbench-Expected-Owner'],'owner-1');assert.equal(destinations.length,0);assert.equal(notifications.length,0);
 }finally{await act(async()=>root.unmount());globalThis.fetch=oldFetch;req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor] of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});
