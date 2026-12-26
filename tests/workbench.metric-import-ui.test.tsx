import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {createRequire} from 'node:module';

test('import review defaults to not writing ambiguous legacy data and retries the same owner-bound payload',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true}),original=new Map<string,PropertyDescriptor|undefined>();
  for(const [name,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,MutationObserver:dom.window.MutationObserver,React,IS_REACT_ACT_ENVIRONMENT:true})){original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});}
  Object.defineProperty(dom.window.HTMLDialogElement.prototype,'showModal',{value:function(this:HTMLDialogElement){this.setAttribute('open','');},configurable:true});Object.defineProperty(dom.window.HTMLDialogElement.prototype,'close',{value:function(this:HTMLDialogElement){this.removeAttribute('open');},configurable:true});
  const req=createRequire(import.meta.url),oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};const {MetricImportDialog}=req('../src/components/workbench/Operations.tsx');
  const stable=(value:unknown)=>JSON.stringify(value,(_key,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(key=>[key,v[key]])):v);
  const fingerprint=createHash('sha256').update(stable({accountId:'fixture-account',asOf:'2026-10-28',period:'',scope:'',source:'fixture.json',values:{views:100}})).digest('hex');
  const stamp='2026-01-01T00:00:00Z',account={id:'fixture-account',kind:'accounts',revision:1,createdAt:stamp,updatedAt:stamp,data:{name:'Fixture',platform:'x'}},old={id:'legacy-record',kind:'metrics',revision:2,createdAt:stamp,updatedAt:stamp,data:{accountId:account.id,asOf:'2026-10-28',values:{views:999},contentUrl:'https://example.test/old',importFingerprint:fingerprint}};
  const input=JSON.stringify([{accountId:account.id,asOf:'2026-10-28',values:{views:100},contentUrl:'https://example.test/new'}]),requests:Array<{key:string;owner:string;body:string}>=[],oldFetch=globalThis.fetch;let releaseFirst!:(response:Response)=>void;
  globalThis.fetch=async(_input,options)=>{const headers=options?.headers as Record<string,string>;requests.push({key:headers['Idempotency-Key'],owner:headers['X-Workbench-Expected-Owner'],body:String(options?.body)});return requests.length===1?await new Promise<Response>(resolve=>{releaseFirst=resolve;}):new Response(JSON.stringify({item:{id:'fixture-result'}}),{status:201});};
  let closed=0;const root=createRoot(dom.window.document.getElementById('root')!);
  try{
    const render=(ownerId:string)=><MetricImportDialog accounts={[account]} metrics={[old]} ownerId={ownerId} refresh={async()=>{}} notify={()=>{}} onClose={()=>{closed++;}}/>;
    await act(async()=>root.render(render('fixture-owner')));
    const picker=dom.window.document.querySelector('input[type=file]')!;Object.defineProperty(picker,'files',{value:[{name:'fixture.json',size:input.length,arrayBuffer:async()=>new TextEncoder().encode(input).buffer}],configurable:true});
    await act(async()=>picker.dispatchEvent(new dom.window.Event('change',{bubbles:true})));
    const button=(text:string)=>[...dom.window.document.querySelectorAll('button')].find(item=>item.textContent?.includes(text))!;
    await act(async()=>{button('解析并预览').click();for(let i=0;i<50&&!dom.window.document.body.textContent?.includes('旧记录可能重复');i++)await new Promise(resolve=>setTimeout(resolve,10));});
    assert.match(dom.window.document.body.textContent!,/列表尚未确认完整/);assert.match(dom.window.document.body.textContent!,/旧记录可能重复/);assert.equal((button('确认导入') as HTMLButtonElement).disabled,true);assert.equal(requests.length,0);
    await act(async()=>root.render(render('different-owner')));assert.match(dom.window.document.body.textContent!,/所有者与预览时不同/);assert.equal((button('确认导入') as HTMLButtonElement).disabled,true);assert.equal(requests.length,0);
    await act(async()=>root.render(render('fixture-owner')));
    const check=[...dom.window.document.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].find(el=>el.parentElement?.textContent?.includes('已核对'))!;await act(async()=>check.click());assert.equal((button('确认导入') as HTMLButtonElement).disabled,false);
    await act(async()=>{button('确认导入').click();await new Promise(resolve=>setTimeout(resolve,0));});assert.equal((dom.window.document.querySelector('button[aria-label="关闭"]') as HTMLButtonElement).disabled,true);const cancel=new dom.window.Event('cancel',{bubbles:false,cancelable:true});await act(async()=>dom.window.document.querySelector('dialog')!.dispatchEvent(cancel));assert.equal(cancel.defaultPrevented,true);
    await act(async()=>{releaseFirst(new Response(JSON.stringify({error:'fixture failure'}),{status:503}));await new Promise(resolve=>setTimeout(resolve,0));});assert.match(dom.window.document.body.textContent!,/fixture failure/);assert.equal(requests.length,1);await act(async()=>dom.window.document.querySelector<HTMLInputElement>('[aria-label="声明输入无损"]')!.click());assert.match(dom.window.document.body.textContent!,/重试沿用声明输入无损的原请求/);
    await act(async()=>{button('确认导入').click();await new Promise(resolve=>setTimeout(resolve,0));});assert.equal(requests.length,2);assert.deepEqual(requests[1],requests[0]);assert.match(requests[0].key,/^metric-import-v2:/);assert.equal(requests[0].owner,'fixture-owner');assert.equal(JSON.parse(requests[0].body).expectedAccountRevision,1);assert.deepEqual(JSON.parse(requests[0].body).numericInputs,{views:'100'});assert.equal(JSON.parse(requests[0].body).data.values.views,'100');assert.equal(closed,1);
  }finally{await act(async()=>root.unmount());globalThis.fetch=oldFetch;req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor]of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});

