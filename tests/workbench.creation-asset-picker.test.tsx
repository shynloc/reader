import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {createRequire} from 'node:module';
import {EditorView} from '@codemirror/view';
import {undo} from '@codemirror/commands';
import type {WBRecord} from '../src/components/workbench/api';

const stamp='2026-01-01T00:00:00Z';
const make=(id:string,kind:string,data:Record<string,unknown>):WBRecord=>({id,kind,data,revision:1,createdAt:stamp,updatedAt:stamp});
async function setup(){
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true}),original=new Map<string,PropertyDescriptor|undefined>();
 for(const [name,value] of Object.entries({window:dom.window,Window:dom.window.Window,document:dom.window.document,location:dom.window.location,navigator:dom.window.navigator,MutationObserver:dom.window.MutationObserver,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,DOMRect:dom.window.DOMRect,addEventListener:dom.window.addEventListener.bind(dom.window),removeEventListener:dom.window.removeEventListener.bind(dom.window),getComputedStyle:dom.window.getComputedStyle.bind(dom.window),React,IS_REACT_ACT_ENVIRONMENT:true})){original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});}
 Object.defineProperty(dom.window.HTMLDialogElement.prototype,'showModal',{value:function(this:HTMLDialogElement){this.setAttribute('open','');},configurable:true});
 Object.defineProperty(dom.window.HTMLDialogElement.prototype,'close',{value:function(this:HTMLDialogElement){this.removeAttribute('open');},configurable:true});
 Object.defineProperty(dom.window.Range.prototype,'getClientRects',{value:()=>[],configurable:true});
 const req=createRequire(import.meta.url),oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};
 const root=createRoot(dom.window.document.getElementById('root')!);
 return {dom,root,req,async cleanup(){await act(async()=>root.unmount());req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor] of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}};
}
const tick=()=>new Promise(resolve=>setTimeout(resolve,20));

test('visual picker filters, searches, paginates, reports stale coverage and image errors without writes',async()=>{
 const {dom,root,req,cleanup}=await setup(),{CreationAssetPicker}=req('../src/components/workbench/CreationAssetPicker.tsx');
 let picked:any=null,loads=0,refreshes=0;const assets=[...Array.from({length:15},(_,i)=>make('asset-'+String(i).padStart(2,'0'),'assets',{name:'图 '+i,mime:'image/png',width:640,height:480})),make('archived','assets',{name:'归档图',mime:'image/png',status:'archived'}),make('not-image','assets',{name:'文档',mime:'application/pdf'})];
 const props={items:assets,selectedUrl:'',onSelect:(value:any)=>{picked=value;},coverage:{loaded:17,total:20,hasMore:true,changed:false,cursor:'asset-14'},loadMore:async(kind:string)=>{assert.equal(kind,'assets');loads++;},refresh:async()=>{refreshes++;}};
 try{
  await act(async()=>root.render(<CreationAssetPicker {...props}/>));
  assert.equal(dom.window.document.querySelectorAll('.wb-asset-picker-card').length,12);assert.doesNotMatch(dom.window.document.body.textContent!,/归档图|文档/);assert.match(dom.window.document.body.textContent!,/还有更多素材未载入/);
  const buttons=()=>[...dom.window.document.querySelectorAll('button')];
  await act(async()=>buttons().find(b=>b.textContent==='下一页')!.click());assert.equal(dom.window.document.querySelectorAll('.wb-asset-picker-card').length,3);
  await act(async()=>buttons().find(b=>b.textContent==='继续载入素材')!.click());assert.equal(loads,1);
  await act(async()=>{dom.window.document.querySelector<HTMLImageElement>('.wb-asset-picker-card img')!.dispatchEvent(new dom.window.Event('error'));});assert.match(dom.window.document.body.textContent!,/图片无法预览/);
  await act(async()=>dom.window.document.querySelector<HTMLButtonElement>('.wb-asset-picker-card')!.click());assert.deepEqual(picked,{url:'/api/workbench/assets/asset-12',name:'图 12'});
  await act(async()=>root.render(<CreationAssetPicker {...props} selectedUrl={picked.url} coverage={{...props.coverage,changed:true}}/>));assert.equal(dom.window.document.querySelector('[aria-pressed=true]')?.getAttribute('aria-label'),'选择图片 图 12');assert.match(dom.window.document.body.textContent!,/列表在加载时发生变化/);
  await act(async()=>buttons().find(b=>b.textContent==='刷新素材列表')!.click());assert.equal(refreshes,1);
  const input=dom.window.document.querySelector<HTMLInputElement>('input[type=search]')!;const set=Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype,'value')!.set!;
  await act(async()=>{set.call(input,'图 3');input.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});assert.equal(dom.window.document.querySelectorAll('.wb-asset-picker-card').length,1);assert.equal(dom.window.document.querySelector('.wb-asset-picker-card')?.getAttribute('aria-label'),'选择图片 图 3');
 }finally{await cleanup();}
});

