import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import type {WBRecord} from '../src/components/workbench/api';
import type {LeaveGuard} from '../src/lib/workbench/leave-guard';
import {convert} from '../src/lib/vendor/x-editor/convert';

const requireModule=createRequire(import.meta.url),oldCss=requireModule.extensions['.css'];
requireModule.extensions['.css']=()=>{};
const {PlatformCompare}=requireModule('../src/components/workbench/PlatformCompare.tsx');
requireModule.extensions['.css']=oldCss;

const record=(id:string,platform:string,title:string,body:string,extra:Record<string,unknown>={}):WBRecord=>({
  id,kind:'variants',revision:2,createdAt:'2026-01-01T00:00:00.000Z',updatedAt:'2026-01-02T00:00:00.000Z',
  data:{projectId:'project-one',platform,title,body,theme:'editorial',...extra},
});
const account:WBRecord={id:'account-one',kind:'accounts',revision:1,createdAt:'2026-01-01T00:00:00.000Z',updatedAt:'2026-01-01T00:00:00.000Z',data:{name:'合成账号',platform:'wechat'}};
const fixture=[
  record('wechat-a','wechat','公众号甲','公众号甲的独立正文',{accountId:'account-one',theme:'klein',typography:{size:18},cover:'fixture-cover'}),
  record('wechat-b','wechat','公众号乙','公众号乙的独立正文',{theme:'ember',cover:'fixture-cover'}),
  record('x-long','xarticle','X 长文','X 长文正文'),
];

async function withDOM(run:(context:{document:Document;root:ReturnType<typeof import('react-dom/client').createRoot>;window:Window;requests:string[]})=>Promise<void>){
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'});
  const old={window:globalThis.window,document:globalThis.document,navigator:globalThis.navigator,fetch:globalThis.fetch};
  for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator}))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
  const requests:string[]=[];globalThis.fetch=async(input)=>{requests.push(String(input));throw new Error('unexpected network request');};
  const {createRoot}=requireModule('react-dom/client');const root=createRoot(dom.window.document.getElementById('root')!);
  try{await run({document:dom.window.document,window:dom.window as unknown as Window,root,requests});}
  finally{await act(async()=>root.unmount());dom.window.close();for(const [key,value] of Object.entries(old))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;}
}
const section=(document:Document,label:string)=>document.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;
async function select(window:Window,document:Document,label:string,value:string){
  const field=section(document,label) as HTMLSelectElement;assert.ok(field,`missing ${label}`);
  await act(async()=>{field.value=value;field.dispatchEvent(new (window as any).Event('change',{bubbles:true}));});
}

test('comparison initially shows two independent saved variants, even on the same platform',async()=>withDOM(async({document,root,requests})=>{
  await act(async()=>root.render(<PlatformCompare items={fixture} accounts={[account]} current={null} onClose={()=>{}}/>));
  const left=section(document,'左侧预览'),right=section(document,'右侧预览');assert.ok(left);assert.ok(right);
  assert.match(left.textContent!,/公众号甲的独立正文/);assert.match(right.textContent!,/公众号乙的独立正文/);
  assert.match(left.textContent!,/合成账号/);assert.match(left.textContent!,/已保存/);assert.match(right.textContent!,/已保存/);
  assert.equal(requests.length,0);
}));

test('selection supports historical platform aliases and the current draft is marked unsaved',async()=>withDOM(async({document,window,root,requests})=>{
  const current={id:'wechat-a',title:'修改中的标题',body:'未保存的新正文',platform:'wechat',theme:'klein',typography:{size:18},cover:'fixture-cover',summary:'',mediaAssets:[],dirty:true};
  await act(async()=>root.render(<PlatformCompare items={fixture} accounts={[account]} current={current} onClose={()=>{}}/>));
  assert.match(section(document,'左侧预览').textContent!,/未保存的新正文/);assert.match(section(document,'左侧预览').textContent!,/未保存/);
  await select(window,document,'右侧稿件','x-long');assert.match(section(document,'右侧预览').textContent!,/X 长文章/);assert.match(section(document,'右侧预览').textContent!,/X 长文正文/);
  const next={...current,body:'再次编辑的正文'};await act(async()=>root.render(<PlatformCompare items={fixture} accounts={[account]} current={next} onClose={()=>{}}/>));
  assert.match(section(document,'左侧预览').textContent!,/再次编辑的正文/);assert.doesNotMatch(section(document,'左侧预览').textContent!,/公众号甲的独立正文/);assert.equal(requests.length,0);
}));

