import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {formatPlatform} from '../src/lib/platform-format';
import {canonical} from '../src/lib/workbench/idempotency-canonical';
import {paintWechatPreview} from './helpers/wechat-preview-dom';
import type {WBRecord} from '../src/components/workbench/api';

const requireModule=createRequire(import.meta.url),oldCss=requireModule.extensions['.css'];
requireModule.extensions['.css']=()=>{};
const {BatchPublish}=requireModule('../src/components/workbench/BatchPublish.tsx');
const {PublishPage}=requireModule('../src/components/workbench/PublishPage.tsx');
requireModule.extensions['.css']=oldCss;
const record=(kind:string,id:string,data:Record<string,unknown>,revision=1):WBRecord=>({kind,id,data,revision,createdAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z'});
const project=record('projects','p1',{title:'合成项目'}),variants=[record('variants','v1',{projectId:'p1',platform:'wechat',title:'合成公众号稿',body:'一'}),record('variants','v2',{projectId:'p1',platform:'x_article',title:'合成 X 稿',body:'二'}),record('variants','v3',{projectId:'p1',platform:'wordpress',title:'合成博客稿',body:'三'})];
const accounts=[record('accounts','a1',{name:'合成公众号',platform:'wechat',enabled:true,timezone:'Asia/Shanghai'}),record('accounts','a2',{name:'合成 X',platform:'x',enabled:true,timezone:'America/New_York'}),record('accounts','a3',{name:'合成博客',platform:'blog',enabled:true,timezone:'Asia/Shanghai'})];
const store={projects:[project],variants,accounts,connectors:[]};
const digest=(value:unknown)=>createHash('sha256').update(canonical(value)).digest('hex');
const item=(index:number,status='prepared')=>{const platform=['wechat','x_article','wordpress'][index-1],snapshot={title:'合成稿 '+index,body:'合成正文 '+index,platform,theme:'klein',cover:'',summary:''};const formatted=formatPlatform(snapshot);return {rowId:'row-'+index,projectId:'p1',projectRevision:1,variantId:'v'+index,variantRevision:1,accountId:'a'+index,accountRevision:1,accountName:['合成公众号','合成 X','合成博客'][index-1],platform,action:'manual',status,snapshot,snapshotHash:digest(snapshot),...(platform==='wechat'?{wechatFormatGuard:{version:'wechat-html-sha256-v1',hash:digest({html:formatted.html,posts:formatted.posts||null,platform})}}:{}),issues:[],taskId:'task-'+index};};
const batch=(revision:number,rows:any[])=>({id:'batch-1',revision,projectId:'p1',createdAt:'2026-01-01T00:00:00Z',rows});
type Context={doc:Document;win:Window;root:ReturnType<typeof import('react-dom/client').createRoot>;requests:Array<{url:string;method:string;body:any;headers:any}>};
async function withDOM(handler:(url:string,method:string,body:any)=>unknown,run:(ctx:Context)=>Promise<void>){
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'}),old={window:globalThis.window,document:globalThis.document,navigator:globalThis.navigator,sessionStorage:globalThis.sessionStorage,fetch:globalThis.fetch,React:(globalThis as any).React};
 for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,sessionStorage:dom.window.sessionStorage,React}))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
 (dom.window.HTMLDialogElement.prototype as any).showModal=function(){this.setAttribute('open','');};(dom.window.HTMLDialogElement.prototype as any).close=function(){this.removeAttribute('open');};
 (globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;const requests:Context['requests']=[];
 globalThis.fetch=async(input,options={})=>{const url=String(input),method=options.method||'GET',body=typeof options.body==='string'?JSON.parse(options.body):null;requests.push({url,method,body,headers:options.headers});const value=await handler(url,method,body);return value instanceof Response?value:new Response(JSON.stringify(value),{status:200,headers:{'Content-Type':'application/json'}});};
 const {createRoot}=requireModule('react-dom/client');const root=createRoot(dom.window.document.getElementById('root')!);
 try{await run({doc:dom.window.document,win:dom.window as unknown as Window,root,requests});}finally{await act(async()=>root.unmount());dom.window.close();for(const [key,value] of Object.entries(old))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;}
}
const button=(doc:Document,label:string)=>{const b=Array.from(doc.querySelectorAll('button')).find(e=>e.textContent?.trim()===label);assert.ok(b,`missing ${label}`);return b;};
async function click(win:Window,el:Element){await act(async()=>{el.dispatchEvent(new (win as any).MouseEvent('click',{bubbles:true}));await new Promise(resolve=>setTimeout(resolve,30));});await act(async()=>{paintWechatPreview(win.document,win);await new Promise(resolve=>setTimeout(resolve,10));});}
async function select(ctx:Context,label:string,value:string){const el=ctx.doc.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);assert.ok(el,label);await act(async()=>{const setter=Object.getOwnPropertyDescriptor((ctx.win as any).HTMLSelectElement.prototype,'value')!.set!;setter.call(el,value);el.dispatchEvent(new (ctx.win as any).Event('change',{bubbles:true}));await Promise.resolve();});}
async function input(ctx:Context,label:string,value:string){const field=ctx.doc.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);assert.ok(field,label);await act(async()=>{const setter=Object.getOwnPropertyDescriptor((ctx.win as any).HTMLInputElement.prototype,'value')!.set!;setter.call(field,value);field.dispatchEvent(new (ctx.win as any).Event('input',{bubbles:true}));field.dispatchEvent(new (ctx.win as any).Event('change',{bubbles:true}));await Promise.resolve();});}
const props={store,refresh:async()=>{},notify:()=>{},navigate:()=>{},ownerId:'owner-1'};

