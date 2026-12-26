import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import {createRequire} from 'node:module';

const stamp='2026-10-30T00:00:00Z';
const source={id:'fixture-rss-id',kind:'sources',revision:1,createdAt:stamp,updatedAt:stamp,data:{name:'【隔离夹具】订阅',url:'https://example.test/feed',enabled:true}};

test('failed RSS synchronization refreshes the source and preserves both errors when refreshing fails',async()=>{
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true}),original=new Map<string,PropertyDescriptor|undefined>();
 for(const [name,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,MutationObserver:dom.window.MutationObserver,FormData:dom.window.FormData,React,IS_REACT_ACT_ENVIRONMENT:true})){original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});}
 Object.defineProperty(dom.window.HTMLDialogElement.prototype,'showModal',{value:function(this:HTMLDialogElement){this.setAttribute('open','');},configurable:true});
 Object.defineProperty(dom.window.HTMLDialogElement.prototype,'close',{value:function(this:HTMLDialogElement){this.removeAttribute('open');},configurable:true});
 const req=createRequire(import.meta.url),{createRoot}=req('react-dom/client'),oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};
 const {ReadingPage}=req('../src/components/workbench/ReadingTopics.tsx'),oldFetch=globalThis.fetch,notices:string[]=[],destinations:string[][]=[];
 globalThis.fetch=async()=>new Response(JSON.stringify({error:'RSS 地址不可访问'}),{status:502});
 const root=createRoot(dom.window.document.getElementById('root')!);let refreshes=0,failRefresh=false,current=source;
 const props={ownerId:'fixture-owner',refresh:async()=>{},refreshStrict:async()=>{refreshes++;if(failRefresh)throw Error('offline');current={...source,revision:2,data:{...source.data,lastError:'RSS 地址不可访问'}} as typeof source;root.render(<ReadingPage {...props} store={{sources:[current]}}/>);},notify:(message:string)=>notices.push(message),navigate:(...value:string[])=>destinations.push(value)};
 const button=(label:string)=>{const found=[...dom.window.document.querySelectorAll('button')].find(item=>item.textContent?.includes(label));assert.ok(found,label);return found;};
 try{
  await act(async()=>root.render(<ReadingPage {...props} store={{sources:[current]}}/>));
  await act(async()=>button('管理 RSS').click());assert.match(dom.window.document.body.textContent!,/等待首次同步/);
  await act(async()=>{button('立即同步').click();await new Promise(resolve=>setTimeout(resolve,0));});
  assert.equal(refreshes,1);assert.match(dom.window.document.body.textContent!,/同步受阻/);assert.match(dom.window.document.body.textContent!,/RSS 地址不可访问/);assert.equal(notices.at(-1),'RSS 地址不可访问');
  failRefresh=true;
  await act(async()=>{button('立即同步').click();await new Promise(resolve=>setTimeout(resolve,0));});
  assert.equal(refreshes,2);assert.match(notices.at(-1)!,/RSS 地址不可访问；订阅列表刷新失败/);
  await act(async()=>{button('测试连接').click();await new Promise(resolve=>setTimeout(resolve,0));});assert.match(dom.window.document.body.textContent!,/RSS 地址不可访问/);assert.equal(notices.at(-1),'RSS 地址不可访问');
 }finally{await act(async()=>root.unmount());globalThis.fetch=oldFetch;req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor] of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});

test('dashboard resolves RSS collection notifications by source and provides a management link',async()=>{
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true}),original=new Map<string,PropertyDescriptor|undefined>();
 for(const [name,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,React,IS_REACT_ACT_ENVIRONMENT:true})){original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});}
 const req=createRequire(import.meta.url),{createRoot}=req('react-dom/client'),{Dashboard}=req('../src/components/workbench/Dashboard.tsx');
 const root=createRoot(dom.window.document.getElementById('root')!),destinations:string[][]=[];
 try{
  await act(async()=>root.render(<Dashboard store={{sources:[source]}} counts={{}} health={{notifications:{unreadCount:3,items:[{id:'one',task:'collection',resourceId:source.id,message:'采集受阻',lastOccurredAt:stamp,failureCount:1,status:'open'},{id:'two',task:'collection',resourceId:'missing-feed',message:'其他采集受阻',lastOccurredAt:stamp,failureCount:1,status:'open'},{id:'three',task:'creation',resourceId:source.id,message:'其他任务受阻',lastOccurredAt:stamp,failureCount:1,status:'open'}]}}} serviceError="" refresh={async()=>{}} notify={()=>{}} navigate={(...value:string[])=>destinations.push(value)}/>));
  const rows=[...dom.window.document.querySelectorAll('.wb-list-row')];const rss=rows.find(row=>row.textContent?.includes('采集受阻')&&!row.textContent.includes('其他'))!;
  assert.match(rss.textContent!,/【隔离夹具】订阅/);assert.doesNotMatch(rss.textContent!,/fixture-rss-id/);
  await act(async()=>{(rss.querySelector('button') as HTMLButtonElement).click();});assert.deepEqual(destinations.at(-1),['read',source.id]);
  assert.match(rows.find(row=>row.textContent?.includes('其他采集受阻'))!.textContent!,/missing-feed/);
  assert.match(rows.find(row=>row.textContent?.includes('其他任务受阻'))!.textContent!,/fixture-rss-id/);
 }finally{await act(async()=>root.unmount());dom.window.close();for(const [name,descriptor] of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});
