import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act,useCallback,useRef,useState} from 'react';
import {JSDOM} from 'jsdom';
import {createRequire} from 'node:module';
import {EditorView} from '@codemirror/view';
import type {EditorHandle} from '../src/lib/vendor/x-editor/MarkdownEditor';

async function setup(){
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true}),original=new Map<string,PropertyDescriptor|undefined>();
 for(const [name,value] of Object.entries({window:dom.window,Window:dom.window.Window,document:dom.window.document,location:dom.window.location,navigator:dom.window.navigator,MutationObserver:dom.window.MutationObserver,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,DOMRect:dom.window.DOMRect,addEventListener:dom.window.addEventListener.bind(dom.window),removeEventListener:dom.window.removeEventListener.bind(dom.window),getComputedStyle:dom.window.getComputedStyle.bind(dom.window),React,IS_REACT_ACT_ENVIRONMENT:true})) {original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});}
 Object.defineProperty(dom.window.Range.prototype,'getClientRects',{value:()=>[],configurable:true});
 const req=createRequire(import.meta.url),oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};const {createRoot}=req('react-dom/client');const root=createRoot(dom.window.document.getElementById('root')!);
 return {dom,req,root,async cleanup(){await act(async()=>root.unmount());req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor] of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}};
}
const tick=()=>new Promise(resolve=>setTimeout(resolve,20));

test('canvas token offsets retain every source character and refuse normalization',async()=>{
 const {req,cleanup}=await setup();try{
  const {canvasBlocks}=req('../src/components/workbench/WritingCanvas.tsx');
  const source='# 标题\n\n文字 [来源][one]\n\n[one]: https://example.test\n\n| A | B |\n| - | - |\n| 甲 | 乙 |\n\n```js\nconst x=1;\n```\n\n<div>原始 HTML</div>\n';
  const parsed=canvasBlocks(source);assert.equal(parsed.error,'');for(const block of parsed.blocks)assert.equal(source.slice(block.from,block.to),block.raw);
  assert.ok(parsed.blocks.some((block:any)=>block.type==='def'&&!block.editable));assert.ok(parsed.blocks.some((block:any)=>block.type==='html'&&!block.editable));
  assert.ok(canvasBlocks('a\r\n\r\nb').error);assert.ok(canvasBlocks('x'.repeat(250001)).error);
  const unsafe=canvasBlocks('## <img src=x onerror=alert(1)>\n\n[bad](javascript:alert(1))\n');assert.equal(unsafe.error,'');assert.doesNotMatch(unsafe.blocks.map((block:any)=>block.html).join(''),/onerror|javascript:/i);
 }finally{await cleanup();}
});