test('prepare is local only, then one explicit confirmation starts selected rows sequentially and stops on unknown',async()=>withDOM((url,method,body)=>{
 if(method==='GET')return {batches:[]};
 if(url.endsWith('/publication-batches'))return {batch:batch(1,[item(1),item(2),item(3)])};
 if(url.endsWith('/row-1/start'))return {batch:batch(2,[{...item(1,'complete'),taskStatus:'manual'},item(2),item(3)])};
 if(url.endsWith('/row-2/start'))return {batch:batch(3,[{...item(1,'complete'),taskStatus:'manual'},{...item(2,'uncertain'),message:'结果待核验'},item(3)])};
 throw Error('unexpected request '+url);
},async ctx=>{
 await act(async()=>ctx.root.render(<BatchPublish {...props}/>));await select(ctx,'批次创作项目','p1');
 for(let i=1;i<=3;i++){await click(ctx.win,button(ctx.doc,'添加分发项目'));await select(ctx,`第 ${i} 项平台稿件`,'v'+i);await select(ctx,`第 ${i} 项目标账号`,'a'+i);}
 await click(ctx.win,button(ctx.doc,'准备批次'));
 const create=ctx.requests.find(r=>r.url.endsWith('/publication-batches')&&r.method==='POST');assert.ok(create);assert.equal(create.body.rows.length,3);assert.equal(create.headers['X-Workbench-Expected-Owner'],'owner-1');assert.equal(ctx.requests.filter(r=>r.url.includes('/start')).length,0);
 for(let i=1;i<=3;i++){const checkbox=ctx.doc.querySelector<HTMLInputElement>(`input[aria-label="选择冻结项目 ${i}"]`)!;await click(ctx.win,checkbox);}
 await click(ctx.win,button(ctx.doc,'确认启动所选 3 项'));assert.match(ctx.doc.querySelector('dialog')!.textContent!,/合成公众号/);assert.match(ctx.doc.querySelector('dialog')!.textContent!,/合成 X/);assert.equal(ctx.requests.filter(r=>r.url.includes('/start')).length,0);
 const check=ctx.doc.querySelector<HTMLInputElement>('dialog input[type=checkbox]')!;await click(ctx.win,check);await click(ctx.win,button(ctx.doc,'确认启动 3 项'));
 const starts=ctx.requests.filter(r=>r.url.includes('/start'));assert.equal(starts.length,2);assert.match(starts[0].url,/row-1\/start$/);assert.match(starts[1].url,/row-2\/start$/);assert.equal(starts[0].body.batchRevision,1);assert.equal(starts[1].body.batchRevision,2);assert.equal(starts[0].headers['X-Workbench-Expected-Owner'],'owner-1');assert.match(ctx.doc.body.textContent!,/已停止剩余项目/);assert.doesNotMatch(starts.map(x=>x.url).join(' '),/row-3\/start/);
}));

test('incomplete coverage blocks preparation and a changed account blocks starting a frozen row',async()=>withDOM((url,method)=>method==='GET'?{batches:[]}:{batch:batch(1,[item(1)])},async ctx=>{
 const coverage={projects:{loaded:1,total:1,hasMore:false,changed:false,cursor:''},variants:{loaded:1,total:2,hasMore:true,changed:false,cursor:''},accounts:{loaded:1,total:1,hasMore:false,changed:false,cursor:''},connectors:{loaded:0,total:0,hasMore:false,changed:false,cursor:''}};
 await act(async()=>ctx.root.render(<BatchPublish {...props} coverage={coverage}/>));await select(ctx,'批次创作项目','p1');await click(ctx.win,button(ctx.doc,'添加分发项目'));await select(ctx,'第 1 项平台稿件','v1');await select(ctx,'第 1 项目标账号','a1');assert.equal(button(ctx.doc,'准备批次').disabled,true);assert.match(ctx.doc.body.textContent!,/尚未完整加载/);
 await act(async()=>ctx.root.render(<BatchPublish {...props}/>));await click(ctx.win,button(ctx.doc,'准备批次'));assert.match(ctx.doc.body.textContent!,/冻结清单/);
 const changed={...store,accounts:[{...accounts[0],revision:2},...accounts.slice(1)]};await act(async()=>ctx.root.render(<BatchPublish {...props} store={changed}/>));assert.match(ctx.doc.body.textContent!,/账号已变化/);assert.equal(button(ctx.doc,'确认启动此项').disabled,true);assert.equal(ctx.requests.filter(r=>r.url.includes('/start')).length,0);
}));

test('schedule uses the account timezone and requires explicit DST fold choice',async()=>withDOM((url,method)=>method==='GET'?{batches:[]}:{batch:batch(1,[item(2)])},async ctx=>{
 await act(async()=>ctx.root.render(<BatchPublish {...props}/>));await select(ctx,'批次创作项目','p1');await click(ctx.win,button(ctx.doc,'添加分发项目'));await select(ctx,'第 1 项平台稿件','v2');await select(ctx,'第 1 项目标账号','a2');await select(ctx,'第 1 项动作','schedule');
 await input(ctx,'第 1 项发布时间','2030-03-10T02:30');assert.equal(button(ctx.doc,'准备批次').disabled,true);
 await input(ctx,'第 1 项发布时间','2030-11-03T01:30');assert.equal(button(ctx.doc,'准备批次').disabled,true);await select(ctx,'第 1 项重复时间选择','later');assert.equal(button(ctx.doc,'准备批次').disabled,false);
 await click(ctx.win,button(ctx.doc,'准备批次'));const req=ctx.requests.find(r=>r.url.endsWith('/publication-batches')&&r.method==='POST')!;assert.equal(req.body.rows[0].scheduledAt,'2030-11-03T06:30:00.000Z');assert.equal(req.body.rows[0].scheduleLocalTime,'2030-11-03T01:30');assert.equal(req.body.rows[0].scheduleDisambiguation,'later');
}));

