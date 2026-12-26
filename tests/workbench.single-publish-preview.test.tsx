import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {formatPlatform} from '../src/lib/platform-format';
import {canonical} from '../src/lib/workbench/idempotency-canonical';
import type {WBRecord} from '../src/components/workbench/api';

const req=createRequire(import.meta.url),oldCSS=req.extensions['.css'];req.extensions['.css']=()=>{};
const {PublishPage}=req('../src/components/workbench/PublishPage.tsx');
const {PlatformCompare}=req('../src/components/workbench/PlatformCompare.tsx');
const {WechatFrozenPreview}=req('../src/components/workbench/WechatFrozenPreview.tsx');req.extensions['.css']=oldCSS;
const record=(kind:string,id:string,data:Record<string,unknown>,revision=1):WBRecord=>({kind,id,data,revision,createdAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z'});
async function setup(run:(ctx:{doc:Document;win:Window;root:any;copied:string[];notices:string[];render:(store:any)=>Promise<void>})=>Promise<void>){
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'}),old={window:globalThis.window,document:globalThis.document,navigator:globalThis.navigator,React:(globalThis as any).React};
 const copied:string[]=[],notices:string[]=[];Object.defineProperty(dom.window.navigator,'clipboard',{configurable:true,value:{writeText:async(value:string)=>{copied.push(value);}}});
 for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,React}))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
 (globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;const root=req('react-dom/client').createRoot(dom.window.document.getElementById('root'));
 const render=async(store:any)=>act(async()=>root.render(<PublishPage store={store} refresh={async()=>{}} notify={(message:string)=>notices.push(message)} navigate={()=>{}} ownerId="owner"/>));
 try{await run({doc:dom.window.document,win:dom.window as unknown as Window,root,copied,notices,render});}finally{await act(async()=>root.unmount());dom.window.close();for(const [key,value] of Object.entries(old))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;}
}
async function select(doc:Document,win:Window,value:string){const field=Array.from(doc.querySelectorAll('select')).find(el=>Array.from(el.options).some(option=>option.value===value));assert.ok(field);await act(async()=>{const setter=Object.getOwnPropertyDescriptor((win as any).HTMLSelectElement.prototype,'value')!.set!;setter.call(field,value);field.dispatchEvent(new (win as any).Event('change',{bubbles:true}));});}
async function click(win:Window,button:Element){await act(async()=>{button.dispatchEvent(new (win as any).MouseEvent('click',{bubbles:true}));await Promise.resolve();});}
function button(doc:Document,label:string){const result=Array.from(doc.querySelectorAll('button')).find(el=>el.textContent?.trim()===label);assert.ok(result,label);return result;}

