import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import {createRequire} from 'node:module';
import {unzipSync,strFromU8} from 'fflate';

test('data center blocks incomplete exports and downloads only the selected account after review',async()=>{
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true}),original=new Map<string,PropertyDescriptor|undefined>();
 for(const [name,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,MutationObserver:dom.window.MutationObserver,React,IS_REACT_ACT_ENVIRONMENT:true})){original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});}
 const req=createRequire(import.meta.url),oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};const {createRoot}=req('react-dom/client'),{AnalyticsPage}=req('../src/components/workbench/Operations.tsx');
 const oldCreate=URL.createObjectURL,oldRevoke=URL.revokeObjectURL,oldClick=dom.window.HTMLAnchorElement.prototype.click;let blob:Blob|undefined,name='',messages:string[]=[];
 URL.createObjectURL=((value:Blob)=>{blob=value;return 'blob:fixture';}) as typeof URL.createObjectURL;URL.revokeObjectURL=()=>{};dom.window.HTMLAnchorElement.prototype.click=function(){name=this.download;};
 const date='2026-10-28T00:00:00Z',account=(id:string)=>({id,kind:'accounts',revision:1,createdAt:date,updatedAt:date,data:{name:id,platform:'x'}}),metric=(id:string,accountId:string)=>({id,kind:'metrics',revision:1,createdAt:date,updatedAt:date,data:{accountId,asOf:'2026-10-28',source:'fixture',values:{views:5}}});
 const store={accounts:[account('one'),account('two')],metrics:[metric('m1','one'),metric('m2','two')]},root=createRoot(dom.window.document.getElementById('root')!);
 const c={loaded:2,total:2,hasMore:false,changed:false,cursor:'end'},render=(coverage:any)=><AnalyticsPage store={store} ownerId="owner" coverage={coverage} refresh={async()=>{}} notify={(s:string)=>messages.push(s)} navigate={()=>{}}/>;
 try{
  await act(async()=>root.render(render({metrics:{...c,hasMore:true},accounts:c})));
  const button=()=>[...dom.window.document.querySelectorAll('button')].find(item=>item.textContent?.includes('导出指标'))!;assert.equal(button().disabled,true);assert.match(dom.window.document.body.textContent!,/列表尚未完整载入/);
  await act(async()=>root.render(render({metrics:c,accounts:c})));assert.equal(button().disabled,false);
  const select=[...dom.window.document.querySelectorAll('select')].find(item=>[...item.options].some(option=>option.value==='one'))!;select.value='one';await act(async()=>select.dispatchEvent(new dom.window.Event('change',{bubbles:true})));
  await act(async()=>{button().click();await new Promise(resolve=>setTimeout(resolve,150));});assert.equal(name,'reader-metrics.zip');assert.ok(blob);const files=unzipSync(new Uint8Array(await blob.arrayBuffer())),rows=JSON.parse(strFromU8(files['metrics-0001.json']));assert.deepEqual(rows.map((row:any)=>row.id),['m1']);assert.match(messages.at(-1)!,/已导出 1 条/);
 }finally{await act(async()=>root.unmount());URL.createObjectURL=oldCreate;URL.revokeObjectURL=oldRevoke;dom.window.HTMLAnchorElement.prototype.click=oldClick;req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor] of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});