test('a lost response stops the batch and does not automatically resend any row',async()=>withDOM((url,method)=>{
 if(method==='GET')return {batches:[]};if(url.endsWith('/publication-batches'))return {batch:batch(1,[item(1),item(2)])};if(url.includes('/start'))throw Error('连接中断');throw Error('unexpected');
},async ctx=>{
 await act(async()=>ctx.root.render(<BatchPublish {...props}/>));await select(ctx,'批次创作项目','p1');
 for(let i=1;i<=2;i++){await click(ctx.win,button(ctx.doc,'添加分发项目'));await select(ctx,`第 ${i} 项平台稿件`,'v'+i);await select(ctx,`第 ${i} 项目标账号`,'a'+i);}
 await click(ctx.win,button(ctx.doc,'准备批次'));for(let i=1;i<=2;i++)await click(ctx.win,ctx.doc.querySelector(`input[aria-label="选择冻结项目 ${i}"]`)!);await click(ctx.win,button(ctx.doc,'确认启动所选 2 项'));await click(ctx.win,ctx.doc.querySelector('dialog input[type=checkbox]')!);await click(ctx.win,button(ctx.doc,'确认启动 2 项'));
 assert.equal(ctx.requests.filter(r=>r.url.includes('/start')).length,1);assert.match(ctx.doc.body.textContent!,/结果未确认/);assert.match(ctx.doc.querySelector('[aria-label="冻结项目 1"]')!.textContent!,/结果待核验/);
}));

test('lost prepare response retains the same request across a remount without starting publication',async()=>{let calls=0;await withDOM((url,method)=>{
 if(method==='GET')return {batches:[]};if(url.endsWith('/publication-batches')){if(++calls===1)throw Error('连接中断');return {batch:batch(1,[item(1)])};}throw Error('unexpected');
},async ctx=>{
 await act(async()=>ctx.root.render(<BatchPublish {...props}/>));await select(ctx,'批次创作项目','p1');await click(ctx.win,button(ctx.doc,'添加分发项目'));await select(ctx,'第 1 项平台稿件','v1');await select(ctx,'第 1 项目标账号','a1');await click(ctx.win,button(ctx.doc,'准备批次'));
 assert.match(ctx.doc.body.textContent!,/结果尚未确认/);await act(async()=>ctx.root.render(<div/>));await act(async()=>ctx.root.render(<BatchPublish {...props}/>));assert.match(ctx.doc.body.textContent!,/结果尚未确认/);await click(ctx.win,button(ctx.doc,'使用相同请求再次准备'));
 const requests=ctx.requests.filter(r=>r.url.endsWith('/publication-batches')&&r.method==='POST');assert.equal(requests.length,2);assert.deepEqual(requests[0].body,requests[1].body);assert.equal(ctx.requests.filter(r=>r.url.includes('/start')).length,0);assert.match(ctx.doc.body.textContent!,/冻结清单/);
});});

test('owner change prevents a late response exposing the former owner batch',async()=>{let finish:(value:unknown)=>void=()=>{};await withDOM((url,method)=>{
 if(method==='GET')return {batches:[]};if(url.endsWith('/publication-batches'))return new Promise(resolve=>{finish=resolve;});throw Error('unexpected');
},async ctx=>{
 await act(async()=>ctx.root.render(<BatchPublish {...props}/>));await select(ctx,'批次创作项目','p1');await click(ctx.win,button(ctx.doc,'添加分发项目'));await select(ctx,'第 1 项平台稿件','v1');await select(ctx,'第 1 项目标账号','a1');await click(ctx.win,button(ctx.doc,'准备批次'));
 await act(async()=>ctx.root.render(<BatchPublish {...props} ownerId="owner-2"/>));await act(async()=>{finish({batch:batch(1,[item(1)])});await Promise.resolve();});assert.doesNotMatch(ctx.doc.body.textContent!,/合成正文 1/);assert.equal(ctx.doc.querySelector('[aria-label="冻结项目 1"]'),null);assert.equal((ctx.doc.querySelector('select[aria-label="批次创作项目"]') as HTMLSelectElement).value,'');
});});

test('owner explicitly reconciles a lost response without resending and can load a task absent from the store',async()=>{let viewed:WBRecord|null=null;await withDOM((url,method)=>{
 if(url.endsWith('/records/tasks/task-1'))return {item:record('tasks','task-1',{type:'publish',status:'uncertain',title:'已读取的任务'})};
 if(url.endsWith('/row-1/reconcile'))return {batch:batch(2,[{...item(1,'uncertain'),message:'仍需核验'},item(2)])};
 if(method==='GET')return {batches:[]};if(url.endsWith('/publication-batches'))return {batch:batch(1,[item(1),item(2)])};if(url.includes('/start'))throw Error('连接中断');throw Error('unexpected');
},async ctx=>{
 await act(async()=>ctx.root.render(<BatchPublish {...props} onViewTask={(task:WBRecord)=>{viewed=task;}}/>));await select(ctx,'批次创作项目','p1');for(let i=1;i<=2;i++){await click(ctx.win,button(ctx.doc,'添加分发项目'));await select(ctx,`第 ${i} 项平台稿件`,'v'+i);await select(ctx,`第 ${i} 项目标账号`,'a'+i);}await click(ctx.win,button(ctx.doc,'准备批次'));await click(ctx.win,button(ctx.doc,'确认启动此项'));await click(ctx.win,ctx.doc.querySelector('dialog input[type=checkbox]')!);await click(ctx.win,button(ctx.doc,'确认启动 1 项'));
 assert.equal(ctx.requests.filter(r=>r.url.includes('/start')).length,1);await click(ctx.win,button(ctx.doc,'核对该项状态'));assert.match(ctx.doc.querySelector('dialog')!.textContent!,/原请求仍可能在运行/);assert.equal(ctx.requests.filter(r=>r.url.includes('/reconcile')).length,0);await click(ctx.win,ctx.doc.querySelector('dialog input[type=checkbox]')!);await click(ctx.win,button(ctx.doc,'核对并解除等待'));
 assert.equal(ctx.requests.filter(r=>r.url.includes('/reconcile')).length,1);assert.equal(ctx.requests.filter(r=>r.url.includes('/start')).length,1);assert.match(ctx.doc.querySelector('[aria-label="冻结项目 1"]')!.textContent!,/结果待核验/);await click(ctx.win,button(ctx.doc,'查看分发记录'));assert.equal((viewed as WBRecord|null)?.id,'task-1');assert.equal(ctx.requests.find(r=>r.url.endsWith('/records/tasks/task-1'))?.headers['X-Workbench-Expected-Owner'],'owner-1');
});});