test('creation uses selected image for source body, WeChat cover and X attachment without changing another draft',async()=>{
 const {dom,root,req,cleanup}=await setup(),{CreationPage}=req('../src/components/workbench/Creation.tsx');
 const archived='![旧图](/api/workbench/assets/archived)',project=make('p','projects',{title:'项目',body:'前后\n\n'+archived}),asset=make('asset-1','assets',{name:'测试图片',mime:'image/png',url:'/api/workbench/assets/asset-1'}),oldFetch=globalThis.fetch;
 const variants=['wechat','x_post','x_thread'].map(platform=>make('v-'+platform,'variants',{projectId:'p',platform,title:platform,body:'原稿',theme:'klein',cover:'',mediaAssets:[]}));
 const store={projects:[project],variants,assets:[asset],topics:[],accounts:[],models:[],articles:[],formatPresets:[]};
 globalThis.fetch=async()=>new Response(JSON.stringify({items:[]}),{status:200});
 const byText=(label:string)=>[...dom.window.document.querySelectorAll<HTMLButtonElement>('button')].find(button=>button.textContent===label)!;
 const render=async(selection:string)=>{await act(async()=>{root.render(<CreationPage key={selection} store={store} selection={selection} ownerId="fixture-owner" refresh={async()=>{}} notify={()=>{}} navigate={()=>{}}/>);await tick();});};
 const choose=async()=>{await act(async()=>byText('图片').click());const dialog=dom.window.document.querySelector('dialog[aria-label="插入图片或设置封面"]')!;await act(async()=>dialog.querySelector<HTMLButtonElement>('[aria-label="选择图片 测试图片"]')!.click());return dialog;};
 try{
  await render('p');const view=EditorView.findFromDOM(dom.window.document.querySelector<HTMLElement>('.cm-content')!)!;await act(async()=>view.dispatch({selection:{anchor:1}}));let dialog=await choose();
  assert.equal(dialog.querySelector<HTMLInputElement>('input[placeholder^="https"]')!.value,'/api/workbench/assets/asset-1');await act(async()=>{dialog.querySelector<HTMLFormElement>('form')!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));});
  assert.equal(view.state.doc.toString(),'前![测试图片](/api/workbench/assets/asset-1)后\n\n'+archived);assert.equal(variants[0].data.body,'原稿');
  await render('v-wechat');dialog=await choose();const select=dialog.querySelector<HTMLSelectElement>('select')!;await act(async()=>{select.value='cover';select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});assert.ok(byText('设置封面'));await act(async()=>dialog.querySelector<HTMLFormElement>('form')!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true})));assert.equal(dom.window.document.querySelector<HTMLInputElement>('input[placeholder="发布管理会校验和上传"]')!.value,'/api/workbench/assets/asset-1');
  for(const platform of ['x_post','x_thread']){await render('v-'+platform);dialog=await choose();assert.match(dialog.textContent!,/帖文图片附件/);assert.ok(byText('添加图片附件'));await act(async()=>dialog.querySelector<HTMLFormElement>('form')!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true})));assert.equal(dom.window.document.querySelectorAll('.wb-media-attachments img').length,1);assert.equal(EditorView.findFromDOM(dom.window.document.querySelector<HTMLElement>('.cm-content')!)!.state.doc.toString(),'原稿');}
 }finally{globalThis.fetch=oldFetch;await cleanup();}
});

