import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {WechatPresets} from '../src/components/workbench/WechatPresets';
import type {WBRecord} from '../src/components/workbench/api';
import type {WechatTypography} from '../src/lib/wechat-typography';

test('applying and updating a preset keeps the current draft body independent',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'});
  const previous={window:globalThis.window,document:globalThis.document,navigator:globalThis.navigator,fetch:globalThis.fetch};
  Object.defineProperty(globalThis,'window',{value:dom.window,configurable:true,writable:true});Object.defineProperty(globalThis,'document',{value:dom.window.document,configurable:true,writable:true});Object.defineProperty(globalThis,'navigator',{value:dom.window.navigator,configurable:true,writable:true});
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
  const originalBody='## 用户正文\n\n不能被样式覆盖。';
  const item:WBRecord={id:'preset-1',kind:'formatPresets',data:{name:'蓝色',platform:'wechat',theme:'klein',typography:{size:18}},revision:3,createdAt:'2026-01-01',updatedAt:'2026-01-01'};
  const requests:Array<{url:string;method:string;body:any}>=[];
  globalThis.fetch=async(input,options)=>{requests.push({url:String(input),method:String(options?.method),body:JSON.parse(String(options?.body))});return new Response(JSON.stringify({item:{...item,revision:4}}),{status:200,headers:{'content-type':'application/json'}});};
  function Harness(){const [theme,setTheme]=useState('editorial'),[typography,setTypography]=useState<WechatTypography|undefined>();const [body]=useState(originalBody);return <><div id="state">{JSON.stringify({theme,typography,body})}</div><WechatPresets ownerId="fixture-owner" items={[item]} theme={theme} typography={typography} onApply={preset=>{setTheme(preset.theme);setTypography(preset.typography||undefined);}} refresh={async()=>{}} notify={()=>{}}/></>;}
  const root=createRoot(dom.window.document.getElementById('root')!);
  try{
    await act(async()=>root.render(<Harness/>));
    const select=dom.window.document.querySelector('select')!;await act(async()=>{select.value='preset-1';select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
    const button=(label:string)=>[...dom.window.document.querySelectorAll('button')].find(node=>node.textContent===label)!;
    await act(async()=>button('应用到当前稿').click());
    assert.deepEqual(JSON.parse(dom.window.document.getElementById('state')!.textContent!),{theme:'klein',typography:{size:18},body:originalBody});
    await act(async()=>button('用当前排版更新选中预设').click());
    assert.equal(requests.length,1);assert.equal(requests[0].method,'PATCH');assert.match(requests[0].url,/records\/formatPresets\/preset-1$/);assert.equal(requests[0].body.revision,3);assert.deepEqual(requests[0].body.data,{name:'蓝色',platform:'wechat',theme:'klein',typography:{size:18}});assert.equal('body' in requests[0].body.data,false);
  }finally{await act(async()=>root.unmount());dom.window.close();for(const [key,value] of Object.entries(previous))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;}
});

test('a successful write followed by failed refresh is disclosed and only refresh can be retried',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'}),previous={window:globalThis.window,document:globalThis.document,navigator:globalThis.navigator,fetch:globalThis.fetch};
  for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator}))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
  const item:WBRecord={id:'preset-1',kind:'formatPresets',data:{name:'蓝色',platform:'wechat',theme:'klein',typography:null},revision:3,createdAt:'2026-01-01',updatedAt:'2026-01-01'};
  let writes=0,refreshes=0;const notices:string[]=[];
  globalThis.fetch=async()=>{writes++;return new Response(JSON.stringify({item:{...item,revision:4}}),{status:200});};
  const root=createRoot(dom.window.document.getElementById('root')!);
  try{
    await act(async()=>root.render(<WechatPresets ownerId="fixture-owner" items={[item]} theme="klein" typography={undefined} onApply={()=>{}} refresh={async()=>{refreshes++;if(refreshes===1)throw new Error('offline');}} notify={message=>notices.push(message)}/>));
    const select=dom.window.document.querySelector('select')!;await act(async()=>{select.value=item.id;select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
    const button=(label:string)=>[...dom.window.document.querySelectorAll('button')].find(node=>node.textContent===label)!;
    await act(async()=>button('用当前排版更新选中预设').click());
    assert.equal(writes,1);assert.equal(refreshes,1);assert.match(dom.window.document.body.textContent!,/操作已保存，但预设列表刷新失败/);assert.ok(button('用当前排版更新选中预设').disabled);assert.ok(button('保存为新预设').disabled);assert.ok(notices.at(-1)?.includes('勿重复保存'));
    await act(async()=>button('重试刷新').click());assert.equal(writes,1);assert.equal(refreshes,2);assert.equal(button('用当前排版更新选中预设').disabled,false);assert.equal(button('保存为新预设').disabled,false);
  }finally{await act(async()=>root.unmount());dom.window.close();for(const [key,value] of Object.entries(previous))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;}
});