test('restored batches remain visible for review and cannot be started',async()=>withDOM((url,method)=>{
 if(url.includes('?'))return {batches:[batch(1,[item(1,'restored')])]};if(method==='GET')return {batch:batch(1,[item(1,'restored')])};throw Error('unexpected write');
},async ctx=>{
 await act(async()=>ctx.root.render(<BatchPublish {...props}/>));await select(ctx,'批次创作项目','p1');await click(ctx.win,ctx.doc.querySelector('.wb-batch-history button')!);assert.match(ctx.doc.body.textContent!,/备份恢复，仅供核对/);assert.match(ctx.doc.body.textContent!,/如需分发，请重新准备/);assert.equal(ctx.requests.filter(r=>r.url.includes('/start')).length,0);assert.equal(Array.from(ctx.doc.querySelectorAll('button')).some(el=>el.textContent?.trim()==='确认启动此项'),false);
}));

test('other-platform draft allows Xiaohongshu account and only the manual action',async()=>withDOM((url,method)=>method==='GET'?{batches:[]}:{batch:batch(1,[item(1)])},async ctx=>{
 const other=record('variants','v4',{projectId:'p1',platform:'manual',title:'其他平台测试稿',body:'正文'}),xiaohongshu=record('accounts','a4',{name:'小红书测试账号',platform:'xiaohongshu',enabled:true});const local={...store,variants:[...variants,other],accounts:[...accounts,xiaohongshu]};
 await act(async()=>ctx.root.render(<BatchPublish {...props} store={local}/>));await select(ctx,'批次创作项目','p1');await click(ctx.win,button(ctx.doc,'添加分发项目'));await select(ctx,'第 1 项平台稿件','v3');await select(ctx,'第 1 项动作','publish');await select(ctx,'第 1 项平台稿件','v4');const action=ctx.doc.querySelector<HTMLSelectElement>('select[aria-label="第 1 项动作"]')!;assert.equal(action.value,'manual');assert.equal(action.querySelector<HTMLOptionElement>('option[value="publish"]')!.disabled,true);await select(ctx,'第 1 项目标账号','a4');assert.equal(button(ctx.doc,'准备批次').disabled,false);
}));

for(const destination of ['发布与记录','内容日历','卸载页面','离开后立即返回'] as const){
 test(`a late start response does not start the next row after ${destination}`,async()=>{
  let resolveFirst:((value:unknown)=>void)|undefined;
  await withDOM((url,method)=>{
   if(method==='GET')return {batches:[]};
   if(url.endsWith('/publication-batches'))return {batch:batch(1,[item(1),item(2)])};
   if(url.endsWith('/row-1/start'))return new Promise(resolve=>{resolveFirst=resolve;});
   throw Error('unexpected request '+url);
  },async ctx=>{
   await act(async()=>ctx.root.render(<PublishPage {...props}/>));
   await click(ctx.win,button(ctx.doc,'批次分发'));
   await select(ctx,'批次创作项目','p1');
   for(let i=1;i<=2;i++){
    await click(ctx.win,button(ctx.doc,'添加分发项目'));
    await select(ctx,`第 ${i} 项平台稿件`,'v'+i);
    await select(ctx,`第 ${i} 项目标账号`,'a'+i);
   }
   await click(ctx.win,button(ctx.doc,'准备批次'));
   for(let i=1;i<=2;i++)await click(ctx.win,ctx.doc.querySelector(`input[aria-label="选择冻结项目 ${i}"]`)!);
   await click(ctx.win,button(ctx.doc,'确认启动所选 2 项'));
   await click(ctx.win,ctx.doc.querySelector('dialog input[type=checkbox]')!);
   await click(ctx.win,button(ctx.doc,'确认启动 2 项'));
   assert.ok(resolveFirst,'first request must still be pending');
   assert.equal(ctx.requests.filter(request=>request.url.includes('/start')).length,1);
   if(destination==='卸载页面')await act(async()=>ctx.root.render(<div>已离开发布页</div>));
   else {
    await click(ctx.win,button(ctx.doc,destination==='离开后立即返回'?'发布与记录':destination));
    if(destination==='离开后立即返回')await click(ctx.win,button(ctx.doc,'批次分发'));
   }
   await act(async()=>{resolveFirst!({batch:batch(2,[{...item(1,'complete'),taskStatus:'manual'},item(2)])});await new Promise(resolve=>setTimeout(resolve,0));});
   const starts=ctx.requests.filter(request=>request.url.includes('/start'));
   assert.equal(starts.length,1,'a late response must not cause another start');
   assert.match(starts[0].url,/row-1\/start$/);
   assert.doesNotMatch(starts.map(request=>request.url).join(' '),/row-2\/start/);
  });
 });
}