test('unrecognized flat columns and unsafe numbers are visible before explicit import',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true}),original=new Map<string,PropertyDescriptor|undefined>();
  for(const [name,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,MutationObserver:dom.window.MutationObserver,React,IS_REACT_ACT_ENVIRONMENT:true})){original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});}
  Object.defineProperty(dom.window.HTMLDialogElement.prototype,'showModal',{value:function(this:HTMLDialogElement){this.setAttribute('open','');},configurable:true});Object.defineProperty(dom.window.HTMLDialogElement.prototype,'close',{value:function(this:HTMLDialogElement){this.removeAttribute('open');},configurable:true});
  const req=createRequire(import.meta.url),oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};const {MetricImportDialog}=req('../src/components/workbench/Operations.tsx');
  const stamp='2026-01-01T00:00:00Z',account={id:'fixture-account',kind:'accounts',revision:1,createdAt:stamp,updatedAt:stamp,data:{name:'Fixture',platform:'x'}},input='accountId,asOf,followers,currency\nfixture-account,2026-10-28,9007199254740993,CNY';
  const root=createRoot(dom.window.document.getElementById('root')!);
  try{
    await act(async()=>root.render(<MetricImportDialog accounts={[account]} metrics={[]} ownerId="fixture-owner" refresh={async()=>{}} notify={()=>{}} onClose={()=>{}}/>));
    const picker=dom.window.document.querySelector('input[type=file]')!;Object.defineProperty(picker,'files',{value:[{name:'invalid.csv',size:2,arrayBuffer:async()=>new Uint8Array([0xc4,0xe3]).buffer}],configurable:true});
    await act(async()=>picker.dispatchEvent(new dom.window.Event('change',{bubbles:true})));
    const button=(text:string)=>[...dom.window.document.querySelectorAll('button')].find(item=>item.textContent?.includes(text))!;
    await act(async()=>{button('解析并预览').click();await new Promise(resolve=>setTimeout(resolve,0));});assert.match(dom.window.document.body.textContent!,/不是有效的 UTF-8/);
    Object.defineProperty(picker,'files',{value:[{name:'fixture.csv',size:input.length,arrayBuffer:async()=>new TextEncoder().encode(input).buffer}],configurable:true});await act(async()=>picker.dispatchEvent(new dom.window.Event('change',{bubbles:true})));
    await act(async()=>{button('解析并预览').click();await new Promise(resolve=>setTimeout(resolve,100));});
    assert.match(dom.window.document.body.textContent!,/9007199254740993/);assert.match(dom.window.document.body.textContent!,/原始数值已保留为文本/);assert.match(dom.window.document.body.textContent!,/未知列将作为自定义指标：currency/);assert.equal((button('确认导入') as HTMLButtonElement).disabled,true);
    const check=[...dom.window.document.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].find(el=>el.parentElement?.textContent?.includes('已核对'))!;await act(async()=>check.click());assert.equal((button('确认导入') as HTMLButtonElement).disabled,false);
  }finally{await act(async()=>root.unmount());req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor]of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});