test('a lost create response survives remount and retries the exact idempotent request',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'}),previous={window:globalThis.window,document:globalThis.document,navigator:globalThis.navigator,fetch:globalThis.fetch};
  for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator}))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
  const existing:WBRecord={id:'preset-1',kind:'formatPresets',data:{name:'蓝色',platform:'wechat',theme:'klein',typography:null},revision:3,createdAt:'2026-01-01',updatedAt:'2026-01-01'},requests:Array<{key:string;body:string}>=[];
  const committed=new Map<string,WBRecord>();
  globalThis.fetch=async(_input,options)=>{const key=(options?.headers as Record<string,string>)['Idempotency-Key'],body=String(options?.body);requests.push({key,body});if(!committed.has(key))committed.set(key,{...existing,id:'created-1',revision:1});if(requests.length===1)throw new Error('response lost after commit');return new Response(JSON.stringify({item:committed.get(key)}),{status:200});};
  const mount=dom.window.document.getElementById('root')!;let root=createRoot(mount);
  const render=(ownerId='fixture-owner')=>root.render(<WechatPresets ownerId={ownerId} items={[existing]} theme="klein" typography={undefined} onApply={()=>{}} refresh={async()=>{}} notify={()=>{}}/>);
  const button=(label:string)=>[...dom.window.document.querySelectorAll('button')].find(node=>node.textContent===label)!;
  try{
    await act(async()=>render());const select=dom.window.document.querySelector('select')!;await act(async()=>{select.value=existing.id;select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
    await act(async()=>button('保存为新预设').click());assert.equal(committed.size,1);assert.equal(requests.length,1);assert.match(dom.window.document.body.textContent!,/创建结果尚未确认/);assert.equal(button('保存为新预设').disabled,true);
    await act(async()=>root.unmount());root=createRoot(mount);await act(async()=>render());assert.equal(button('保存为新预设').disabled,true);assert.ok(button('重试原创建请求'));
    await act(async()=>render('different-owner'));assert.equal(button('重试原创建请求'),undefined);assert.equal(dom.window.document.body.textContent!.includes('创建结果尚未确认'),false);assert.equal(dom.window.sessionStorage.length,1);await act(async()=>render());assert.equal(button('重试原创建请求').disabled,false);
    assert.equal(button('刷新列表核对'),undefined);assert.equal(button('已核对，放弃重试'),undefined);assert.equal(button('保存为新预设').disabled,true);
    await act(async()=>button('重试原创建请求').click());assert.equal(requests.length,2);assert.equal(committed.size,1);assert.deepEqual(requests[1],requests[0]);assert.equal(dom.window.sessionStorage.length,0);assert.equal(dom.window.document.body.textContent!.includes('创建结果尚未确认'),false);
  }finally{await act(async()=>root.unmount());dom.window.close();for(const [key,value] of Object.entries(previous))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;}
});