test('a previous owner response cannot release a new owner request lock or start later rows',async()=>{
 let finishOld:((value:unknown)=>void)|undefined,finishNew:((value:unknown)=>void)|undefined,created=0;
 const namedBatch=(id:string,revision:number,rows:any[])=>({...batch(revision,rows),id});
 await withDOM((url,method)=>{
  if(method==='GET')return {batches:[]};
  if(url.endsWith('/publication-batches'))return {batch:namedBatch(++created===1?'batch-a':'batch-b',1,[item(1),item(2)])};
  if(url.endsWith('/batch-a/rows/row-1/start'))return new Promise(resolve=>{finishOld=resolve;});
  if(url.endsWith('/batch-b/rows/row-1/start'))return new Promise(resolve=>{finishNew=resolve;});
  throw Error('unexpected request '+url);
 },async ctx=>{
  async function makeBatch(){
   await select(ctx,'批次创作项目','p1');
   for(let i=1;i<=2;i++){await click(ctx.win,button(ctx.doc,'添加分发项目'));await select(ctx,`第 ${i} 项平台稿件`,'v'+i);await select(ctx,`第 ${i} 项目标账号`,'a'+i);}
   await click(ctx.win,button(ctx.doc,'准备批次'));
  }
  await act(async()=>ctx.root.render(<BatchPublish {...props}/>));
  await makeBatch();
  for(let i=1;i<=2;i++)await click(ctx.win,ctx.doc.querySelector(`input[aria-label="选择冻结项目 ${i}"]`)!);
  await click(ctx.win,button(ctx.doc,'确认启动所选 2 项'));
  await click(ctx.win,ctx.doc.querySelector('dialog input[type=checkbox]')!);
  await click(ctx.win,button(ctx.doc,'确认启动 2 项'));
  assert.ok(finishOld);
  await act(async()=>ctx.root.render(<BatchPublish {...props} ownerId="owner-2"/>));
  assert.equal((ctx.doc.querySelector('select[aria-label="批次创作项目"]') as HTMLSelectElement).disabled,false,'new owner must not inherit a stale busy state');
  await makeBatch();
  const row1=ctx.doc.querySelector('[aria-label="冻结项目 1"]')!;
  await click(ctx.win,Array.from(row1.querySelectorAll('button')).find(el=>el.textContent?.trim()==='确认启动此项')!);
  await click(ctx.win,ctx.doc.querySelector('dialog input[type=checkbox]')!);
  await click(ctx.win,button(ctx.doc,'确认启动 1 项'));
  assert.ok(finishNew);
  await act(async()=>{finishOld!({batch:namedBatch('batch-a',2,[{...item(1,'complete'),taskStatus:'manual'},item(2)])});await new Promise(resolve=>setTimeout(resolve,0));});
  const row2=ctx.doc.querySelector('[aria-label="冻结项目 2"]')!;
  const secondButton=Array.from(row2.querySelectorAll('button')).find(el=>el.textContent?.trim()==='确认启动此项')!;
  assert.equal(secondButton.disabled,true,'old completion must not release the current owner lock');
  await click(ctx.win,secondButton);
  assert.equal(ctx.requests.filter(request=>request.url.includes('/start')).length,2);
  await act(async()=>{finishNew!({batch:namedBatch('batch-b',2,[{...item(1,'complete'),taskStatus:'manual'},item(2)])});await new Promise(resolve=>setTimeout(resolve,0));});
  const starts=ctx.requests.filter(request=>request.url.includes('/start'));
  assert.equal(starts.length,2);assert.doesNotMatch(starts.map(request=>request.url).join(' '),/row-2\/start/);
 });
});

test('returning to the same owner and batch does not revive an older in-flight sequence',async()=>{
 let finishOld:((value:unknown)=>void)|undefined,finishNew:((value:unknown)=>void)|undefined,starts=0;
 await withDOM((url,method)=>{
  if(method==='GET')return {batches:[]};
  if(url.endsWith('/publication-batches'))return {batch:batch(1,[item(1),item(2)])};
  if(url.endsWith('/row-1/start'))return new Promise(resolve=>{if(++starts===1)finishOld=resolve;else finishNew=resolve;});
  throw Error('unexpected request '+url);
 },async ctx=>{
  async function makeBatch(){await select(ctx,'批次创作项目','p1');for(let i=1;i<=2;i++){await click(ctx.win,button(ctx.doc,'添加分发项目'));await select(ctx,`第 ${i} 项平台稿件`,'v'+i);await select(ctx,`第 ${i} 项目标账号`,'a'+i);}await click(ctx.win,button(ctx.doc,'准备批次'));}
  await act(async()=>ctx.root.render(<BatchPublish {...props}/>));await makeBatch();
  for(let i=1;i<=2;i++)await click(ctx.win,ctx.doc.querySelector(`input[aria-label="选择冻结项目 ${i}"]`)!);
  await click(ctx.win,button(ctx.doc,'确认启动所选 2 项'));await click(ctx.win,ctx.doc.querySelector('dialog input[type=checkbox]')!);await click(ctx.win,button(ctx.doc,'确认启动 2 项'));assert.ok(finishOld);
  await act(async()=>ctx.root.render(<BatchPublish {...props} ownerId="owner-2"/>));
  await act(async()=>ctx.root.render(<BatchPublish {...props}/>));
  await makeBatch();const row1=ctx.doc.querySelector('[aria-label="冻结项目 1"]')!;
  await click(ctx.win,Array.from(row1.querySelectorAll('button')).find(el=>el.textContent?.trim()==='确认启动此项')!);await click(ctx.win,ctx.doc.querySelector('dialog input[type=checkbox]')!);await click(ctx.win,button(ctx.doc,'确认启动 1 项'));assert.ok(finishNew);
  await act(async()=>{finishOld!({batch:batch(2,[{...item(1,'complete'),taskStatus:'manual'},item(2)])});await new Promise(resolve=>setTimeout(resolve,0));});
  const row2=ctx.doc.querySelector('[aria-label="冻结项目 2"]')!,second=Array.from(row2.querySelectorAll('button')).find(el=>el.textContent?.trim()==='确认启动此项')!;
  assert.equal(second.disabled,true);await click(ctx.win,second);assert.equal(ctx.requests.filter(request=>request.url.includes('/start')).length,2);
  await act(async()=>{finishNew!({batch:batch(2,[{...item(1,'complete'),taskStatus:'manual'},item(2)])});await new Promise(resolve=>setTimeout(resolve,0));});
  assert.equal(ctx.requests.filter(request=>request.url.includes('/start')).length,2);
 });
});