test('invalid typography and incomplete coverage are disclosed instead of silently presenting a complete preview',async()=>withDOM(async({document,root,requests})=>{
  const invalid=record('bad','wechat','异常排版','正文',{typography:{fontPreset:'invalid'}}),coverage={loaded:2,total:5,hasMore:true,changed:false,cursor:'bad'};
  await act(async()=>root.render(<PlatformCompare items={[invalid,fixture[1]]} accounts={[]} current={null} coverage={coverage} onClose={()=>{}}/>));
  assert.match(document.body.textContent!,/尚未完整载入|加载期间发生变化/);assert.match(section(document,'左侧预览').textContent!,/排版|字体|无效/);
  await act(async()=>root.render(<PlatformCompare items={[invalid,fixture[1]]} accounts={[]} current={null} coverage={{...coverage,changed:true,hasMore:false}} onClose={()=>{}}/>));
  assert.match(document.body.textContent!,/加载期间发生变化/);
  assert.equal(requests.length,0);
}));

test('an active draft with a known typography error does not pretend to preview default formatting',async()=>withDOM(async({document,root,requests})=>{
  const current={id:'wechat-a',title:'公众号甲',body:'无效排版的正文',platform:'wechat',theme:'klein',typography:undefined,typographyError:'已保存的公众号排版无效，请先修复。',cover:'fixture-cover',summary:'',mediaAssets:[],dirty:false};
  await act(async()=>root.render(<PlatformCompare items={fixture} accounts={[account]} current={current} onClose={()=>{}}/>));
  const left=section(document,'左侧预览');assert.match(left.textContent!,/已保存的公众号排版无效/);assert.doesNotMatch(left.querySelector('[aria-label="左侧正文"]')?.textContent||'',/无效排版的正文/);assert.equal(requests.length,0);
}));

test('comparison preserves local and external Markdown images without issuing business writes',async()=>withDOM(async({document,root,requests})=>{
  const image=record('external','wordpress','图片稿','正文\n\n![本地图片](/api/workbench/assets/asset-11111111-1111-1111-1111-111111111111)\n\n![远程图片](https://example.invalid/synthetic.png)'),other=record('plain','manual','普通稿','另一篇正文');
  await act(async()=>root.render(<PlatformCompare items={[image,other]} accounts={[]} current={null} onClose={()=>{}}/>));
  const images=[...section(document,'左侧预览').querySelectorAll('img')];assert.equal(images.length,2);
  assert.deepEqual(images.map(element=>[element.getAttribute('alt'),element.getAttribute('src')]),[['本地图片','/api/workbench/assets/asset-11111111-1111-1111-1111-111111111111'],['远程图片','https://example.invalid/synthetic.png']]);
  // JSDOM's default resource loader is disabled; the synthetic URL is never requested.
  // In a real browser an external image may load normally, as in the original editor preview.
  assert.equal(requests.length,0);
}));

test('saved WeChat and WordPress covers and summaries appear in both comparison columns',async()=>withDOM(async({document,root,requests})=>{
  const asset='asset-11111111-1111-1111-1111-111111111111',external='https://example.invalid/synthetic-cover.png';
  const wechat=record('cover-wechat','wechat','公众号标题','公众号正文',{cover:asset,summary:'公众号已保存摘要'}),blog=record('cover-blog','wordpress','博客标题','博客正文',{cover:external,summary:'博客已保存摘要'});
  await act(async()=>root.render(<PlatformCompare items={[wechat,blog]} accounts={[]} current={null} onClose={()=>{}}/>));
  const left=section(document,'左侧预览'),right=section(document,'右侧预览');
  assert.ok(left.querySelector(`img[src="/api/workbench/assets/${asset}"]`));assert.match(left.textContent!,/公众号已保存摘要/);
  assert.ok(right.querySelector(`img[src="${external}"]`));assert.match(right.textContent!,/博客已保存摘要/);
  await act(async()=>root.render(<PlatformCompare items={[wechat,{...blog,data:{...blog.data,cover:'asset:'+asset}}]} accounts={[]} current={null} onClose={()=>{}}/>));
  assert.ok(right.querySelector(`img[src="/api/workbench/assets/${asset}"]`));assert.equal(requests.length,0);
}));