test('a late response cannot clear a newer pending create after remount',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'}),previous={window:globalThis.window,document:globalThis.document,navigator:globalThis.navigator,fetch:globalThis.fetch};
  for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator}))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
  const item:WBRecord={id:'preset-1',kind:'formatPresets',data:{name:'蓝色',platform:'wechat',theme:'klein',typography:null},revision:3,createdAt:'2026-01-01',updatedAt:'2026-01-01'};
  const requests:Array<{key:string;owner:string}>=[];let finishFirst:(r:Response)=>void=()=>{},finishThird:(r:Response)=>void=()=>{};
  globalThis.fetch=async(_input,options)=>{const headers=options?.headers as Record<string,string>;requests.push({key:headers['Idempotency-Key'],owner:headers['X-Workbench-Expected-Owner']});const n=requests.length;if(n===1)return new Promise<Response>(resolve=>{finishFirst=resolve;});if(n===3)return new Promise<Response>(resolve=>{finishThird=resolve;});return new Response(JSON.stringify({item:{...item,id:'created-a'}}),{status:200});};
  const mount=dom.window.document.getElementById('root')!;let root=createRoot(mount);const render=()=>root.render(<WechatPresets ownerId="fixture-owner" items={[item]} theme="klein" typography={undefined} onApply={()=>{}} refresh={async()=>{}} notify={()=>{}}/>);
  const button=(label:string)=>[...dom.window.document.querySelectorAll('button')].find(node=>node.textContent===label)!;
  const choose=async()=>{const select=dom.window.document.querySelector('select')!;await act(async()=>{select.value=item.id;select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});};
  try{
    await act(async()=>render());await choose();await act(async()=>button('保存为新预设').click());assert.equal(requests.length,1);
    await act(async()=>root.unmount());root=createRoot(mount);await act(async()=>render());await act(async()=>button('重试原创建请求').click());assert.equal(requests.length,2);assert.deepEqual(requests[1],requests[0]);
    await choose();await act(async()=>button('保存为新预设').click());assert.equal(requests.length,3);assert.notEqual(requests[2].key,requests[0].key);assert.equal(requests[2].owner,'fixture-owner');
    await act(async()=>finishFirst(new Response(JSON.stringify({item:{...item,id:'created-a'}}),{status:200})));const stored=JSON.parse(dom.window.sessionStorage.getItem(dom.window.sessionStorage.key(0)!)!);assert.equal(stored.key,requests[2].key);
    await act(async()=>finishThird(new Response(JSON.stringify({item:{...item,id:'created-b'}}),{status:200})));assert.equal(dom.window.sessionStorage.length,0);
  }finally{await act(async()=>root.unmount());dom.window.close();for(const [key,value] of Object.entries(previous))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;}
});

test('unavailable session storage blocks preset writes rather than losing the retry fence',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'}),previous={window:globalThis.window,document:globalThis.document,navigator:globalThis.navigator,fetch:globalThis.fetch};
  for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator}))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;dom.window.Storage.prototype.getItem=()=>{throw new Error('storage unavailable');};
  let requests=0;globalThis.fetch=async()=>{requests++;return new Response('{}');};const item:WBRecord={id:'preset-1',kind:'formatPresets',data:{name:'蓝色',platform:'wechat',theme:'klein',typography:null},revision:1,createdAt:'2026-01-01',updatedAt:'2026-01-01'};const root=createRoot(dom.window.document.getElementById('root')!);
  try{await act(async()=>root.render(<WechatPresets ownerId="fixture-owner" items={[item]} theme="klein" typography={undefined} onApply={()=>{}} refresh={async()=>{}} notify={()=>{}}/>));assert.match(dom.window.document.body.textContent!,/待核对记录无法安全读取，已暂停写入/);const buttons=[...dom.window.document.querySelectorAll('button')];assert.equal(buttons.find(button=>button.textContent==='保存为新预设')!.disabled,true);assert.equal(buttons.find(button=>button.textContent==='删除预设')!.disabled,true);assert.equal(requests,0);}
  finally{await act(async()=>root.unmount());dom.window.close();for(const [key,value] of Object.entries(previous))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;}
});