for(const kind of ['missing-row','unknown-status','invalid-revision'] as const){
 test(`an invalid ${kind} start response stops later rows`,async()=>withDOM((url,method)=>{
  if(method==='GET')return {batches:[]};
  if(url.endsWith('/publication-batches'))return {batch:batch(1,[item(1),item(2)])};
  if(url.endsWith('/row-1/start')){
   if(kind==='missing-row')return {batch:batch(2,[item(2)])};
   if(kind==='unknown-status')return {batch:batch(2,[item(1,'unexpected-state'),item(2)])};
   return {batch:batch(1,[item(1,'complete'),item(2)])};
  }
  if(url.endsWith('/row-2/start'))return {batch:batch(3,[item(1,'complete'),item(2,'complete')])};
  throw Error('unexpected request '+url);
 },async ctx=>{
  await act(async()=>ctx.root.render(<BatchPublish {...props}/>));
  await select(ctx,'批次创作项目','p1');
  for(let i=1;i<=2;i++){await click(ctx.win,button(ctx.doc,'添加分发项目'));await select(ctx,`第 ${i} 项平台稿件`,'v'+i);await select(ctx,`第 ${i} 项目标账号`,'a'+i);}
  await click(ctx.win,button(ctx.doc,'准备批次'));
  for(let i=1;i<=2;i++)await click(ctx.win,ctx.doc.querySelector(`input[aria-label="选择冻结项目 ${i}"]`)!);
  await click(ctx.win,button(ctx.doc,'确认启动所选 2 项'));
  await click(ctx.win,ctx.doc.querySelector('dialog input[type=checkbox]')!);
  await click(ctx.win,button(ctx.doc,'确认启动 2 项'));
  const starts=ctx.requests.filter(request=>request.url.includes('/start'));
  assert.equal(starts.length,1,'an untrustworthy response must stop the sequence');
  assert.match(starts[0].url,/row-1\/start$/);
  assert.ok(Array.from(ctx.doc.querySelectorAll('[role="alert"]')).some(element=>/结果未确认，已停止剩余项目/.test(element.textContent||'')),'the UI must explicitly report the unknown result');
  assert.match(ctx.doc.querySelector('[aria-label="冻结项目 1"]')!.textContent!,/结果待核验/);
 }));
}

test('wechat confirmation renders verified frozen format and original images without sending a start',async()=>withDOM((url,method)=>{
 if(method==='GET')return {batches:[]};
 const original=item(1),snapshot={...original.snapshot,body:'## 标题\n\n![合成图片](https://example.test/fixture.png)',theme:'warm-orange-v1',typography:{fontPreset:'serif',size:18,lineHeight:1.75,paragraphGap:24,letterSpacing:0.8}};
 const formatted=formatPlatform(snapshot);return {batch:batch(1,[{...original,snapshot,snapshotHash:digest(snapshot),wechatFormatGuard:{version:'wechat-html-sha256-v1',hash:digest({html:formatted.html,posts:formatted.posts||null,platform:'wechat'})}}])};
},async ctx=>{
 await act(async()=>ctx.root.render(<BatchPublish {...props}/>));await select(ctx,'批次创作项目','p1');await click(ctx.win,button(ctx.doc,'添加分发项目'));await select(ctx,'第 1 项平台稿件','v1');await select(ctx,'第 1 项目标账号','a1');await click(ctx.win,button(ctx.doc,'准备批次'));
 await click(ctx.win,button(ctx.doc,'确认启动此项'));const dialog=ctx.doc.querySelector('dialog')!;
 assert.match(dialog.textContent!,/冻结快照与公众号 HTML 摘要一致/);assert.match(dialog.textContent!,/暖橙阅读/);assert.match(dialog.textContent!,/宋体.*18px.*1\.75.*24px.*0\.8px/);
 const frame=dialog.querySelector<HTMLIFrameElement>('iframe[title="公众号冻结 HTML 预览"]')!;assert.ok(frame);assert.equal(frame.getAttribute('sandbox'),'allow-same-origin');assert.match(frame.srcdoc,/https:\/\/example\.test\/fixture\.png/);assert.match(frame.srcdoc,/default-src 'none'/);assert.match(frame.srcdoc,/img-src http: https: data: blob:/);assert.doesNotMatch(frame.getAttribute('sandbox')!,/allow-scripts/);
 const iframeDoc=frame.contentDocument!;const failed=iframeDoc.createElement('img');iframeDoc.body.appendChild(failed);await act(async()=>{frame.dispatchEvent(new (ctx.win as any).Event('load'));failed.dispatchEvent(new (ctx.win as any).Event('error'));});assert.match(dialog.textContent!,/部分图片未能显示/);
 assert.equal(ctx.requests.filter(request=>request.url.includes('/start')).length,0);
}));

for(const kind of ['wrong-guard','malformed-guard','wrong-snapshot','missing-field'] as const){
 test(`wechat ${kind} cannot be confirmed or started as reviewed`,async()=>withDOM((url,method)=>{
  if(method==='GET')return {batches:[]};const original=item(1),row:any={...original};
  if(kind==='wrong-guard')row.wechatFormatGuard={...row.wechatFormatGuard,hash:'0'.repeat(64)};
  if(kind==='malformed-guard')row.wechatFormatGuard=null;
  if(kind==='wrong-snapshot')row.snapshot={...row.snapshot,body:'冻结后被修改'};
  if(kind==='missing-field'){const snapshot:any={...row.snapshot};delete snapshot.theme;row.snapshot=snapshot;}
  return {batch:batch(1,[row])};
 },async ctx=>{
  await act(async()=>ctx.root.render(<BatchPublish {...props}/>));await select(ctx,'批次创作项目','p1');await click(ctx.win,button(ctx.doc,'添加分发项目'));await select(ctx,'第 1 项平台稿件','v1');await select(ctx,'第 1 项目标账号','a1');await click(ctx.win,button(ctx.doc,'准备批次'));await click(ctx.win,button(ctx.doc,'确认启动此项'));
  const dialog=ctx.doc.querySelector('dialog')!;assert.match(dialog.textContent!,/无法核验公众号冻结格式/);assert.equal(dialog.querySelector('iframe'),null);assert.equal(dialog.querySelector<HTMLInputElement>('input[type=checkbox]')!.disabled,true);assert.equal(button(ctx.doc,'确认启动 1 项').disabled,true);assert.equal(ctx.requests.filter(request=>request.url.includes('/start')).length,0);
 }));
}


