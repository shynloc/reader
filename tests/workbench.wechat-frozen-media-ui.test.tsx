import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import {createRequire} from 'node:module';
import {createHash,webcrypto} from 'node:crypto';
import {formatPlatform} from '../src/lib/platform-format';
import {canonical} from '../src/lib/workbench/idempotency-canonical';
import {wechatPrivateMedia} from '../src/lib/wechat-media-reference';
import {paintWechatPreview} from './helpers/wechat-preview-dom';
import {WechatFrozenPreview,type FrozenRow,type WechatReviewStatus} from '../src/components/workbench/WechatFrozenPreview';

const requireModule=createRequire(import.meta.url),id='asset-12345678-1234-1234-1234-123456789abc';
const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6O6AAAAAASUVORK5CYII=','base64');
const sha=(data:Uint8Array|string)=>createHash('sha256').update(data).digest('hex');
const snapshotHash=(value:unknown)=>sha(canonical(value));
function row(action='draft',body=`![正文](/api/workbench/assets/${id})`,cover=`asset:${id}`):FrozenRow{
 const snapshot={title:'合成稿',body,platform:'wechat',theme:'klein',cover,summary:'合成摘要'},formatted=formatPlatform(snapshot);
 const assets=wechatPrivateMedia(snapshot,formatted.html,'http://localhost').map(ref=>({...ref,sha256:sha(image),mime:'image/png'}));
 return {rowId:'row-1',action,snapshot,snapshotHash:snapshotHash(snapshot),wechatFormatGuard:{version:'wechat-html-sha256-v1',hash:snapshotHash({html:formatted.html,posts:formatted.posts||null,platform:'wechat'})},...(action==='manual'?{wechatMediaStatus:'manual-unfrozen'}:{wechatMediaGuard:{version:'wechat-media-sha256-v1',assets}})};
}
type Status={owner:string;status:WechatReviewStatus;accepted:boolean};
async function withDOM(run:(context:{doc:Document;root:ReturnType<typeof import('react-dom/client').createRoot>;statuses:Status[];requests:Array<{url:string;owner:string}>;revoked:string[];setFetch:(handler:typeof fetch)=>void})=>Promise<void>){
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'}),old={window:globalThis.window,document:globalThis.document,navigator:globalThis.navigator,fetch:globalThis.fetch,crypto:globalThis.crypto,React:(globalThis as any).React},oldCreate=URL.createObjectURL,oldRevoke=URL.revokeObjectURL;
 for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,crypto:webcrypto,React}))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
 (globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;let next=0;const revoked:string[]=[],requests:Array<{url:string;owner:string}>=[],statuses:Status[]=[];
 URL.createObjectURL=()=>`blob:http://localhost/test-${++next}`;URL.revokeObjectURL=url=>{revoked.push(url);};
 globalThis.fetch=async(input,init)=>{requests.push({url:String(input),owner:String((init?.headers as Record<string,string>)?.['X-Workbench-Expected-Owner']||'')});return new Response(image,{headers:{'Content-Type':'image/png','Content-Length':String(image.length)}});};
 const {createRoot}=requireModule('react-dom/client'),root=createRoot(dom.window.document.getElementById('root')!);
 try{await run({doc:dom.window.document,root,statuses,requests,revoked,setFetch:handler=>{globalThis.fetch=handler;}});}finally{await act(async()=>root.unmount());URL.createObjectURL=oldCreate;URL.revokeObjectURL=oldRevoke;dom.window.close();for(const [key,value] of Object.entries(old))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;}
}
const settle=()=>new Promise(resolve=>setTimeout(resolve,30));
const render=async(root:ReturnType<typeof import('react-dom/client').createRoot>,row:FrozenRow,owner:string,statuses:Status[])=>{await act(async()=>{root.render(<WechatFrozenPreview row={row} ownerId={owner} onStatus={(_row,status,accepted,ownerId)=>statuses.push({owner:ownerId,status,accepted})}/>);await settle();});await act(settle);await act(async()=>{paintWechatPreview(document,window);await settle();});};