test('current unsaved cover and summary override saved values; opaque platform media IDs are not requested',async()=>withDOM(async({document,root,requests})=>{
  const old='https://example.invalid/old-cover.png',next='/api/workbench/assets/asset-22222222-2222-2222-2222-222222222222',original=record('cover-wechat','wechat','公众号标题','正文',{cover:old,summary:'旧摘要'}),other=record('blog','wordpress','博客标题','正文');
  const current={id:original.id,title:'当前标题',body:'当前正文',platform:'wechat',theme:'editorial',cover:next,summary:'当前未保存摘要',mediaAssets:[],dirty:true};
  await act(async()=>root.render(<PlatformCompare items={[original,other]} accounts={[]} current={current} onClose={()=>{}}/>));
  const left=section(document,'左侧预览');assert.ok(left.querySelector(`img[src="${next}"]`));assert.equal(left.querySelector(`img[src="${old}"]`),null);assert.match(left.textContent!,/当前未保存摘要/);assert.doesNotMatch(left.textContent!,/旧摘要/);assert.match(left.textContent!,/未保存/);
  await act(async()=>root.render(<PlatformCompare items={[original,other]} accounts={[]} current={{...current,cover:'opaque-platform-media-id'}} onClose={()=>{}}/>));
  assert.equal(left.querySelector('img[src="opaque-platform-media-id"]'),null);assert.match(left.textContent!,/封面.*(无法|不可|不能).*预览|无法预览.*封面|平台素材 ID/);assert.equal(requests.length,0);
}));

test('current WordPress draft compares its unsaved cover and summary rather than the saved values',async()=>withDOM(async({document,root,requests})=>{
  const old='https://example.invalid/saved-blog-cover.png',next='https://example.invalid/edited-blog-cover.png',blog=record('cover-blog','wordpress','博客','博客正文',{cover:old,summary:'已保存博客摘要'}),other=record('wechat','wechat','公众号','正文',{cover:'fixture-cover'});
  const current={id:blog.id,title:'博客',body:'博客正文',platform:'wordpress',theme:'editorial',cover:next,summary:'未保存博客摘要',mediaAssets:[],dirty:true};
  await act(async()=>root.render(<PlatformCompare items={[blog,other]} accounts={[]} current={current} onClose={()=>{}}/>));
  const left=section(document,'左侧预览');assert.ok(left.querySelector(`img[src="${next}"]`));assert.equal(left.querySelector(`img[src="${old}"]`),null);assert.match(left.textContent!,/未保存博客摘要/);assert.doesNotMatch(left.textContent!,/已保存博客摘要/);assert.match(left.textContent!,/未保存/);assert.equal(requests.length,0);
}));

test('a historical WeChat thumb media ID is shown as an opaque fallback until a current cover overrides it',async()=>withDOM(async({document,root,requests})=>{
  const asset='asset-22222222-2222-2222-2222-222222222222',old='old-platform-cover-id',wechat=record('legacy-cover','wechat','公众号','正文',{cover:'',thumb_media_id:old}),other=record('blog','wordpress','博客','正文');
  await act(async()=>root.render(<PlatformCompare items={[wechat,other]} accounts={[]} current={null} onClose={()=>{}}/>));
  const left=section(document,'左侧预览');assert.match(left.textContent!,/沿用历史封面素材/);assert.match(left.textContent!,/old-platform-cover-id/);assert.equal(left.querySelector(`img[src="${old}"]`),null);
  const current={id:wechat.id,title:'公众号',body:'正文',platform:'wechat',theme:'editorial',cover:asset,summary:'',mediaAssets:[],dirty:true};
  await act(async()=>root.render(<PlatformCompare items={[wechat,other]} accounts={[]} current={current} onClose={()=>{}}/>));
  assert.ok(left.querySelector(`img[src="/api/workbench/assets/${asset}"]`));assert.doesNotMatch(left.textContent!,/old-platform-cover-id|沿用历史封面素材/);assert.equal(requests.length,0);
}));

test('a cover load error is shown and clears when the current cover changes',async()=>withDOM(async({document,window,root,requests})=>{
  const old='https://example.invalid/old-cover.png',next='https://example.invalid/new-cover.png',original=record('cover-wechat','wechat','公众号标题','正文',{cover:old}),other=record('blog','wordpress','博客标题','正文');
  const current={id:original.id,title:'公众号标题',body:'正文',platform:'wechat',theme:'editorial',cover:old,summary:'摘要',mediaAssets:[],dirty:true};
  await act(async()=>root.render(<PlatformCompare items={[original,other]} accounts={[]} current={current} onClose={()=>{}}/>));
  const left=section(document,'左侧预览'),cover=left.querySelector<HTMLImageElement>(`img[src="${old}"]`);assert.ok(cover);
  await act(async()=>cover.dispatchEvent(new (window as any).Event('error',{bubbles:false})));assert.match(left.textContent!,/封面.*无法显示|封面.*加载失败/);assert.doesNotMatch(left.textContent!,/部分图片无法显示/);assert.match(left.textContent!,/正文/);
  await act(async()=>root.render(<PlatformCompare items={[original,other]} accounts={[]} current={{...current,cover:next}} onClose={()=>{}}/>));
  assert.ok(left.querySelector(`img[src="${next}"]`));assert.doesNotMatch(left.textContent!,/图片无法显示|封面无法显示/);assert.equal(requests.length,0);
}));