test('owner mismatch remains locked across remount until the original account is verified',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'}),previous={window:globalThis.window,document:globalThis.document,navigator:globalThis.navigator,fetch:globalThis.fetch};
  for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator}))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
  const item:WBRecord={id:'preset-1',kind:'formatPresets',data:{name:'蓝色',platform:'wechat',theme:'klein',typography:null},revision:1,createdAt:'2026-01-01',updatedAt:'2026-01-01'};
  const requests:Array<{key:string;owner:string}>=[];let checks=0;
  globalThis.fetch=async(input,options)=>{if(String(input).endsWith('auth/status')){checks++;return new Response(JSON.stringify({authenticated:true,user:{id:checks===1?'different-owner':'fixture-owner'}}),{status:200});}const headers=options?.headers as Record<string,string>;requests.push({key:headers['Idempotency-Key'],owner:headers['X-Workbench-Expected-Owner']});return requests.length<=2?new Response(JSON.stringify({error:'身份已变化',code:'expected_owner_mismatch'}),{status:409}):new Response(JSON.stringify({item:{...item,id:'created'}}),{status:200});};
  const mount=dom.window.document.getElementById('root')!;let root=createRoot(mount);const render=()=>root.render(<WechatPresets ownerId="fixture-owner" items={[item]} theme="klein" typography={undefined} onApply={()=>{}} refresh={async()=>{}} notify={()=>{}}/>);const button=(label:string)=>[...dom.window.document.querySelectorAll('button')].find(node=>node.textContent===label)!;
  try{
    await act(async()=>render());const select=dom.window.document.querySelector('select')!;await act(async()=>{select.value=item.id;select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});await act(async()=>button('保存为新预设').click());
    assert.match(dom.window.document.body.textContent!,/当前登录身份已变化/);assert.equal(button('重试原创建请求'),undefined);assert.equal(requests.length,1);assert.equal(dom.window.sessionStorage.length,1);
    await act(async()=>root.unmount());root=createRoot(mount);await act(async()=>render());assert.equal(button('重试原创建请求'),undefined);assert.ok(button('重新核验身份'));
    await act(async()=>button('重新核验身份').click());assert.match(dom.window.document.body.textContent!,/当前登录账号仍与原请求不同/);assert.equal(button('重试原创建请求'),undefined);assert.equal(dom.window.sessionStorage.length,1);
    await act(async()=>button('重新核验身份').click());assert.ok(button('重试原创建请求'));await act(async()=>button('重试原创建请求').click());assert.deepEqual(requests[1],requests[0]);assert.equal(dom.window.sessionStorage.length,1);assert.equal(button('重试原创建请求'),undefined);assert.equal(button('已核对，放弃重试'),undefined);
    await act(async()=>button('重新核验身份').click());await act(async()=>button('重试原创建请求').click());assert.deepEqual(requests[2],requests[0]);assert.equal(dom.window.sessionStorage.length,0);
  }finally{await act(async()=>root.unmount());dom.window.close();for(const [key,value] of Object.entries(previous))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;}
});

test('a failure to persist the identity lock is disclosed and the pending request is retained',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'}),previous={window:globalThis.window,document:globalThis.document,navigator:globalThis.navigator,fetch:globalThis.fetch};
  for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator}))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;const originalSet=dom.window.Storage.prototype.setItem;dom.window.Storage.prototype.setItem=function(key,value){if(value.includes('"identityMismatch":true'))throw new Error('storage denied');return originalSet.call(this,key,value);};
  globalThis.fetch=async()=>new Response(JSON.stringify({error:'身份已变化',code:'expected_owner_mismatch'}),{status:409});
  const item:WBRecord={id:'preset-1',kind:'formatPresets',data:{name:'蓝色',platform:'wechat',theme:'klein',typography:null},revision:1,createdAt:'2026-01-01',updatedAt:'2026-01-01'};const root=createRoot(dom.window.document.getElementById('root')!);
  try{await act(async()=>root.render(<WechatPresets ownerId="fixture-owner" items={[item]} theme="klein" typography={undefined} onApply={()=>{}} refresh={async()=>{}} notify={()=>{}}/>));const select=dom.window.document.querySelector('select')!;await act(async()=>{select.value=item.id;select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});await act(async()=>[...dom.window.document.querySelectorAll('button')].find(button=>button.textContent==='保存为新预设')!.click());assert.match(dom.window.document.body.textContent!,/冲突锁无法保存到浏览器/);assert.equal(dom.window.sessionStorage.length,1);assert.equal([...dom.window.document.querySelectorAll('button')].some(button=>button.textContent==='重试原创建请求'),false);}
  finally{await act(async()=>root.unmount());dom.window.close();for(const [key,value] of Object.entries(previous))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;}
});