test('leaving during an in-flight import never starts the next row',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true}),original=new Map<string,PropertyDescriptor|undefined>();
  for(const [name,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,MutationObserver:dom.window.MutationObserver,React,IS_REACT_ACT_ENVIRONMENT:true})){original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});}
  Object.defineProperty(dom.window.HTMLDialogElement.prototype,'showModal',{value:function(this:HTMLDialogElement){this.setAttribute('open','');},configurable:true});Object.defineProperty(dom.window.HTMLDialogElement.prototype,'close',{value:function(this:HTMLDialogElement){this.removeAttribute('open');},configurable:true});
  const req=createRequire(import.meta.url),oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};const {MetricImportDialog}=req('../src/components/workbench/Operations.tsx');
  const stamp='2026-01-01T00:00:00Z',account={id:'fixture-account',kind:'accounts',revision:1,createdAt:stamp,updatedAt:stamp,data:{name:'Fixture',platform:'x'}},input=JSON.stringify([{accountId:account.id,asOf:'2026-10-28',values:{followers:1}},{accountId:account.id,asOf:'2026-10-29',values:{followers:2}}]),oldFetch=globalThis.fetch;let calls=0,release!:(response:Response)=>void,message='';
  globalThis.fetch=async()=>{calls++;return await new Promise<Response>(resolve=>{release=resolve;});};const root=createRoot(dom.window.document.getElementById('root')!);let unmounted=false;
  try{
    await act(async()=>root.render(<MetricImportDialog accounts={[account]} metrics={[]} ownerId="fixture-owner" refresh={async()=>{}} notify={(text:string)=>{message=text;}} onClose={()=>{}}/>));
    const picker=dom.window.document.querySelector('input[type=file]')!;Object.defineProperty(picker,'files',{value:[{name:'fixture.json',size:input.length,arrayBuffer:async()=>new TextEncoder().encode(input).buffer}],configurable:true});await act(async()=>picker.dispatchEvent(new dom.window.Event('change',{bubbles:true})));
    const button=(text:string)=>[...dom.window.document.querySelectorAll('button')].find(item=>item.textContent?.includes(text))!;await act(async()=>{button('解析并预览').click();await new Promise(resolve=>setTimeout(resolve,100));});
    await act(async()=>{button('确认导入').click();await new Promise(resolve=>setTimeout(resolve,0));});assert.equal(calls,1);await act(async()=>{root.unmount();unmounted=true;});
    await act(async()=>{release(new Response(JSON.stringify({item:{id:'first'}}),{status:201}));await new Promise(resolve=>setTimeout(resolve,0));});assert.equal(calls,1);assert.match(message,/停止后续导入/);
  }finally{if(!unmounted)await act(async()=>root.unmount());globalThis.fetch=oldFetch;req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor]of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});


test('import confirmation shows and submits raw tokens, excluding non-numeric or unsafe values',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true}),original=new Map<string,PropertyDescriptor|undefined>();
  for(const [name,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,MutationObserver:dom.window.MutationObserver,React,IS_REACT_ACT_ENVIRONMENT:true})){original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});}
  Object.defineProperty(dom.window.HTMLDialogElement.prototype,'showModal',{value:function(this:HTMLDialogElement){this.setAttribute('open','');},configurable:true});Object.defineProperty(dom.window.HTMLDialogElement.prototype,'close',{value:function(this:HTMLDialogElement){this.removeAttribute('open');},configurable:true});
  const req=createRequire(import.meta.url),oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};const {MetricImportDialog}=req('../src/components/workbench/Operations.tsx');
  const stamp='2026-01-01T00:00:00Z',account={id:'fixture-account',kind:'accounts',revision:1,createdAt:stamp,updatedAt:stamp,data:{name:'Fixture',platform:'x'}},input=`[{"accountId":"fixture-account","asOf":"2026-10-28","values":{"views":1.00,"likes":" 1e2 ","shares":9007199254740993,"comments":"24.6K","新增量":2,"lengthy":"1.${'0'.repeat(201)}"},"_metricInputProof":{"forged":true}}]`,oldFetch=globalThis.fetch,requests:Array<{key:string;body:any}>=[];
  globalThis.fetch=async(_input,options)=>{requests.push({key:(options?.headers as Record<string,string>)['Idempotency-Key'],body:JSON.parse(String(options?.body))});return new Response(JSON.stringify({item:{id:'fixture'}}),{status:201});};
  const root=createRoot(dom.window.document.getElementById('root')!);
  try{
    await act(async()=>root.render(<MetricImportDialog accounts={[account]} metrics={[]} ownerId="fixture-owner" refresh={async()=>{}} notify={()=>{}} onClose={()=>{}}/>));
    const picker=dom.window.document.querySelector('input[type=file]')!;Object.defineProperty(picker,'files',{value:[{name:'fixture.json',size:input.length,arrayBuffer:async()=>new TextEncoder().encode(input).buffer}],configurable:true});await act(async()=>picker.dispatchEvent(new dom.window.Event('change',{bubbles:true})));
    const button=(label:string)=>[...dom.window.document.querySelectorAll('button')].find(item=>item.textContent?.includes(label))!;await act(async()=>{button('解析并预览').click();await new Promise(resolve=>setTimeout(resolve,100));});
    assert.match(dom.window.document.body.textContent!,/不认证文件或平台来源/);assert.match(dom.window.document.body.textContent!,/输入无损已核对/);assert.match(dom.window.document.body.textContent!,/1\.00/);assert.match(dom.window.document.body.textContent!,/ 1e2 /);assert.match(button('确认导入').textContent!,/声明输入无损/);assert.match(dom.window.document.body.textContent!,/以下指标无法附加输入无损声明.*lengthy/);
    await act(async()=>{button('确认导入').click();await new Promise(resolve=>setTimeout(resolve,0));});assert.equal(requests.length,1);assert.match(requests[0].key,/:numeric-input-v1$/);assert.deepEqual(requests[0].body.numericInputs,{views:'1.00',likes:' 1e2 ',新增量:'2'});assert.deepEqual(requests[0].body.data.values,{views:'1.00',likes:' 1e2 ',shares:'9007199254740993',comments:'24.6K',新增量:'2',lengthy:1});assert.equal(Object.hasOwn(requests[0].body.data,'_metricInputProof'),false);assert.deepEqual(requests[0].body.data.rawSource._metricInputProof,{forged:true});
  }finally{await act(async()=>root.unmount());globalThis.fetch=oldFetch;req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor]of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});