test('private cover and body show the same owner-checked, byte-verified blob and release it',async()=>withDOM(async c=>{
 await render(c.root,row(),'owner-a',c.statuses);assert.equal(c.statuses.at(-1)?.status,'verified');assert.deepEqual(c.requests,[{url:'/api/workbench/assets/'+id,owner:'owner-a'}]);assert.match(c.doc.body.textContent!,/已核验 2 个私有素材引用/);assert.equal(c.doc.querySelector('img[alt="冻结公众号封面"]')?.getAttribute('src'),'blob:http://localhost/test-1');assert.match(c.doc.querySelector<HTMLIFrameElement>('iframe')!.srcdoc,/src="blob:http:\/\/localhost\/test-1"/);
 await act(async()=>c.root.render(<div/>));assert.deepEqual(c.revoked,['blob:http://localhost/test-1']);
}));
for(const scenario of ['changed bytes','changed mime','unreadable','missing reference','malformed guard'] as const)test(`private media ${scenario} prevents confirmation`,async()=>withDOM(async c=>{
 const r=row();if(scenario==='missing reference')(r.wechatMediaGuard as any).assets.pop();if(scenario==='malformed guard')r.wechatMediaGuard=null;
 if(scenario==='changed bytes')c.setFetch(async()=>new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/png'}}));
 if(scenario==='changed mime')c.setFetch(async()=>new Response(image,{headers:{'Content-Type':'image/jpeg'}}));
 if(scenario==='unreadable')c.setFetch(async()=>new Response('',{status:404}));
 await render(c.root,r,'owner-a',c.statuses);assert.equal(c.statuses.at(-1)?.status,'invalid');assert.match(c.doc.body.textContent!,/私有素材无法读取、已变化或冻结信息不一致/);assert.equal(c.doc.querySelector('iframe'),null);
}));
test('legacy private images cannot be treated as frozen, while manual items explicitly remain unfrozen',async()=>withDOM(async c=>{
 const legacy=row();delete legacy.wechatMediaGuard;await render(c.root,legacy,'owner-a',c.statuses);assert.equal(c.statuses.at(-1)?.status,'invalid');assert.match(c.doc.body.textContent!,/历史批次没有冻结私有图片/);
 const manual=row('manual');await render(c.root,manual,'owner-a',c.statuses);assert.equal(c.statuses.at(-1)?.status,'verified');assert.match(c.doc.body.textContent!,/人工待办的图片未冻结/);assert.match(c.doc.body.textContent!,/封面（未冻结）/);assert.equal(c.requests.length,0);
}));
test('remote images remain visible with an explicit unfrozen-content note',async()=>withDOM(async c=>{
 const r=row('draft','![远程](https://example.test/image.png)','https://example.test/cover.png');await render(c.root,r,'owner-a',c.statuses);assert.equal(c.statuses.at(-1)?.status,'verified');assert.match(c.doc.body.textContent!,/远程图片按地址读取，图片内容可能变化/);assert.match(c.doc.querySelector<HTMLIFrameElement>('iframe')!.srcdoc,/https:\/\/example\.test\/image\.png/);assert.equal(c.requests.length,0);
}));
test('an asset-shaped absolute URL from an unverified origin is blocked for automatic publication',async()=>withDOM(async c=>{
 const r=row('draft',`![图](https://other.test/api/workbench/assets/${id})`,'');await render(c.root,r,'owner-a',c.statuses);assert.equal(c.statuses.at(-1)?.status,'invalid');assert.match(c.doc.body.textContent!,/素材地址的来源无法确认为本工作台/);assert.equal(c.requests.length,0);
}));
test('encoded private paths and query strings bind to the same verified bytes',async()=>withDOM(async c=>{
 const r=row('draft',`![图](/api/workbench/assets/%61${id.slice(1)}?v=1)`,`http://localhost/api/workbench/assets/${id}?v=2`);await render(c.root,r,'owner-a',c.statuses);assert.equal(c.statuses.at(-1)?.status,'verified');assert.equal(c.requests.length,1);assert.equal(c.doc.querySelector('img[alt="冻结公众号封面"]')?.getAttribute('src'),'blob:http://localhost/test-1');assert.match(c.doc.querySelector<HTMLIFrameElement>('iframe')!.srcdoc,/src="blob:/);
}));
test('legacy automatic batch with an ambiguous absolute private path is not accepted as remote',async()=>withDOM(async c=>{
 const r=row('draft',`![图](https://other.test/api/workbench/assets/${id})`,'');delete r.wechatMediaGuard;await render(c.root,r,'owner-a',c.statuses);assert.equal(c.statuses.at(-1)?.status,'invalid');assert.match(c.doc.body.textContent!,/素材地址的来源无法确认为本工作台/);assert.equal(c.requests.length,0);
}));
test('owner change and late response cannot mark the old identity verified',async()=>withDOM(async c=>{
 let resolveOld!:(r:Response)=>void;const old=new Promise<Response>(resolve=>{resolveOld=resolve;}),r=row();
 c.setFetch(async(_input,init)=>((init?.headers as Record<string,string>)?.['X-Workbench-Expected-Owner']==='owner-a'?old:new Response(new Uint8Array([9]),{headers:{'Content-Type':'image/png'}})));
 const cb=(_row:FrozenRow,status:WechatReviewStatus,accepted:boolean,ownerId:string)=>c.statuses.push({owner:ownerId,status,accepted});
 await act(async()=>{c.root.render(<WechatFrozenPreview row={r} ownerId="owner-a" onStatus={cb}/>);await settle();});
 await act(async()=>{c.root.render(<WechatFrozenPreview row={r} ownerId="owner-b" onStatus={cb}/>);await settle();});await act(settle);
 await act(async()=>{resolveOld(new Response(image,{headers:{'Content-Type':'image/png'}}));await settle();});
 assert.equal(c.statuses.at(-1)?.owner,'owner-b');assert.equal(c.statuses.at(-1)?.status,'invalid');assert.equal(c.statuses.some(s=>s.owner==='owner-a'&&s.status==='verified'),false);
}));

test('confirmation waits for iframe, cover and decoded body image',async()=>withDOM(async c=>{
 const r=row(),cb=(_row:FrozenRow,status:WechatReviewStatus,accepted:boolean,ownerId:string)=>c.statuses.push({owner:ownerId,status,accepted});
 await act(async()=>{c.root.render(<WechatFrozenPreview row={r} ownerId="owner-a" onStatus={cb}/>);await settle();});await act(settle);
 assert.equal(c.statuses.at(-1)?.status,'checking');const cover=c.doc.querySelector<HTMLImageElement>('img[alt="冻结公众号封面"]')!,frame=c.doc.querySelector<HTMLIFrameElement>('iframe')!;assert.ok(cover&&frame);
 const mark=(el:HTMLImageElement)=>{Object.defineProperty(el,'complete',{configurable:true,value:true});Object.defineProperty(el,'naturalWidth',{configurable:true,value:2});};mark(cover);Object.defineProperty(cover,'decode',{value:async()=>{}});
 await act(async()=>{cover.dispatchEvent(new window.Event('load'));await settle();});assert.equal(c.statuses.at(-1)?.status,'checking');
 const parsed=new window.DOMParser().parseFromString(frame.srcdoc,'text/html'),doc=frame.contentDocument!;doc.body.innerHTML=parsed.body.innerHTML;doc.body.setAttribute('data-wb-preview',parsed.body.getAttribute('data-wb-preview')!);const body=doc.querySelector('img')!;mark(body);let resolveDecode!:()=>void;Object.defineProperty(body,'decode',{value:()=>new Promise<void>(resolve=>{resolveDecode=resolve;})});
 await act(async()=>{frame.dispatchEvent(new window.Event('load'));await settle();});assert.equal(c.statuses.at(-1)?.status,'checking');assert.ok(resolveDecode);
 await act(async()=>{resolveDecode();await settle();});assert.equal(c.statuses.at(-1)?.status,'verified');
}));
test('body image decode failure blocks confirmation',async()=>withDOM(async c=>{
 const r=row(),cb=(_row:FrozenRow,status:WechatReviewStatus,accepted:boolean,ownerId:string)=>c.statuses.push({owner:ownerId,status,accepted});await act(async()=>{c.root.render(<WechatFrozenPreview row={r} ownerId="owner-a" onStatus={cb}/>);await settle();});await act(settle);
 const frame=c.doc.querySelector<HTMLIFrameElement>('iframe')!,parsed=new window.DOMParser().parseFromString(frame.srcdoc,'text/html'),doc=frame.contentDocument!;doc.body.innerHTML=parsed.body.innerHTML;doc.body.setAttribute('data-wb-preview',parsed.body.getAttribute('data-wb-preview')!);const body=doc.querySelector('img')!;Object.defineProperty(body,'complete',{value:true});Object.defineProperty(body,'naturalWidth',{value:2});Object.defineProperty(body,'decode',{value:async()=>{throw Error('corrupt');}});
 await act(async()=>{frame.dispatchEvent(new window.Event('load'));await settle();});assert.equal(c.statuses.at(-1)?.status,'invalid');assert.match(c.doc.body.textContent!,/预览无法显示/);
}));
test('old iframe load and decode cannot unlock another owner',async()=>withDOM(async c=>{
 const first=row(),second=row('draft','plain',''),cb=(_row:FrozenRow,status:WechatReviewStatus,accepted:boolean,ownerId:string)=>c.statuses.push({owner:ownerId,status,accepted});await act(async()=>{c.root.render(<WechatFrozenPreview row={first} ownerId="owner-a" onStatus={cb}/>);await settle();});await act(settle);
 const old=c.doc.querySelector<HTMLIFrameElement>('iframe')!,parsed=new window.DOMParser().parseFromString(old.srcdoc,'text/html'),doc=old.contentDocument!;doc.body.innerHTML=parsed.body.innerHTML;doc.body.setAttribute('data-wb-preview',parsed.body.getAttribute('data-wb-preview')!);const body=doc.querySelector('img')!;Object.defineProperty(body,'complete',{value:true});Object.defineProperty(body,'naturalWidth',{value:2});let resolveDecode!:()=>void;Object.defineProperty(body,'decode',{value:()=>new Promise<void>(resolve=>{resolveDecode=resolve;})});await act(async()=>{old.dispatchEvent(new window.Event('load'));await settle();});assert.ok(resolveDecode);
 await act(async()=>{c.root.render(<WechatFrozenPreview row={second} ownerId="owner-b" onStatus={cb}/>);await settle();});await act(settle);
 await act(async()=>{resolveDecode();old.dispatchEvent(new window.Event('load'));await settle();});assert.equal(c.statuses.at(-1)?.owner,'owner-b');assert.equal(c.statuses.at(-1)?.status,'checking');assert.equal(c.statuses.some(s=>s.status==='verified'),false);
 await act(async()=>{paintWechatPreview(c.doc,window);await settle();});assert.equal(c.statuses.at(-1)?.status,'verified');assert.equal(c.statuses.at(-1)?.owner,'owner-b');
}));

test('a remote cover that never loads requires explicit acknowledgement',async()=>withDOM(async c=>{
 const r=row('draft','普通正文','https://example.test/cover.png'),cb=(_row:FrozenRow,status:WechatReviewStatus,accepted:boolean,ownerId:string)=>c.statuses.push({owner:ownerId,status,accepted});await act(async()=>{c.root.render(<WechatFrozenPreview row={r} ownerId="owner-a" onStatus={cb}/>);await settle();});await act(settle);
 const frame=c.doc.querySelector<HTMLIFrameElement>('iframe')!,parsed=new window.DOMParser().parseFromString(frame.srcdoc,'text/html'),doc=frame.contentDocument!;doc.body.innerHTML=parsed.body.innerHTML;doc.body.setAttribute('data-wb-preview',parsed.body.getAttribute('data-wb-preview')!);
 await act(async()=>{frame.dispatchEvent(new window.Event('load'));await settle();});assert.equal(c.statuses.at(-1)?.status,'checking');await act(async()=>{await new Promise(resolve=>setTimeout(resolve,15200));});assert.equal(c.statuses.at(-1)?.status,'checking');assert.match(c.doc.body.textContent!,/远程封面无法在此显示/);const ack=c.doc.querySelector<HTMLInputElement>('input[type=checkbox]')!;assert.ok(ack);await act(async()=>{ack.dispatchEvent(new window.MouseEvent('click',{bubbles:true}));await settle();});assert.equal(c.statuses.at(-1)?.status,'verified');await act(async()=>{ack.dispatchEvent(new window.MouseEvent('click',{bubbles:true}));await settle();});assert.equal(c.statuses.at(-1)?.status,'checking');
}));

test('unavailable remote body requires acknowledgement that does not carry to another row or owner',async()=>withDOM(async c=>{
 const first=row('draft','![远程](https://example.test/pic.png)',''),second=row('draft','plain',''),cb=(_row:FrozenRow,status:WechatReviewStatus,accepted:boolean,ownerId:string)=>c.statuses.push({owner:ownerId,status,accepted});await act(async()=>{c.root.render(<WechatFrozenPreview row={first} ownerId="owner-a" onStatus={cb}/>);await settle();});await act(settle);
 const frame=c.doc.querySelector<HTMLIFrameElement>('iframe')!,parsed=new window.DOMParser().parseFromString(frame.srcdoc,'text/html'),doc=frame.contentDocument!;doc.body.innerHTML=parsed.body.innerHTML;doc.body.setAttribute('data-wb-preview',parsed.body.getAttribute('data-wb-preview')!);const image=doc.querySelector('img')!;Object.defineProperty(image,'complete',{value:true});Object.defineProperty(image,'naturalWidth',{value:0});
 await act(async()=>{frame.dispatchEvent(new window.Event('load'));await settle();});assert.equal(c.statuses.at(-1)?.status,'checking');assert.match(c.doc.body.textContent!,/远程正文图片无法在此显示/);const ack=c.doc.querySelector<HTMLInputElement>('input[type=checkbox]')!;assert.ok(ack);
 await act(async()=>{ack.dispatchEvent(new window.MouseEvent('click',{bubbles:true}));await settle();});assert.equal(c.statuses.at(-1)?.status,'verified');
 await act(async()=>{c.root.render(<WechatFrozenPreview row={second} ownerId="owner-b" onStatus={cb}/>);await settle();});await act(settle);await act(async()=>{ack.dispatchEvent(new window.MouseEvent('click',{bubbles:true}));await settle();});assert.equal(c.statuses.at(-1)?.owner,'owner-b');assert.equal(c.statuses.at(-1)?.status,'checking');await act(async()=>{paintWechatPreview(c.doc,window);await settle();});assert.equal(c.statuses.at(-1)?.status,'verified');
}));

test('a frozen private cover that never loads blocks confirmation',async()=>withDOM(async c=>{
 const r=row('draft','普通正文',`asset:${id}`),cb=(_row:FrozenRow,status:WechatReviewStatus,accepted:boolean,ownerId:string)=>c.statuses.push({owner:ownerId,status,accepted});await act(async()=>{c.root.render(<WechatFrozenPreview row={r} ownerId="owner-a" onStatus={cb}/>);await settle();});await act(settle);
 const frame=c.doc.querySelector<HTMLIFrameElement>('iframe')!,parsed=new window.DOMParser().parseFromString(frame.srcdoc,'text/html'),doc=frame.contentDocument!;doc.body.innerHTML=parsed.body.innerHTML;doc.body.setAttribute('data-wb-preview',parsed.body.getAttribute('data-wb-preview')!);await act(async()=>{frame.dispatchEvent(new window.Event('load'));await settle();});assert.equal(c.statuses.at(-1)?.status,'checking');await act(async()=>{await new Promise(resolve=>setTimeout(resolve,15200));});assert.equal(c.statuses.at(-1)?.status,'invalid');assert.match(c.doc.body.textContent!,/私有图片预览无法显示/);
}));

test('remote body image is monitored before iframe load event completes',async()=>withDOM(async c=>{
 const r=row('draft','![远程](https://example.test/pending.png)',''),cb=(_row:FrozenRow,status:WechatReviewStatus,accepted:boolean,ownerId:string)=>c.statuses.push({owner:ownerId,status,accepted});await act(async()=>{c.root.render(<WechatFrozenPreview row={r} ownerId="owner-a" onStatus={cb}/>);await settle();});await act(settle);
 const frame=c.doc.querySelector<HTMLIFrameElement>('iframe')!,parsed=new window.DOMParser().parseFromString(frame.srcdoc,'text/html'),doc=frame.contentDocument!;doc.body.innerHTML=parsed.body.innerHTML;doc.body.setAttribute('data-wb-preview',parsed.body.getAttribute('data-wb-preview')!);const body=doc.querySelector('img')!;Object.defineProperty(body,'complete',{configurable:true,value:false});Object.defineProperty(body,'naturalWidth',{configurable:true,value:0});
 await act(async()=>{await new Promise(resolve=>setTimeout(resolve,250));});assert.equal(c.statuses.at(-1)?.status,'checking');await act(async()=>{body.dispatchEvent(new window.Event('error'));await settle();});assert.equal(c.statuses.at(-1)?.status,'checking');assert.match(c.doc.body.textContent!,/远程正文图片无法在此显示/);assert.ok(c.doc.querySelector('input[type=checkbox]'));
}));

test('remote failure cannot waive a pending frozen private image decode',async()=>withDOM(async c=>{
 const r=row('draft',`![私有](/api/workbench/assets/${id})\n\n![远程](https://example.test/pending.png)`,''),cb=(_row:FrozenRow,status:WechatReviewStatus,accepted:boolean,ownerId:string)=>c.statuses.push({owner:ownerId,status,accepted});await act(async()=>{c.root.render(<WechatFrozenPreview row={r} ownerId="owner-a" onStatus={cb}/>);await settle();});await act(settle);
 const frame=c.doc.querySelector<HTMLIFrameElement>('iframe')!,parsed=new window.DOMParser().parseFromString(frame.srcdoc,'text/html'),doc=frame.contentDocument!;doc.body.innerHTML=parsed.body.innerHTML;doc.body.setAttribute('data-wb-preview',parsed.body.getAttribute('data-wb-preview')!);const [privateImage,remoteImage]=Array.from(doc.querySelectorAll('img'));Object.defineProperty(privateImage,'complete',{value:true});Object.defineProperty(privateImage,'naturalWidth',{value:2});let resolveDecode!:()=>void;Object.defineProperty(privateImage,'decode',{value:()=>new Promise<void>(resolve=>{resolveDecode=resolve;})});Object.defineProperty(remoteImage,'complete',{value:false});
 await act(async()=>{frame.dispatchEvent(new window.Event('load'));await settle();});await act(async()=>{remoteImage.dispatchEvent(new window.Event('error'));await settle();});assert.equal(c.statuses.at(-1)?.status,'checking');assert.equal(c.doc.querySelector('input[type=checkbox]'),null);await act(async()=>{resolveDecode();await settle();});assert.match(c.doc.body.textContent!,/远程正文图片无法在此显示/);assert.ok(c.doc.querySelector('input[type=checkbox]'));
}));