test('X post attachments remain visible and image load failures are reported',async()=>withDOM(async({document,window,root,requests})=>{
  const image='/api/workbench/assets/asset-11111111-1111-1111-1111-111111111111',post=record('post','x','X 帖文','帖文正文',{mediaAssets:[image]}),other=record('other','wechat','公众号','正文',{cover:'fixture-cover'});
  await act(async()=>root.render(<PlatformCompare items={[post,other]} accounts={[]} current={null} onClose={()=>{}}/>));
  const left=section(document,'左侧预览'),attachment=left.querySelector<HTMLImageElement>(`img[src="${image}"]`);assert.ok(attachment);assert.equal(attachment.getAttribute('alt'),'附件 1');assert.match(left.textContent!,/附件.*1/);
  await act(async()=>attachment.dispatchEvent(new (window as any).Event('error',{bubbles:false})));assert.match(left.textContent!,/部分图片无法显示/);assert.equal(requests.length,0);
}));

test('saved X derived images are displayed read-only and invalidated when current Markdown changes',async()=>withDOM(async({document,root,requests})=>{
  const body='说明\n\n```js\nconst value = 1\n```',conversion=convert(body),node=conversion.nodes.find(node=>node.kind==='render')!;
  const assetId='asset-11111111-1111-1111-1111-111111111111',xRender={version:1,converterVersion:conversion.converterVersion,targetProfileVersion:conversion.targetProfileVersion,bodySha256:createHash('sha256').update(body).digest('hex'),parts:[{nodeId:node.id,assets:[{id:assetId,sha256:'a'.repeat(64)}]}]};
  const x=record('x-render','xarticle','X 长文',body,{xRender}),other=record('second','wechat','公众号','正文',{cover:'fixture-cover'});
  await act(async()=>{root.render(<PlatformCompare items={[x,other]} accounts={[]} current={null} onClose={()=>{}}/>);});
  const waitUntil=async(predicate:()=>boolean)=>{const end=Date.now()+3000;while(!predicate()&&Date.now()<end)await act(async()=>{await new Promise(resolve=>setTimeout(resolve,20));});assert.ok(predicate(),'asynchronous X preview did not settle');};
  await waitUntil(()=>!!section(document,'左侧预览').querySelector(`img[src="/api/workbench/assets/${assetId}"]`));
  const left=section(document,'左侧预览');assert.ok(left.querySelector(`img[src="/api/workbench/assets/${assetId}"]`));
  assert.equal([...left.querySelectorAll('button')].some(button=>/生成|发布/.test(button.textContent||'')),false);
  const current={id:x.id,title:'X 长文',body:body+'\n已修改',platform:'xarticle',theme:'editorial',cover:'',summary:'',mediaAssets:[],xRender,dirty:true};
  await act(async()=>{root.render(<PlatformCompare items={[x,other]} accounts={[]} current={current} onClose={()=>{}}/>);});
  await waitUntil(()=>/重新生成|正文.*改变|映射无效/.test(left.textContent||''));
  assert.equal(left.querySelector(`img[src="/api/workbench/assets/${assetId}"]`),null);assert.match(left.textContent!,/重新生成|正文.*改变|映射无效/);assert.equal(requests.length,0);
}));