test('unavailable proof key allows opt-out without changing previously sent rows',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true}),original=new Map<string,PropertyDescriptor|undefined>();
  for(const [name,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,MutationObserver:dom.window.MutationObserver,React,IS_REACT_ACT_ENVIRONMENT:true})){original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});}
  Object.defineProperty(dom.window.HTMLDialogElement.prototype,'showModal',{value:function(this:HTMLDialogElement){this.setAttribute('open','');},configurable:true});Object.defineProperty(dom.window.HTMLDialogElement.prototype,'close',{value:function(this:HTMLDialogElement){this.removeAttribute('open');},configurable:true});
  const req=createRequire(import.meta.url),oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};const {MetricImportDialog}=req('../src/components/workbench/Operations.tsx');
  const stamp='2026-01-01T00:00:00Z',account={id:'fixture-account',kind:'accounts',revision:1,createdAt:stamp,updatedAt:stamp,data:{name:'Fixture',platform:'x'}},input='[{"accountId":"fixture-account","asOf":"2026-10-28","values":{"views":1.00}},{"accountId":"fixture-account","asOf":"2026-10-29","values":{"views":2.00}}]',oldFetch=globalThis.fetch,requests:Array<{key:string;body:any}>=[];
  globalThis.fetch=async(_input,options)=>{requests.push({key:(options?.headers as Record<string,string>)['Idempotency-Key'],body:JSON.parse(String(options?.body))});return requests.length===2?new Response(JSON.stringify({error:'key unavailable',code:'metric_proof_key_unavailable'}),{status:503}):new Response(JSON.stringify({item:{id:'fixture'}}),{status:201});};
  const root=createRoot(dom.window.document.getElementById('root')!);
  try{
    await act(async()=>root.render(<MetricImportDialog accounts={[account]} metrics={[]} ownerId="fixture-owner" refresh={async()=>{}} notify={()=>{}} onClose={()=>{}}/>));
    const picker=dom.window.document.querySelector('input[type=file]')!;Object.defineProperty(picker,'files',{value:[{name:'fixture.json',size:input.length,arrayBuffer:async()=>new TextEncoder().encode(input).buffer}],configurable:true});await act(async()=>picker.dispatchEvent(new dom.window.Event('change',{bubbles:true})));
    const button=(label:string)=>[...dom.window.document.querySelectorAll('button')].find(item=>item.textContent?.includes(label))!;await act(async()=>{button('解析并预览').click();await new Promise(resolve=>setTimeout(resolve,100));});
    const declaration=dom.window.document.querySelector<HTMLInputElement>('[aria-label="声明输入无损"]')!;assert.equal(declaration.checked,true);await act(async()=>{button('确认导入').click();await new Promise(resolve=>setTimeout(resolve,0));});assert.equal(requests.length,2);assert.match(dom.window.document.body.textContent!,/可取消.*声明输入无损/);
    await act(async()=>declaration.click());assert.equal(declaration.checked,false);await act(async()=>{button('确认导入').click();await new Promise(resolve=>setTimeout(resolve,0));});assert.equal(requests.length,4);assert.deepEqual(requests[2],requests[0]);assert.notEqual(requests[3].key,requests[1].key);assert.equal(Object.hasOwn(requests[3].body,'numericInputs'),false);assert.equal(requests[3].body.data.values.views,2);
  }finally{await act(async()=>root.unmount());globalThis.fetch=oldFetch;req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor]of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});