test('an owner change closes a pending selection and does not write it into a draft',async()=>{
 const {dom,root,req,cleanup}=await setup(),{CreationPage}=req('../src/components/workbench/Creation.tsx');
 const project=make('p','projects',{title:'项目',body:'未改正文'}),asset=make('asset-1','assets',{name:'测试图片',mime:'image/png'}),oldFetch=globalThis.fetch;let writes=0;
 globalThis.fetch=async(_input,options)=>{if(options?.method==='PATCH')writes++;return new Response(JSON.stringify({items:[]}),{status:200});};
 const props={store:{projects:[project],variants:[],assets:[asset],topics:[],accounts:[],models:[],articles:[]},selection:'p',refresh:async()=>{},notify:()=>{},navigate:()=>{}};
 try{
  await act(async()=>{root.render(<CreationPage {...props} ownerId="owner-a"/>);await tick();});
  await act(async()=>[...dom.window.document.querySelectorAll('button')].find(b=>b.textContent==='图片')!.click());
  await act(async()=>dom.window.document.querySelector<HTMLButtonElement>('[aria-label="选择图片 测试图片"]')!.click());
  await act(async()=>{root.render(<CreationPage {...props} ownerId="owner-b"/>);await tick();});
  assert.equal(dom.window.document.querySelector('dialog[aria-label="插入图片或设置封面"]'),null);assert.equal(EditorView.findFromDOM(dom.window.document.querySelector<HTMLElement>('.cm-content')!)!.state.doc.toString(),'未改正文');assert.equal(writes,0);
  await act(async()=>[...dom.window.document.querySelectorAll('button')].find(b=>b.textContent==='图片')!.click());assert.equal(dom.window.document.querySelector<HTMLInputElement>('dialog input[placeholder^="https"]')!.value,'');
 }finally{globalThis.fetch=oldFetch;await cleanup();}
});

test('an upload finishing after owner change stays in the original library and is not inserted',async()=>{
 const {dom,root,req,cleanup}=await setup(),{CreationPage}=req('../src/components/workbench/Creation.tsx');
 const project=make('p','projects',{title:'项目',body:'未改正文'}),oldFetch=globalThis.fetch,notices:string[]=[];let uploads=0,resolveUpload!:(response:Response)=>void;
 globalThis.fetch=async(_input,options)=>{if(options?.method==='POST'){assert.equal((options.headers as Record<string,string>)['x-workbench-expected-owner'],'owner-a');uploads++;return await new Promise<Response>(resolve=>{resolveUpload=resolve;});}return new Response(JSON.stringify({items:[]}),{status:200});};
 const props={store:{projects:[project],variants:[],assets:[],topics:[],accounts:[],models:[],articles:[]},selection:'p',refresh:async()=>{},notify:(message:string)=>notices.push(message),navigate:()=>{}};
 try{
  await act(async()=>{root.render(<CreationPage {...props} ownerId="owner-a"/>);await tick();});await act(async()=>[...dom.window.document.querySelectorAll('button')].find(b=>b.textContent==='图片')!.click());
  const file=dom.window.document.querySelector<HTMLInputElement>('dialog input[type=file]')!;Object.defineProperty(file,'files',{value:[new dom.window.File(['fake'],'fixture.png',{type:'image/png'})],configurable:true});
  await act(async()=>{file.dispatchEvent(new dom.window.Event('change',{bubbles:true}));file.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});assert.equal(uploads,1);
  await act(async()=>{root.render(<CreationPage {...props} ownerId="owner-b"/>);await tick();});
  await act(async()=>{resolveUpload(new Response(JSON.stringify({item:{data:{url:'/api/workbench/assets/asset-1'}}}),{status:200}));await tick();});
  assert.equal(EditorView.findFromDOM(dom.window.document.querySelector<HTMLElement>('.cm-content')!)!.state.doc.toString(),'未改正文');assert.match(notices.at(-1)!,/未插入当前稿件.*原账号核对素材库/);
 }finally{globalThis.fetch=oldFetch;await cleanup();}
});

test('missing owner prevents uploading before any request',async()=>{
 const {dom,root,req,cleanup}=await setup(),{CreationPage}=req('../src/components/workbench/Creation.tsx');
 const project=make('p','projects',{title:'项目',body:'正文'}),oldFetch=globalThis.fetch,notices:string[]=[];let uploads=0;
 globalThis.fetch=async(_input,options)=>{if(options?.method==='POST')uploads++;return new Response(JSON.stringify({items:[]}),{status:200});};
 const props={store:{projects:[project],variants:[],assets:[],topics:[],accounts:[],models:[],articles:[]},selection:'p',refresh:async()=>{},notify:(message:string)=>notices.push(message),navigate:()=>{}};
 try{
  await act(async()=>{root.render(<CreationPage {...props}/>);await tick();});await act(async()=>[...dom.window.document.querySelectorAll('button')].find(b=>b.textContent==='图片')!.click());
  const file=dom.window.document.querySelector<HTMLInputElement>('dialog input[type=file]')!;Object.defineProperty(file,'files',{value:[new dom.window.File(['fake'],'fixture.png',{type:'image/png'})],configurable:true});
  await act(async()=>file.dispatchEvent(new dom.window.Event('change',{bubbles:true})));assert.equal(uploads,0);assert.match(notices.at(-1)!,/账号尚未确认/);
 }finally{globalThis.fetch=oldFetch;await cleanup();}
});