test('legacy wechat batch is explicitly unverified and requires a separate acknowledgment',async()=>withDOM((url,method)=>{
 if(method==='GET')return {batches:[]};const row:any={...item(1)};delete row.wechatFormatGuard;
 if(url.endsWith('/start'))return {batch:batch(2,[{...row,status:'complete',taskStatus:'manual'}])};return {batch:batch(1,[row])};
},async ctx=>{
 await act(async()=>ctx.root.render(<BatchPublish {...props}/>));await select(ctx,'批次创作项目','p1');await click(ctx.win,button(ctx.doc,'添加分发项目'));await select(ctx,'第 1 项平台稿件','v1');await select(ctx,'第 1 项目标账号','a1');await click(ctx.win,button(ctx.doc,'准备批次'));await click(ctx.win,button(ctx.doc,'确认启动此项'));
 const dialog=ctx.doc.querySelector('dialog')!;assert.match(dialog.textContent!,/历史批次没有公众号 HTML 摘要，无法验证/);assert.doesNotMatch(dialog.textContent!,/摘要一致/);assert.ok(dialog.querySelector('iframe'));const checks=Array.from(dialog.querySelectorAll<HTMLInputElement>('input[type=checkbox]'));assert.equal(checks.length,2);assert.equal(checks[1].disabled,true);assert.equal(button(ctx.doc,'确认启动 1 项').disabled,true);assert.equal(ctx.requests.filter(request=>request.url.includes('/start')).length,0);
 await click(ctx.win,checks[0]);assert.equal(checks[1].disabled,false);await click(ctx.win,checks[1]);assert.equal(button(ctx.doc,'确认启动 1 项').disabled,false);await click(ctx.win,button(ctx.doc,'确认启动 1 项'));assert.equal(ctx.requests.filter(request=>request.url.includes('/start')).length,1);
}));


test('legacy unknown theme shows the current fallback and preserves explicit acknowledgment',async()=>withDOM((url,method)=>{
 if(method==='GET')return {batches:[]};const row:any={...item(1)},snapshot={...row.snapshot,theme:'removed-legacy-theme'};delete row.wechatFormatGuard;row.snapshot=snapshot;row.snapshotHash=digest(snapshot);return {batch:batch(1,[row])};
},async ctx=>{
 await act(async()=>ctx.root.render(<BatchPublish {...props}/>));await select(ctx,'批次创作项目','p1');await click(ctx.win,button(ctx.doc,'添加分发项目'));await select(ctx,'第 1 项平台稿件','v1');await select(ctx,'第 1 项目标账号','a1');await click(ctx.win,button(ctx.doc,'准备批次'));await click(ctx.win,button(ctx.doc,'确认启动此项'));const dialog=ctx.doc.querySelector('dialog')!;assert.match(dialog.textContent!,/历史未知模板（当前回退至清晰编辑风格）/);assert.match(dialog.textContent!,/无法验证当前排版/);assert.equal(button(ctx.doc,'确认启动 1 项').disabled,true);assert.equal(ctx.requests.filter(request=>request.url.includes('/start')).length,0);
}));

test('an empty manual wechat draft displays its format warning without changing the frozen identity',async()=>withDOM((url,method)=>{
 if(method==='GET')return {batches:[]};const row=item(1),snapshot={...row.snapshot,body:''},formatted=formatPlatform(snapshot);return {batch:batch(1,[{...row,snapshot,snapshotHash:digest(snapshot),wechatFormatGuard:{version:'wechat-html-sha256-v1',hash:digest({html:formatted.html,posts:formatted.posts||null,platform:'wechat'})}}])};
},async ctx=>{
 await act(async()=>ctx.root.render(<BatchPublish {...props}/>));await select(ctx,'批次创作项目','p1');await click(ctx.win,button(ctx.doc,'添加分发项目'));await select(ctx,'第 1 项平台稿件','v1');await select(ctx,'第 1 项目标账号','a1');await click(ctx.win,button(ctx.doc,'准备批次'));await click(ctx.win,button(ctx.doc,'确认启动此项'));const dialog=ctx.doc.querySelector('dialog')!;assert.match(dialog.textContent!,/摘要一致/);assert.match(dialog.textContent!,/正文为空/);assert.equal(dialog.querySelector<HTMLInputElement>('input[type=checkbox]')!.disabled,false);assert.equal(ctx.requests.filter(request=>request.url.includes('/start')).length,0);
}));

for(const {name,body,action,allowed} of [
 {name:'lossy legacy theme attributes',body:'![a>b](https://example.test/fixture.png)',action:'draft',allowed:false},
 {name:'missing image on remote draft',body:'![missing]()',action:'draft',allowed:false},
 {name:'missing image on manual task',body:'![missing]()',action:'manual',allowed:true},
] as const){
 test(`wechat ${name} uses the shared content and image check`,async()=>withDOM((url,method)=>{
  if(method==='GET')return {batches:[]};const row=item(1),snapshot={...row.snapshot,body,theme:'klein'},formatted=formatPlatform(snapshot);return {batch:batch(1,[{...row,action,snapshot,snapshotHash:digest(snapshot),wechatFormatGuard:{version:'wechat-html-sha256-v1',hash:digest({html:formatted.html,posts:formatted.posts||null,platform:'wechat'})}}])};
 },async ctx=>{
  await act(async()=>ctx.root.render(<BatchPublish {...props}/>));await select(ctx,'批次创作项目','p1');await click(ctx.win,button(ctx.doc,'添加分发项目'));await select(ctx,'第 1 项平台稿件','v1');await select(ctx,'第 1 项目标账号','a1');await click(ctx.win,button(ctx.doc,'准备批次'));await click(ctx.win,button(ctx.doc,'确认启动此项'));
  const dialog=ctx.doc.querySelector('dialog')!,check=dialog.querySelector<HTMLInputElement>('input[type=checkbox]')!;assert.equal(check.disabled,!allowed);assert.match(dialog.textContent!,allowed?/人工待办不会提交平台/:/无法完整保留|图片缺少有效地址/);if(!allowed)assert.equal(button(ctx.doc,'确认启动 1 项').disabled,true);assert.equal(ctx.requests.filter(request=>request.url.includes('/start')).length,0);
 }));
}