for(const target of ['title','editor','clean'] as const)test(`comparison blocks leaving without writing for ${target} state`,async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true}),original=new Map<string,PropertyDescriptor|undefined>();
  const globals={window:dom.window,Window:dom.window.Window,document:dom.window.document,navigator:dom.window.navigator,MutationObserver:dom.window.MutationObserver,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,DOMRect:dom.window.DOMRect,addEventListener:dom.window.addEventListener.bind(dom.window),removeEventListener:dom.window.removeEventListener.bind(dom.window),getComputedStyle:dom.window.getComputedStyle.bind(dom.window),React,IS_REACT_ACT_ENVIRONMENT:true};
  for(const [name,value] of Object.entries(globals)){original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});}
  dom.window.HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};dom.window.HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');};
  const req=createRequire(import.meta.url),oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};
  const {CreationPage}=req('../src/components/workbench/Creation.tsx');const {EditorView}=req('@codemirror/view');
  const project:WBRecord={id:'project-one',kind:'projects',revision:1,createdAt:'2026-01-01',updatedAt:'2026-01-01',data:{title:'项目',body:'原稿正文'}},store={projects:[project],variants:fixture,formatPresets:[],topics:[],accounts:[account],models:[],articles:[]};
  const oldFetch=globalThis.fetch,writes:Array<{method:string;url:string;body?:any}>=[];
  globalThis.fetch=async(input,options)=>{const method=String(options?.method||'GET').toUpperCase();if(method==='PATCH'||method==='POST'){const body=JSON.parse(String(options?.body||'{}'));writes.push({method,url:String(input),body});return new Response(JSON.stringify({item:{...fixture[0],revision:3,data:{...fixture[0].data,...body.data}}}),{status:200});}return new Response(JSON.stringify({items:[]}),{status:200});};
  const {createRoot}=req('react-dom/client');const root=createRoot(dom.window.document.getElementById('root')!);
  let leaveGuard:LeaveGuard|undefined;const registerLeaveGuard=(guard:LeaveGuard)=>{leaveGuard=guard;return()=>{if(leaveGuard===guard)leaveGuard=undefined;};};
  try{
    await act(async()=>{root.render(<CreationPage store={store} selection="wechat-a" ownerId="fixture-owner" refresh={async()=>{}} notify={()=>{}} navigate={()=>{}} registerLeaveGuard={registerLeaveGuard}/>);await new Promise(resolve=>setTimeout(resolve,80));});
    assert.ok(leaveGuard);
    const button=[...dom.window.document.querySelectorAll('button')].find(element=>element.textContent==='平台对比')!;assert.ok(button);assert.equal(button.disabled,false);
    if(target==='title'){
      const input=dom.window.document.querySelector<HTMLInputElement>('input[placeholder="填写标题"]')!;assert.ok(input);
      await act(async()=>{Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype,'value')!.set!.call(input,'本地新标题');input.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});
      await act(async()=>{button.dispatchEvent(new dom.window.MouseEvent('pointerdown',{bubbles:true,cancelable:true}));input.dispatchEvent(new dom.window.FocusEvent('focusout',{bubbles:true,relatedTarget:button}));button.click();});
    }else if(target==='editor'){
      const content=dom.window.document.querySelector<HTMLElement>('.cm-content')!;assert.ok(content);const editor=EditorView.findFromDOM(content);assert.ok(editor);
      await act(async()=>{editor.dispatch({changes:{from:editor.state.doc.length,insert:'\n本地未保存正文'}});});
      await act(async()=>{button.dispatchEvent(new dom.window.MouseEvent('pointerdown',{bubbles:true,cancelable:true}));content.dispatchEvent(new dom.window.FocusEvent('blur',{relatedTarget:button}));button.click();});
    }else await act(async()=>button.click());
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,1600));});
    const modal=dom.window.document.querySelector('[aria-label="多平台对比"]')!;assert.ok(modal);
    assert.match(modal.textContent!,target==='clean'?/已保存/:/未保存/);
    assert.match(modal.textContent!,target==='title'?/本地新标题/:target==='editor'?/本地未保存正文/:/公众号甲的独立正文/);
    await assert.rejects(Promise.resolve().then(()=>leaveGuard!()),/请先完成或关闭当前创作对话框/);assert.deepEqual(writes,[]);
    const close=[...modal.querySelectorAll('button')].find(element=>element.textContent==='返回编辑')!;await act(async()=>close.click());assert.equal(dom.window.document.querySelector('[aria-label="多平台对比"]'),null);assert.deepEqual(writes,[]);
    if(target==='clean'){await Promise.resolve().then(()=>leaveGuard!());assert.deepEqual(writes,[]);}
    else{
      await act(async()=>{await new Promise(resolve=>setTimeout(resolve,1600));});
      assert.equal(writes.length,1);assert.equal(writes[0].method,'PATCH');assert.match(writes[0].url,/records\/variants\/wechat-a$/);
      if(target==='title')assert.equal(writes[0].body.data.title,'本地新标题');else assert.match(writes[0].body.data.body,/本地未保存正文/);
    }
  }finally{await act(async()=>root.unmount());globalThis.fetch=oldFetch;req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor] of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});