test('delayed multi-image paste follows the original mapped anchor without replacing later selection',async()=>{
 const {dom,root,req,cleanup}=await setup(),{CreationPage}=req('../src/components/workbench/Creation.tsx');
 const project=make('p','projects',{title:'项目',body:'ABCDE'}),oldFetch=globalThis.fetch,notices:string[]=[];let resolveFirst!:(response:Response)=>void,uploads=0;
 globalThis.fetch=async(_input,options)=>{if(options?.method==='POST'){uploads++;if(uploads===1)return await new Promise<Response>(resolve=>{resolveFirst=resolve;});return new Response(JSON.stringify({item:{data:{url:'/api/workbench/assets/two'}}}),{status:200});}return new Response(JSON.stringify({items:[]}),{status:200});};
 const props={store:{projects:[project],variants:[],assets:[],topics:[],accounts:[],models:[],articles:[]},selection:'p',ownerId:'owner',refresh:async()=>{},notify:(message:string)=>notices.push(message),navigate:()=>{}};
 try{
  await act(async()=>{root.render(<CreationPage {...props}/>);await tick();});const view=EditorView.findFromDOM(dom.window.document.querySelector<HTMLElement>('.cm-content')!)!;
  await act(async()=>view.dispatch({selection:{anchor:1,head:3}}));
  const paste=new dom.window.Event('paste',{bubbles:true,cancelable:true});Object.defineProperty(paste,'clipboardData',{value:{getData:()=>'',files:[new dom.window.File(['1'],'one.png',{type:'image/png'}),new dom.window.File(['2'],'two.png',{type:'image/png'})]}});
  await act(async()=>view.contentDOM.dispatchEvent(paste));assert.equal(uploads,1);assert.equal(paste.defaultPrevented,true);
  await act(async()=>view.dispatch({changes:{from:0,insert:'Z'},selection:{anchor:5,head:6}}));
  await act(async()=>{resolveFirst(new Response(JSON.stringify({item:{data:{url:'/api/workbench/assets/one'}}}),{status:200}));await tick();await tick();});
  assert.equal(uploads,2);assert.equal(view.state.doc.toString(),'ZABC![one.png](/api/workbench/assets/one)![two.png](/api/workbench/assets/two)DE');
  assert.match(dom.window.document.body.textContent!,/one.png：已保存并插入正文/);assert.match(dom.window.document.body.textContent!,/two.png：已保存并插入正文/);
  await act(async()=>{assert.equal(undo(view),true);});assert.equal(view.state.doc.toString(),'ZABC![one.png](/api/workbench/assets/one)DE');
 }finally{globalThis.fetch=oldFetch;await cleanup();}
});

test('deleting across the anchor keeps uploaded image in the library without replacing text',async()=>{
 const {dom,root,req,cleanup}=await setup(),{CreationPage}=req('../src/components/workbench/Creation.tsx');
 const project=make('p','projects',{title:'项目',body:'ABCDE'}),oldFetch=globalThis.fetch;let resolveUpload!:(response:Response)=>void;
 globalThis.fetch=async(_input,options)=>options?.method==='POST'?await new Promise<Response>(resolve=>{resolveUpload=resolve;}):new Response(JSON.stringify({items:[]}),{status:200});
 const props={store:{projects:[project],variants:[],assets:[],topics:[],accounts:[],models:[],articles:[]},selection:'p',ownerId:'owner',refresh:async()=>{},notify:()=>{},navigate:()=>{}};
 try{
  await act(async()=>{root.render(<CreationPage {...props}/>);await tick();});const view=EditorView.findFromDOM(dom.window.document.querySelector<HTMLElement>('.cm-content')!)!;
  await act(async()=>view.dispatch({selection:{anchor:2}}));const paste=new dom.window.Event('paste',{bubbles:true,cancelable:true});Object.defineProperty(paste,'clipboardData',{value:{getData:()=>'',files:[new dom.window.File(['1'],'one.png',{type:'image/png'})]}});await act(async()=>view.contentDOM.dispatchEvent(paste));
  await act(async()=>view.dispatch({changes:{from:0,to:4},selection:{anchor:1}}));await act(async()=>{resolveUpload(new Response(JSON.stringify({item:{data:{url:'/api/workbench/assets/one'}}}),{status:200}));await tick();});
  assert.equal(view.state.doc.toString(),'E');assert.match(dom.window.document.body.textContent!,/已保存，插入位置不可用/);
 }finally{globalThis.fetch=oldFetch;await cleanup();}
});

