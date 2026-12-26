import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import {createRequire} from 'node:module';

test('OPML reviews before writes, stops on uncertain result and retries the original request',async()=>{
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true}),old=new Map<string,PropertyDescriptor|undefined>();
 for(const [name,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,MutationObserver:dom.window.MutationObserver,DOMParser:dom.window.DOMParser,sessionStorage:dom.window.sessionStorage,React,IS_REACT_ACT_ENVIRONMENT:true})){old.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});}
 const require=createRequire(import.meta.url),{createRoot}=require('react-dom/client'),{OpmlSubscriptions}=require('../src/components/workbench/OpmlSubscriptions.tsx');const prevFetch=globalThis.fetch,requests:any[]=[];
 globalThis.fetch=async(input,options)=>{requests.push({path:String(input),options});if(requests.length===1)return new Response(JSON.stringify({error:'synthetic unavailable'}),{status:503});return new Response(JSON.stringify({item:{id:'fixture-id'}}),{status:201});};
 const root=createRoot(dom.window.document.getElementById('root')!),doc=dom.window.document,now='2026-01-01',sources=[{id:'existing',revision:1,kind:'sources',data:{name:'Existing',url:'https://same.test/'},createdAt:now,updatedAt:now}];let refreshes=0;
 const props={sources,ownerId:'owner-test',coverage:{sources:{loaded:1,total:1,hasMore:false,changed:false,cursor:'existing'}},refresh:async()=>{refreshes++;if(refreshes===2)throw Error('synthetic refresh failure');},notify:()=>{},onBusyChange:()=>{}};
 const click=(text:string)=>{const button=[...doc.querySelectorAll('button')].find(b=>b.textContent?.includes(text));assert.ok(button,`missing ${text}`);button.click();};
 try{
  await act(async()=>root.render(<OpmlSubscriptions {...props}/>));
  const file={name:'feeds.opml',size:100,text:async()=>'<opml><body><outline text="same" xmlUrl="https://same.test/"/><outline text="new" xmlUrl="https://new.test/"/><outline text="duplicate" xmlUrl="https://new.test/"/><outline text="invalid" xmlUrl="ftp://bad"/><outline text="next" xmlUrl="https://next.test/"/></body></opml>'};
  const input=doc.querySelector('input[type=file]')!;Object.defineProperty(input,'files',{configurable:true,value:[file]});await act(async()=>{input.dispatchEvent(new dom.window.Event('change',{bubbles:true}));await new Promise(r=>setTimeout(r,0));});
  assert.match(doc.body.textContent||'',/已存在/);assert.match(doc.body.textContent||'',/文件内重复/);assert.match(doc.body.textContent||'',/无效/);assert.equal(requests.length,0);
  await act(async()=>{click('确认导入');await new Promise(r=>setTimeout(r,20));});assert.equal(requests.length,1);assert.match(doc.body.textContent||'',/结果待确认/);assert.match(doc.body.textContent||'',/未执行/);assert.ok(dom.window.sessionStorage.length);
  assert.equal(JSON.parse(requests[0].options.body).data.enabled,false);assert.equal(requests[0].options.headers['X-Workbench-Expected-Owner'],'owner-test');assert.equal(requests[0].path,'/api/workbench/records/sources');
  await act(async()=>{click('重试原请求');await new Promise(r=>setTimeout(r,20));});assert.equal(requests.length,2);assert.equal(requests[0].options.headers['Idempotency-Key'],requests[1].options.headers['Idempotency-Key']);assert.equal(requests[0].options.body,requests[1].options.body);assert.equal(dom.window.sessionStorage.length,0);assert.equal(refreshes,2);assert.match(doc.body.textContent||'',/原订阅请求已确认，但列表刷新失败/);
  let finishA!:(text:string)=>void,finishB!:(text:string)=>void;const readA=new Promise<string>(resolve=>finishA=resolve),readB=new Promise<string>(resolve=>finishB=resolve);
  Object.defineProperty(input,'files',{configurable:true,value:[{name:'A.opml',size:10,text:()=>readA}]});await act(async()=>input.dispatchEvent(new dom.window.Event('change',{bubbles:true})));
  Object.defineProperty(input,'files',{configurable:true,value:[{name:'B.opml',size:10,text:()=>readB}]});await act(async()=>input.dispatchEvent(new dom.window.Event('change',{bubbles:true})));
  await act(async()=>{finishB('<opml><body><outline text="B source" xmlUrl="https://b.test"/></body></opml>');await readB;});assert.match(doc.body.textContent||'',/B source/);
  await act(async()=>{finishA('<opml><body><outline text="A source" xmlUrl="https://a.test"/></body></opml>');await readA;});assert.match(doc.body.textContent||'',/B source/);assert.doesNotMatch(doc.body.textContent||'',/A source/);assert.equal(requests.length,2);
  const incomplete={...props,coverage:{sources:{...props.coverage.sources,hasMore:true}}};await act(async()=>root.render(<OpmlSubscriptions {...incomplete}/>));
  assert.ok([...doc.querySelectorAll('button')].find(b=>b.textContent?.includes('确认导入'))?.disabled);assert.ok([...doc.querySelectorAll('button')].find(b=>b.textContent?.includes('导出全部订阅'))?.disabled);await act(async()=>root.render(<OpmlSubscriptions {...props}/>));
  let finishPost!:(response:Response)=>void;const post=new Promise<Response>(resolve=>finishPost=resolve);globalThis.fetch=async(input,options)=>{requests.push({path:String(input),options});return post;};
  await act(async()=>click('确认导入'));assert.equal(requests.length,3);assert.ok(dom.window.sessionStorage.length);
  await act(async()=>root.render(<OpmlSubscriptions {...props} ownerId="other-owner"/>));assert.doesNotMatch(doc.body.textContent||'',/B source/);
  await act(async()=>{finishPost(new Response(JSON.stringify({error:'old-owner synthetic error'}),{status:503}));await post;await new Promise(r=>setTimeout(r,0));});assert.doesNotMatch(doc.body.textContent||'',/old-owner synthetic error|B source/);
  await act(async()=>root.render(<OpmlSubscriptions {...props}/>));assert.match(doc.body.textContent||'',/创建结果尚未确认/);assert.match(doc.body.textContent||'',/B source/);
 }finally{await act(async()=>root.unmount());globalThis.fetch=prevFetch;for(const [name,descriptor] of old)if(descriptor)Object.defineProperty(globalThis,name,descriptor);else Reflect.deleteProperty(globalThis,name);dom.window.close();}
});