test('single publication preview renders complete saved content and platform details',()=>setup(async({doc,win,render})=>{
 const body='# 标题\n\n'+ '长内容'.repeat(2200)+'\n\n**正文末尾**';
 const wechat=record('variants','v1',{title:'合成稿',body,platform:'wechat',theme:'klein',summary:'合成摘要',cover:'asset-00000000-0000-0000-0000-000000000001'},7);
 const x=record('variants','v2',{title:'测试帖',body:'第一条\n\n---\n\n第二条',platform:'x_thread'},3);
 await render({variants:[wechat,x],accounts:[],tasks:[],connectors:[]});await select(doc,win,'v1');
 const preview=doc.querySelector('[aria-label="已保存平台稿预览"]')!;assert.ok(preview);assert.match(preview.textContent!,/已保存修订 7/);assert.match(preview.textContent!,/克莱因蓝/);assert.match(preview.textContent!,/合成摘要/);assert.match(preview.querySelector('[aria-label="完整正文预览"]')!.textContent!,/正文末尾/);assert.match(preview.querySelector('details pre')!.textContent!,/正文末尾/);assert.match(preview.textContent!,/实际排版和图片处理以平台为准/);
 assert.match(preview.querySelector('img[alt="稿件封面"]')!.getAttribute('src')!,/\/api\/workbench\/assets\//);
 await select(doc,win,'v2');assert.match(doc.querySelector('[aria-label="完整正文预览"]')!.textContent!,/1 \/ 2/);assert.match(doc.querySelector('[aria-label="完整正文预览"]')!.textContent!,/2 \/ 2/);
}));

test('single preview refuses altered legacy WeChat HTML and never inserts an event handler',()=>setup(async({doc,win,render})=>{
 const body='<a title="x > <img src=x onerror=alert(1)>">hey</a>';
 const variants=['editorial','klein','ember'].map((theme,index)=>record('variants','attack-'+index,{title:'合成稿',body,platform:'wechat',theme}));
 await render({variants,accounts:[],tasks:[],connectors:[]});
 for(let i=0;i<variants.length;i++){
  await select(doc,win,'attack-'+i);const preview=doc.querySelector('[aria-label="已保存平台稿预览"]')!;
  assert.match(preview.textContent!,/无法完整保留正文/);assert.equal(preview.querySelector('[onerror]'),null);assert.equal(preview.querySelector('[aria-label="完整正文预览"] img'),null);
 }
}));

test('platform comparison refuses affected legacy templates while a safe template preserves styling',()=>setup(async({doc,root})=>{
 const body='<a title="x > <img src=x onerror=alert(1)>">hey</a>';
 for(const theme of ['editorial','klein','ember']){
  const item=record('variants','v-'+theme,{title:'标题',body,platform:'wechat',theme});
  await act(async()=>root.render(<PlatformCompare key={theme} items={[item]} accounts={[]} current={null} onClose={()=>{}}/>));
  const preview=doc.querySelector('[aria-label="左侧预览"]')!;assert.match(preview.textContent!,/无法完整保留正文/);assert.equal(preview.querySelector('[onerror]'),null);assert.equal(preview.querySelector('[aria-label="左侧正文"] img'),null);
 }
 const normal=record('variants','normal',{title:'标题',body:'## 测试\n\n**正文**',platform:'wechat',theme:'klein'});
 await act(async()=>root.render(<PlatformCompare items={[normal]} accounts={[]} current={null} onClose={()=>{}}/>));
 // Selection is held by the comparison; remount to choose the normal draft.
 await act(async()=>root.render(<PlatformCompare key="normal" items={[normal]} accounts={[]} current={null} onClose={()=>{}}/>));
 assert.match(doc.querySelector('[aria-label="左侧正文"]')!.textContent!,/正文/);assert.ok(doc.querySelector('[aria-label="左侧正文"] strong'));
}));

test('frozen WeChat review rejects content alteration before showing a frame or verifying',()=>setup(async({doc,root})=>{
 const digest=(value:unknown)=>createHash('sha256').update(canonical(value)).digest('hex');
 for(const theme of ['editorial','klein','ember']){
  const snapshot={title:'标题',body:'<a title="x > <img src=x onerror=alert(1)>">hey</a>',platform:'wechat',theme,cover:'',summary:''};const html=formatPlatform(snapshot).html;
  const row={rowId:theme,action:'manual',snapshot,snapshotHash:digest(snapshot),wechatFormatGuard:{version:'wechat-html-sha256-v1',hash:digest({html,posts:null,platform:'wechat'})},wechatMediaStatus:'manual-unfrozen'};
  const statuses:string[]=[];await act(async()=>{root.render(<WechatFrozenPreview key={theme} row={row} ownerId="fixture-owner" onStatus={(_row:unknown,status:string)=>statuses.push(status)}/>);await new Promise(resolve=>setTimeout(resolve,40));});
  assert.match(doc.body.textContent!,/无法完整保留冻结正文/);assert.equal(doc.querySelector('iframe'),null);assert.ok(statuses.includes('invalid'));assert.ok(!statuses.includes('verified'));
 }
}));

test('manual copy always uses frozen task text after the current variant changes',()=>setup(async({doc,win,copied,notices,render})=>{
 const frozen={title:'冻结标题',body:'冻结正文\n![图](/api/workbench/assets/asset-00000000-0000-0000-0000-000000000001)'};
 const task=record('tasks','t1',{type:'publish',status:'manual',action:'manual',variantId:'v1',variantRevision:1,accountId:'a1',title:'冻结标题',snapshot:frozen});
 const store={variants:[record('variants','v1',{title:'修改后的标题',body:'修改后的正文',platform:'manual'},2)],accounts:[],tasks:[task],connectors:[]};await render(store);
 await click(win,button(doc,'复制冻结标题'));await click(win,button(doc,'复制冻结正文'));assert.deepEqual(copied,[frozen.title,frozen.body]);assert.match(doc.body.textContent!,/图片内容未随人工待办冻结/);assert.match(doc.body.textContent!,/私有素材链接需要工作台登录/);assert.match(notices.join(' '),/已复制冻结正文源文本/);
 await render({...store,variants:[record('variants','v1',{title:'又一次修改',body:'新正文',platform:'manual'},3)]});await click(win,button(doc,'复制冻结正文'));assert.equal(copied.at(-1),frozen.body);
}));

test('manual WeChat copy checks and copies saved HTML even when the current draft changes',()=>setup(async({doc,win,copied,notices,render})=>{
 const digest=(value:unknown)=>createHash('sha256').update(canonical(value)).digest('hex');
 const snapshot={title:'冻结标题',body:'## 冻结正文\n\n**原文**\n\n![图](/api/workbench/assets/asset-00000000-0000-0000-0000-000000000001)',platform:'wechat',theme:'klein',cover:'',summary:''};
 const html=formatPlatform(snapshot).html,guard={version:'wechat-html-sha256-v1',hash:digest({html,posts:null,platform:'wechat'})};
 const task=record('tasks','wechat-manual',{type:'publish',status:'manual',action:'manual',snapshot,snapshotHash:digest(snapshot),wechatFormatGuard:guard,manualWechatHtml:html});
 const store={variants:[record('variants','v1',{title:'新标题',body:'新正文',platform:'wechat'},2)],accounts:[],tasks:[task],connectors:[]};
 await render(store);await act(async()=>{await new Promise(resolve=>setTimeout(resolve,50));});
 assert.equal(button(doc,'复制冻结公众号 HTML').disabled,false);assert.match(doc.body.textContent!,/私有图片地址需要登录工作台，无法保证直接粘贴到公众号/);assert.match(doc.body.textContent!,/外链图片内容可能变化/);await click(win,button(doc,'复制冻结公众号 HTML'));assert.equal(copied.at(-1),html);assert.match(notices.join(' '),/只能复制 HTML 源码/);
 const altered=record('tasks','wechat-manual',{...task.data,manualWechatHtml:html+'tampered'},2);await render({...store,tasks:[altered]});await act(async()=>{await new Promise(resolve=>setTimeout(resolve,50));});assert.equal(button(doc,'复制冻结公众号 HTML').disabled,true);assert.match(doc.body.textContent!,/校验失败/);
 const legacy=record('tasks','legacy',{type:'publish',status:'manual',action:'manual',snapshot,snapshotHash:digest(snapshot),wechatFormatGuard:guard});await render({...store,tasks:[legacy]});await act(async()=>{await Promise.resolve();});assert.equal(button(doc,'复制冻结公众号 HTML').disabled,true);assert.match(doc.body.textContent!,/历史待办未保存排版 HTML/);
}));

test('missing snapshot disables copy and clipboard failure leaves source available',()=>setup(async({doc,win,copied,notices,render})=>{
 const noSnapshot=record('tasks','missing',{type:'publish',status:'manual',action:'manual',title:'旧任务'});await render({variants:[],accounts:[],tasks:[noSnapshot],connectors:[]});assert.equal(button(doc,'复制冻结正文').disabled,true);assert.match(doc.body.textContent!,/没有可读取的冻结快照/);
 const task=record('tasks','with',{type:'publish',status:'manual',action:'manual',title:'新任务',snapshot:{title:'冻结',body:'原始文本'}});await render({variants:[],accounts:[],tasks:[task],connectors:[]});Object.defineProperty(win.navigator,'clipboard',{configurable:true,value:{writeText:async()=>{throw Error('denied');}}});await click(win,button(doc,'复制冻结正文'));assert.deepEqual(copied,[]);assert.match(notices.join(' '),/复制失败/);assert.match(doc.querySelector('details pre')!.textContent!,/原始文本/);
}));