for(const cover of ['asset:asset-12345678-1234-1234-1234-123456789abc','https://example.test/cover.png','wechat-media-id']){
 test(`wechat frozen cover and summary are presented accurately for ${cover.startsWith('asset:')?'local asset':cover.startsWith('https:')?'remote URL':'native ID'}`,async()=>withDOM((url,method)=>{
  if(method==='GET')return {batches:[]};const row=item(1),snapshot={...row.snapshot,cover,summary:'冻结的真实摘要'},formatted=formatPlatform(snapshot);return {batch:batch(1,[{...row,snapshot,snapshotHash:digest(snapshot),wechatFormatGuard:{version:'wechat-html-sha256-v1',hash:digest({html:formatted.html,posts:formatted.posts||null,platform:'wechat'})}}])};
 },async ctx=>{
  await act(async()=>ctx.root.render(<BatchPublish {...props}/>));await select(ctx,'批次创作项目','p1');await click(ctx.win,button(ctx.doc,'添加分发项目'));await select(ctx,'第 1 项平台稿件','v1');await select(ctx,'第 1 项目标账号','a1');await click(ctx.win,button(ctx.doc,'准备批次'));await click(ctx.win,button(ctx.doc,'确认启动此项'));
  const dialog=ctx.doc.querySelector('dialog')!;assert.match(dialog.textContent!,/封面（未冻结）/);assert.ok(dialog.textContent!.includes(cover));assert.match(dialog.textContent!,/冻结的真实摘要/);
  const image=dialog.querySelector<HTMLImageElement>('img[alt="冻结公众号封面"]');if(cover==='wechat-media-id'){assert.equal(image,null);assert.match(dialog.textContent!,/无法在此预览/);}else{assert.ok(image);assert.equal(image.getAttribute('src'),cover.startsWith('asset:')?'/api/workbench/assets/'+cover.slice(6):cover);await act(async()=>image.dispatchEvent(new (ctx.win as any).Event('error')));assert.match(dialog.textContent!,/封面无法显示/);}
  assert.equal(ctx.requests.filter(request=>request.url.includes('/start')).length,0);
 }));
}

for(const changed of [false,true])test(`automatic wechat batch ${changed?'blocks changed':'confirms matching'} frozen private bytes`,async()=>{
 const privateId='asset-12345678-1234-1234-1234-123456789abc',bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6O6AAAAAASUVORK5CYII=','base64');
 await withDOM((url,method)=>{
  if(url==='/api/workbench/assets/'+privateId)return new Response(changed?new Uint8Array([1,2,3]):bytes,{headers:{'Content-Type':'image/png'}});
  if(method==='GET')return {batches:[]};const original=item(1),snapshot={...original.snapshot,body:`![图](/api/workbench/assets/${privateId})`,cover:'asset:'+privateId},formatted=formatPlatform(snapshot);
  return {batch:batch(1,[{...original,action:'draft',snapshot,snapshotHash:digest(snapshot),wechatFormatGuard:{version:'wechat-html-sha256-v1',hash:digest({html:formatted.html,posts:formatted.posts||null,platform:'wechat'})},wechatMediaGuard:{version:'wechat-media-sha256-v1',assets:[{reference:'/api/workbench/assets/'+privateId,kind:'content',id:privateId,mime:'image/png',sha256:createHash('sha256').update(bytes).digest('hex')},{reference:'asset:'+privateId,kind:'thumb',id:privateId,mime:'image/png',sha256:createHash('sha256').update(bytes).digest('hex')}]}}])};
 },async ctx=>{
  await act(async()=>ctx.root.render(<BatchPublish {...props}/>));await select(ctx,'批次创作项目','p1');await click(ctx.win,button(ctx.doc,'添加分发项目'));await select(ctx,'第 1 项平台稿件','v1');await select(ctx,'第 1 项目标账号','a1');await click(ctx.win,button(ctx.doc,'准备批次'));await act(async()=>button(ctx.doc,'确认启动此项').dispatchEvent(new (ctx.win as any).MouseEvent('click',{bubbles:true})));await act(async()=>{await new Promise(resolve=>setTimeout(resolve,100));});
  const dialog=ctx.doc.querySelector('dialog')!,check=dialog.querySelector<HTMLInputElement>('input[type=checkbox]')!;assert.equal(check.disabled,true);assert.equal(button(ctx.doc,'确认启动 1 项').disabled,true);await act(async()=>{paintWechatPreview(ctx.doc,ctx.win);await new Promise(resolve=>setTimeout(resolve,10));});assert.equal(check.disabled,changed);assert.equal(button(ctx.doc,'确认启动 1 项').disabled,true);
  const request=ctx.requests.find(r=>r.url==='/api/workbench/assets/'+privateId);assert.ok(request);assert.equal(request.headers['X-Workbench-Expected-Owner'],'owner-1');
  if(changed){assert.match(dialog.textContent!,/素材无法读取、已变化/);assert.equal(dialog.querySelector('iframe'),null);}else{assert.match(dialog.textContent!,/已核验 2 个私有素材引用/);assert.match(dialog.querySelector<HTMLIFrameElement>('iframe')!.srcdoc,/src="blob:/);await click(ctx.win,check);assert.equal(button(ctx.doc,'确认启动 1 项').disabled,false);}
  assert.equal(ctx.requests.filter(r=>r.url.includes('/start')).length,0);
 });
});