test('a pending export cannot download records after the owner changes',async()=>{
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true}),original=new Map<string,PropertyDescriptor|undefined>();
 const nativeCrypto=globalThis.crypto;let release!:()=>void;const paused=new Promise<void>(resolve=>{release=resolve;});let entered=false;
 const wrappedCrypto={subtle:{digest:async(...args:Parameters<SubtleCrypto['digest']>)=>{entered=true;await paused;return nativeCrypto.subtle.digest(...args);}}};
 for(const [name,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,MutationObserver:dom.window.MutationObserver,React,crypto:wrappedCrypto,IS_REACT_ACT_ENVIRONMENT:true})){original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});}
 const req=createRequire(import.meta.url),oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};const {createRoot}=req('react-dom/client'),{AnalyticsPage}=req('../src/components/workbench/Operations.tsx');
 const oldCreate=URL.createObjectURL;let downloads=0;URL.createObjectURL=(()=>{downloads++;return 'blob:fixture';}) as typeof URL.createObjectURL;
 const date='2026-10-28T00:00:00Z',store={accounts:[{id:'one',kind:'accounts',revision:1,createdAt:date,updatedAt:date,data:{name:'one',platform:'x'}}],metrics:[{id:'m1',kind:'metrics',revision:1,createdAt:date,updatedAt:date,data:{accountId:'one',asOf:'2026-10-28',source:'fixture',values:{views:5}}}]},coverage={metrics:{loaded:1,total:1,hasMore:false,changed:false,cursor:'end'},accounts:{loaded:1,total:1,hasMore:false,changed:false,cursor:'end'}},root=createRoot(dom.window.document.getElementById('root')!);const messages:string[]=[];
 const render=(ownerId:string)=><AnalyticsPage store={store} ownerId={ownerId} coverage={coverage} refresh={async()=>{}} notify={(s:string)=>messages.push(s)} navigate={()=>{}}/>;
 try{
  await act(async()=>root.render(render('owner-one')));const button=[...dom.window.document.querySelectorAll('button')].find(item=>item.textContent?.includes('导出指标'))!;
  await act(async()=>{button.click();await new Promise(resolve=>setTimeout(resolve,0));});assert.equal(entered,true);
  await act(async()=>root.render(render('owner-two')));await act(async()=>{release();await new Promise(resolve=>setTimeout(resolve,80));});assert.equal(downloads,0);assert.equal(messages.length,0);
 }finally{release();await act(async()=>root.unmount());URL.createObjectURL=oldCreate;req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor] of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});

test('settings labels the existing JSON export as a loaded-record snapshot and keeps its format',async()=>{
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true}),original=new Map<string,PropertyDescriptor|undefined>();
 for(const [name,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,MutationObserver:dom.window.MutationObserver,React,IS_REACT_ACT_ENVIRONMENT:true})){original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});}
 const req=createRequire(import.meta.url),oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};const {createRoot}=req('react-dom/client'),{SettingsPage}=req('../src/components/workbench/Operations.tsx');
 const oldFetch=globalThis.fetch,oldCreate=URL.createObjectURL,oldRevoke=URL.revokeObjectURL,oldClick=dom.window.HTMLAnchorElement.prototype.click;let blob:Blob|undefined,name='';globalThis.fetch=async()=>new Response(JSON.stringify({items:[],local:false,canFreeze:false,phase:'not-local'}));URL.createObjectURL=((value:Blob)=>{blob=value;return 'blob:fixture';}) as typeof URL.createObjectURL;URL.revokeObjectURL=()=>{};dom.window.HTMLAnchorElement.prototype.click=function(){name=this.download;};
 const store={metrics:[]},root=createRoot(dom.window.document.getElementById('root')!);
 try{
  await act(async()=>root.render(<SettingsPage store={store} ownerId="owner" coverage={{metrics:{loaded:0,total:5,hasMore:true,changed:false,cursor:''}}} refresh={async()=>{}} notify={()=>{}} navigate={()=>{}}/>));
  const dataTab=[...dom.window.document.querySelectorAll('button')].find(item=>item.textContent==='导入与备份')!;await act(async()=>{dataTab.click();await new Promise(resolve=>setTimeout(resolve,0));});
  assert.match(dom.window.document.body.textContent!,/分页可能尚未完整/);assert.match(dom.window.document.body.textContent!,/不是事务快照或完整备份/);assert.match(dom.window.document.body.textContent!,/完整迁移快照/);
  const button=[...dom.window.document.querySelectorAll('button')].find(item=>item.textContent==='导出已载入记录')!;await act(async()=>button.click());assert.equal(name,'reader-workbench-loaded-snapshot.json');assert.ok(blob);const data=JSON.parse(await blob.text());assert.equal(data.version,1);assert.deepEqual(data.records,store);
 }finally{await act(async()=>root.unmount());globalThis.fetch=oldFetch;URL.createObjectURL=oldCreate;URL.revokeObjectURL=oldRevoke;dom.window.HTMLAnchorElement.prototype.click=oldClick;req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor] of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});