test('drop uses its actual coordinate and a failed upload stops remaining images',async()=>{
 const {dom,root,req,cleanup}=await setup(),{CreationPage}=req('../src/components/workbench/Creation.tsx');
 const project=make('p','projects',{title:'项目',body:'ABCDE'}),oldFetch=globalThis.fetch;let requests=0,resolveFirst!:(response:Response)=>void;
 globalThis.fetch=async(_input,options)=>{if(options?.method==='POST'){requests++;return await new Promise<Response>(resolve=>{resolveFirst=resolve;});}return new Response(JSON.stringify({items:[]}),{status:200});};
 const props={store:{projects:[project],variants:[],assets:[],topics:[],accounts:[],models:[],articles:[]},selection:'p',ownerId:'owner',refresh:async()=>{},notify:()=>{},navigate:()=>{}};
 try{
  await act(async()=>{root.render(<CreationPage {...props}/>);await tick();});const view=EditorView.findFromDOM(dom.window.document.querySelector<HTMLElement>('.cm-content')!)!;await act(async()=>view.dispatch({selection:{anchor:0}}));
  view.posAtCoords=()=>4;const drop=new dom.window.MouseEvent('drop',{bubbles:true,cancelable:true,clientX:10,clientY:20});Object.defineProperty(drop,'dataTransfer',{value:{files:[new dom.window.File(['1'],'one.png',{type:'image/png'}),new dom.window.File(['2'],'two.png',{type:'image/png'}),new dom.window.File(['3'],'three.png',{type:'image/png'})]}});await act(async()=>view.contentDOM.dispatchEvent(drop));
  await act(async()=>{resolveFirst(new Response(JSON.stringify({item:{data:{url:'/api/workbench/assets/one'}}}),{status:200}));await tick();});assert.equal(requests,2);
  await act(async()=>{resolveFirst(new Response('{}',{status:503}));await tick();});assert.equal(requests,2);assert.equal(view.state.doc.toString(),'ABCD![one.png](/api/workbench/assets/one)E');assert.match(dom.window.document.body.textContent!,/two.png：结果待核对/);assert.match(dom.window.document.body.textContent!,/three.png：未处理/);
 }finally{globalThis.fetch=oldFetch;await cleanup();}
});

test('multiple images report format and size rejections and continue after a definite 4xx',async()=>{
 const {dom,root,req,cleanup}=await setup(),{CreationPage}=req('../src/components/workbench/Creation.tsx');
 const project=make('p','projects',{title:'项目',body:'ABCDE'}),oldFetch=globalThis.fetch;let requests=0;
 globalThis.fetch=async(_input,options)=>{if(options?.method==='POST'){requests++;if(requests===1)return new Response(JSON.stringify({error:'图片无效'}),{status:415});return new Response(JSON.stringify({item:{data:{url:'/api/workbench/assets/valid'}}}),{status:200});}return new Response(JSON.stringify({items:[]}),{status:200});};
 const props={store:{projects:[project],variants:[],assets:[],topics:[],accounts:[],models:[],articles:[]},selection:'p',ownerId:'owner',refresh:async()=>{},notify:()=>{},navigate:()=>{}};
 try{
  await act(async()=>{root.render(<CreationPage {...props}/>);await tick();});const view=EditorView.findFromDOM(dom.window.document.querySelector<HTMLElement>('.cm-content')!)!;
  const paste=new dom.window.Event('paste',{bubbles:true,cancelable:true});Object.defineProperty(paste,'clipboardData',{value:{getData:()=>'',files:[new dom.window.File(['svg'],'bad.svg',{type:'image/svg+xml'}),new dom.window.File([new Uint8Array(10*1024*1024+1)],'large.png',{type:'image/png'}),new dom.window.File(['bad'],'reject.png',{type:'image/png'}),new dom.window.File(['ok'],'ok.png',{type:'image/png'})]}});
  await act(async()=>{view.contentDOM.dispatchEvent(paste);await tick();await tick();});assert.equal(requests,2);
  const text=dom.window.document.body.textContent!;assert.match(text,/bad.svg：未处理/);assert.match(text,/large.png：未处理/);assert.match(text,/reject.png：未保存：图片无效/);assert.match(text,/ok.png：已保存并插入正文/);
  assert.equal(view.state.doc.toString(),'![ok.png](/api/workbench/assets/valid)ABCDE');
 }finally{globalThis.fetch=oldFetch;await cleanup();}
});