test('manual reconciliation requires owner-bound fresh results, explicit consent, and an exact pending record',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'}),previous={window:globalThis.window,document:globalThis.document,navigator:globalThis.navigator,fetch:globalThis.fetch};
  for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator}))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
  const item:WBRecord={id:'preset-1',kind:'formatPresets',data:{name:'蓝色',platform:'wechat',theme:'klein',typography:null},revision:1,createdAt:'2026-01-01',updatedAt:'2026-01-01'};let reviews=0,writes=0;
  globalThis.fetch=async(input,options)=>{if(String(input).endsWith('preset-create-review')){assert.equal((options?.headers as Record<string,string>)['X-Workbench-Expected-Owner'],'fixture-owner');reviews++;return new Response(JSON.stringify({receipt:'absent',receiptId:null,matchCount:reviews===1?0:1,matches:reviews===1?[]:[{id:'existing',revision:1,theme:'klein'}]}),{status:200});}writes++;return new Response(JSON.stringify({error:'内容不受支持',code:'invalid_format_preset'}),{status:400});};
  const root=createRoot(dom.window.document.getElementById('root')!),button=(label:string)=>[...dom.window.document.querySelectorAll('button')].find(node=>node.textContent===label)!;
  try{
    await act(async()=>root.render(<WechatPresets ownerId="fixture-owner" items={[item]} theme="klein" typography={undefined} onApply={()=>{}} refresh={async()=>{}} notify={()=>{}}/>));const select=dom.window.document.querySelector('select')!;await act(async()=>{select.value=item.id;select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});await act(async()=>button('保存为新预设').click());assert.equal(writes,1);
    await act(async()=>button('人工对账').click());assert.match(dom.window.document.body.textContent!,/没有回执也不能排除原请求仍在执行或稍后提交/);assert.equal(button('确认解除此请求的本地锁').disabled,true);
    const check=()=>dom.window.document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;await act(async()=>check().click());await act(async()=>button('确认解除此请求的本地锁').click());assert.match(dom.window.document.body.textContent!,/对账结果已变化/);assert.equal(dom.window.sessionStorage.length,1);assert.equal(check().checked,false);
    await act(async()=>check().click());const storageKey=dom.window.sessionStorage.key(0)!,original=dom.window.sessionStorage.getItem(storageKey)!,changed={...JSON.parse(original),key:'22222222-2222-2222-2222-222222222222'};dom.window.sessionStorage.setItem(storageKey,JSON.stringify(changed));await act(async()=>button('确认解除此请求的本地锁').click());assert.match(dom.window.document.body.textContent!,/待核对记录已变化/);assert.equal(JSON.parse(dom.window.sessionStorage.getItem(storageKey)!).key,changed.key);
    dom.window.sessionStorage.setItem(storageKey,original);await act(async()=>button('确认解除此请求的本地锁').click());assert.equal(dom.window.sessionStorage.length,0);assert.equal(writes,1);assert.equal(reviews,4);
  }finally{await act(async()=>root.unmount());dom.window.close();for(const [key,value] of Object.entries(previous))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;}
});