test('CreationPage blocks saving, export and navigation while a canvas block is pending',async()=>{
 const {dom,req,root,cleanup}=await setup(),{CreationPage}=req('../src/components/workbench/Creation.tsx'),oldFetch=globalThis.fetch;let writes=0,leave:(()=>Promise<void>)|undefined;
 globalThis.fetch=async(_url,options)=>{if(options?.method&&options.method!=='GET')writes++;return new Response(JSON.stringify({items:[]}),{status:200});};
 const stamp='2026-01-01T00:00:00Z',project={id:'p-canvas',kind:'projects',data:{title:'项目',body:'# 标题\n\n原始段落\n'},revision:1,createdAt:stamp,updatedAt:stamp},store={projects:[project],variants:[],topics:[],accounts:[],models:[],articles:[],assets:[],formatPresets:[]};
 const byText=(label:string)=>[...dom.window.document.querySelectorAll<HTMLButtonElement>('button')].find(button=>button.textContent===label)!;
 try{
  await act(async()=>{root.render(<CreationPage store={store} selection="p-canvas" ownerId="owner-canvas" refresh={async()=>{}} notify={()=>{}} navigate={()=>{}} registerLeaveGuard={(fn:any)=>{leave=fn;return()=>{leave=undefined;};}}/>);await tick();});
  await act(async()=>byText('写作画布').click());await act(async()=>[...dom.window.document.querySelectorAll<HTMLElement>('.wb-canvas-block')].find(node=>node.textContent?.includes('原始段落'))!.click());
  const input=dom.window.document.querySelector<HTMLTextAreaElement>('textarea[aria-label="编辑当前 Markdown 内容块"]')!;
  await act(async()=>{Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value')!.set!.call(input,'未应用编辑');input.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});
  assert.equal(byText('保存').disabled,true);assert.equal(byText('导出 Markdown').disabled,true);assert.equal(byText('Markdown 源码').disabled,true);assert.ok(leave);await assert.rejects(leave!(),/应用或取消/);
  await act(async()=>{await new Promise(resolve=>setTimeout(resolve,1500));});assert.equal(writes,0);
  await act(async()=>byText('应用当前块').click());assert.equal(byText('Markdown 源码').disabled,false);
  assert.match(dom.window.document.querySelector('.wb-article-preview')?.textContent||'',/未应用编辑/);
  await act(async()=>byText('Markdown 源码').click());const view=EditorView.findFromDOM(dom.window.document.querySelector<HTMLElement>('.cm-editor')!);assert.ok(view);assert.match(view.state.doc.toString(),/未应用编辑/);
 }finally{globalThis.fetch=oldFetch;await cleanup();}
});

test('pending canvas drafts block baseline review and conflict export; delayed review cannot replace a draft',async()=>{
 const {dom,req,root,cleanup}=await setup(),{CreationPage}=req('../src/components/workbench/Creation.tsx'),oldFetch=globalThis.fetch;let release:(()=>void)|undefined,writes=0,hold=false;
 const stamp='2026-01-01T00:00:00Z',project={id:'p-guard',kind:'projects',data:{title:'项目',body:'源稿'},revision:1,createdAt:stamp,updatedAt:stamp},variant={id:'v-guard',kind:'variants',data:{projectId:'p-guard',platform:'wechat',title:'公众号稿',body:'## 原始标题\n\n原始段落',theme:'klein'},revision:1,createdAt:stamp,updatedAt:stamp},store={projects:[project],variants:[variant],topics:[],accounts:[],models:[],articles:[],assets:[],formatPresets:[]};
 const gate=()=>new Promise<void>(resolve=>{release=resolve;});let waiting:Promise<void>|undefined;
 globalThis.fetch=async(input,options)=>{const url=String(input);if(options?.method&&options.method!=='GET'){writes++;return new Response(JSON.stringify({error:'版本冲突'}),{status:409});}if(hold&&url.includes('/records/')){waiting??=gate();await waiting;}return new Response(JSON.stringify(url.includes('/records/projects/')?{item:project}:url.includes('/records/variants/')?{item:variant}:{items:[]}),{status:200});};
 const byText=(label:string)=>[...dom.window.document.querySelectorAll<HTMLButtonElement>('button')].find(button=>button.textContent===label)!;
 try{
  await act(async()=>{root.render(<CreationPage store={store} selection="v-guard" ownerId="owner-guard" refresh={async()=>{}} notify={()=>{}} navigate={()=>{}}/>);await new Promise(resolve=>setTimeout(resolve,100));});
  await act(async()=>byText('保存').click());assert.match(dom.window.document.body.textContent!,/版本冲突/);
  await act(async()=>byText('写作画布').click());await act(async()=>[...dom.window.document.querySelectorAll<HTMLElement>('.wb-canvas-block')].find(node=>node.textContent?.includes('原始段落'))!.click());
  const input=dom.window.document.querySelector<HTMLTextAreaElement>('textarea[aria-label="编辑当前 Markdown 内容块"]')!;await act(async()=>{Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value')!.set!.call(input,'保留的草稿');input.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});
  assert.equal(byText('导出当前稿并载入服务器版本').disabled,true);assert.equal(byText('查看差异并处理').disabled,true);assert.equal(byText('平台对比').disabled,true);assert.equal(writes,1);
  dom.window.confirm=()=>true;await act(async()=>byText('取消编辑').click());hold=true;await act(async()=>{byText('查看差异并处理').click();await tick();});
  await act(async()=>[...dom.window.document.querySelectorAll<HTMLElement>('.wb-canvas-block')].find(node=>node.textContent?.includes('原始段落'))!.click());
  const second=dom.window.document.querySelector<HTMLTextAreaElement>('textarea[aria-label="编辑当前 Markdown 内容块"]')!;await act(async()=>{Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value')!.set!.call(second,'异步期间草稿');second.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});
  assert.ok(release);await act(async()=>{release!();await tick();});assert.equal(dom.window.document.querySelector<HTMLTextAreaElement>('textarea[aria-label="编辑当前 Markdown 内容块"]')!.value,'异步期间草稿');assert.equal(dom.window.document.querySelector('dialog[aria-label="核对资料基线"]'),null);assert.equal(writes,1);
 }finally{globalThis.fetch=oldFetch;await cleanup();}
});

test('block editing applies only its range, shares undo, preserves composition and refuses stale source',async()=>{
 const {dom,req,root,cleanup}=await setup(),{MarkdownEditor}=req('../src/lib/vendor/x-editor/MarkdownEditor.tsx'),{WritingCanvas}=req('../src/components/workbench/WritingCanvas.tsx');
 const initial='# 标题\n\n第一段 **粗体**\n\n[ref]: https://example.test\n\n末尾\n';let view:EditorView|undefined,blocked=false,external:(next:string)=>void=()=>{};
 function Fixture(){const [body,setBody]=useState(initial),[owner,setOwner]=useState('owner-a'),editor=useRef<EditorHandle>(null);external=setBody;const onBlocked=useCallback((value:boolean)=>{blocked=value;},[]);return <><button onClick={()=>setOwner('owner-b')}>换账号</button><button onClick={()=>setOwner('owner-a')}>原账号</button><button onClick={()=>editor.current?.undo()}>撤销画布编辑</button><MarkdownEditor ref={editor} value={body} onChange={setBody} theme="light" onImage={()=>{}}/><WritingCanvas key={owner} ownerId={owner} recordId="fixture-article" body={body} onBlocked={onBlocked} apply={(expected:string,from:number,to:number,value:string)=>editor.current?.replaceSourceRange(expected,from,to,value)??false}/></>;}
 const byText=(label:string)=>[...dom.window.document.querySelectorAll<HTMLButtonElement>('button')].find(button=>button.textContent===label)!;
 const write=(value:string)=>{const input=dom.window.document.querySelector<HTMLTextAreaElement>('textarea[aria-label="编辑当前 Markdown 内容块"]')!;Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value')!.set!.call(input,value);input.dispatchEvent(new dom.window.Event('input',{bubbles:true}));return input;};
 try{
  await act(async()=>{root.render(<Fixture/>);await tick();});view=EditorView.findFromDOM(dom.window.document.querySelector<HTMLElement>('.cm-editor')!);assert.ok(view);
  const block=[...dom.window.document.querySelectorAll<HTMLElement>('.wb-canvas-block')].find(node=>node.textContent?.includes('第一段'))!;await act(async()=>block.click());assert.equal(blocked,true);
  await act(async()=>write('修改 😀\n\n新段落\n'));assert.equal(view!.state.doc.toString(),initial);
  const input=dom.window.document.querySelector<HTMLTextAreaElement>('textarea[aria-label="编辑当前 Markdown 内容块"]')!;
  await act(async()=>input.dispatchEvent(new dom.window.CompositionEvent('compositionstart',{bubbles:true})));assert.equal(byText('应用当前块').disabled,true);
  await act(async()=>input.dispatchEvent(new dom.window.CompositionEvent('compositionend',{bubbles:true})));await act(async()=>byText('应用当前块').click());
  const changed='# 标题\n\n修改 😀\n\n新段落\n\n\n[ref]: https://example.test\n\n末尾\n';assert.equal(view!.state.doc.toString(),changed);assert.equal(blocked,false);
  await act(async()=>byText('撤销画布编辑').click());assert.equal(view!.state.doc.toString(),initial);
  await act(async()=>byText('在文末添加内容').click());await act(async()=>write('\n新增段落'));await act(async()=>byText('应用当前块').click());assert.equal(view!.state.doc.toString(),initial+'\n新增段落');await act(async()=>byText('撤销画布编辑').click());assert.equal(view!.state.doc.toString(),initial);
  await act(async()=>[...dom.window.document.querySelectorAll<HTMLElement>('.wb-canvas-block')].find(node=>node.textContent?.includes('第一段'))!.click());await act(async()=>write('保留草稿'));
  await act(async()=>{external(initial+'外部变更');await tick();});await act(async()=>byText('应用当前块').click());assert.match(dom.window.document.body.textContent!,/正文已变化/);assert.equal(dom.window.document.querySelector<HTMLTextAreaElement>('textarea[aria-label="编辑当前 Markdown 内容块"]')!.value,'保留草稿');
  await act(async()=>byText('换账号').click());assert.doesNotMatch(dom.window.document.body.textContent!,/保留草稿/);const unload=new dom.window.Event('beforeunload',{cancelable:true});dom.window.dispatchEvent(unload);assert.equal(unload.defaultPrevented,true);await act(async()=>byText('原账号').click());assert.equal(dom.window.document.querySelector<HTMLTextAreaElement>('textarea[aria-label="编辑当前 Markdown 内容块"]')!.value,'保留草稿');
 }finally{await cleanup();}
});