test('identity change before reconciliation confirmation preserves the pending request',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'}),previous={window:globalThis.window,document:globalThis.document,navigator:globalThis.navigator,fetch:globalThis.fetch};
  for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator}))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
  const item:WBRecord={id:'preset-1',kind:'formatPresets',data:{name:'蓝色',platform:'wechat',theme:'klein',typography:null},revision:1,createdAt:'2026-01-01',updatedAt:'2026-01-01'};let reviews=0;
  globalThis.fetch=async(input)=>{if(String(input).endsWith('preset-create-review')){reviews++;return reviews===1?new Response(JSON.stringify({receipt:'absent',receiptId:null,matchCount:0,matches:[]}),{status:200}):new Response(JSON.stringify({error:'身份已变化',code:'expected_owner_mismatch'}),{status:409});}return new Response(JSON.stringify({error:'数据无效',code:'invalid_format_preset'}),{status:400});};
  const root=createRoot(dom.window.document.getElementById('root')!),button=(label:string)=>[...dom.window.document.querySelectorAll('button')].find(node=>node.textContent===label)!;
  try{await act(async()=>root.render(<WechatPresets ownerId="fixture-owner" items={[item]} theme="klein" typography={undefined} onApply={()=>{}} refresh={async()=>{}} notify={()=>{}}/>));const select=dom.window.document.querySelector('select')!;await act(async()=>{select.value=item.id;select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});await act(async()=>button('保存为新预设').click());await act(async()=>button('人工对账').click());await act(async()=>dom.window.document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());await act(async()=>button('确认解除此请求的本地锁').click());assert.equal(dom.window.sessionStorage.length,1);assert.equal(button('确认解除此请求的本地锁'),undefined);assert.ok(button('重新核验身份'));assert.equal(reviews,2);}
  finally{await act(async()=>root.unmount());dom.window.close();for(const [key,value] of Object.entries(previous))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;}
});

test('an accepted review for request A cannot authorize a later request B with the same review results',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'}),previous={window:globalThis.window,document:globalThis.document,navigator:globalThis.navigator,fetch:globalThis.fetch};
  for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator}))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
  const item:WBRecord={id:'preset-1',kind:'formatPresets',data:{name:'蓝色',platform:'wechat',theme:'klein',typography:null},revision:1,createdAt:'2026-01-01',updatedAt:'2026-01-01'};let creates=0,reviews=0;
  globalThis.fetch=async(input)=>{if(String(input).endsWith('preset-create-review')){reviews++;return new Response(JSON.stringify({receipt:'absent',receiptId:null,matchCount:0,matches:[]}),{status:200});}creates++;return creates===2?new Response(JSON.stringify({item:{...item,id:'completed-a'}}),{status:200}):new Response(JSON.stringify({error:'数据无效',code:'invalid_format_preset'}),{status:400});};
  const root=createRoot(dom.window.document.getElementById('root')!),button=(label:string)=>[...dom.window.document.querySelectorAll('button')].find(node=>node.textContent===label)!;
  const choose=async()=>{const select=dom.window.document.querySelector('select')!;await act(async()=>{select.value=item.id;select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});};
  try{await act(async()=>root.render(<WechatPresets ownerId="fixture-owner" items={[item]} theme="klein" typography={undefined} onApply={()=>{}} refresh={async()=>{}} notify={()=>{}}/>));await choose();await act(async()=>button('保存为新预设').click());await act(async()=>button('人工对账').click());await act(async()=>dom.window.document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());assert.equal(button('确认解除此请求的本地锁').disabled,false);
    await act(async()=>button('重试原创建请求').click());assert.equal(dom.window.sessionStorage.length,0);await choose();await act(async()=>button('保存为新预设').click());assert.equal(creates,3);assert.equal(dom.window.sessionStorage.length,1);assert.equal(button('确认解除此请求的本地锁'),undefined);assert.equal(dom.window.document.querySelector('input[type="checkbox"]'),null);
    await act(async()=>button('人工对账').click());assert.equal(reviews,2);assert.equal(dom.window.document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked,false);assert.equal(button('确认解除此请求的本地锁').disabled,true);
  }finally{await act(async()=>root.unmount());dom.window.close();for(const [key,value] of Object.entries(previous))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;}
});
