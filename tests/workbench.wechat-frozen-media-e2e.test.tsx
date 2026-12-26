import {paintWechatPreview} from './helpers/wechat-preview-dom';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes,webcrypto} from 'node:crypto';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import {createRequire} from 'node:module';
import sharp from 'sharp';
import {setupOwner,requireActor} from '../src/lib/workbench/auth';
import {createRecord,updateRecord} from '../src/lib/workbench/records';
import {storeUploadedAsset} from '../src/lib/workbench/assets';
import {preparePublicationBatch} from '../src/lib/workbench/publication-batches';
import {GET as assetGET} from '../src/app/api/workbench/assets/[id]/route';
import {WechatFrozenPreview,type FrozenRow,type WechatReviewStatus} from '../src/components/workbench/WechatFrozenPreview';

const requireModule=createRequire(import.meta.url),origin='http://127.0.0.1:4177';
mkdirSync(join(process.cwd(),'var'),{recursive:true});
process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wechat-media-preview-db-'));
process.env.WB_MEDIA_DIR=mkdtempSync(join(process.cwd(),'var','wechat-media-preview-files-'));
process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');Object.assign(process.env,{NODE_ENV:'test',APP_URL:origin});

test('batch review captures actual owner-authorized asset bytes and blocks a later replacement',async()=>{
 const setup=await setupOwner(new Request(origin+'/api/workbench/auth/setup',{method:'POST',headers:{origin}}),{email:'media-preview@example.test',name:'Fixture',password:'Only fixture password 2026!'}),cookie=setup.cookie.split(';')[0];
 const owner=await requireActor(new Request(origin+'/api/workbench/bootstrap',{headers:{cookie}}));
 const upload=async(color:string)=>{const bytes=await sharp({create:{width:2,height:2,channels:3,background:color}}).png().toBuffer();return storeUploadedAsset(new Request(origin+'/api/workbench/assets',{method:'POST',headers:{'Content-Type':'image/png','x-file-name':'fixture.png'},body:new Uint8Array(bytes)}),owner);};
 const first=await upload('#ff4400'),second=await upload('#0044ff'),connector=await createRecord('connectors',{name:'Fixture',transport:'http',baseUrl:'http://127.0.0.1:18080'},owner),account=await createRecord('accounts',{name:'Fixture WeChat',platform:'wechat',connectorId:connector.id},owner),project=await createRecord('projects',{title:'Fixture project'},owner),variant=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'Fixture',body:`![正文](/api/workbench/assets/${first.id})`,cover:'asset:'+first.id},owner);
 const batch=(await preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'private-media-e2e',rows:[{variantId:variant.id,revision:variant.revision,accountId:account.id,action:'draft'}]})).batch,row=batch.rows[0] as FrozenRow;
 assert.equal((row.wechatMediaGuard as any).assets.length,2);
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:origin}),old={window:globalThis.window,document:globalThis.document,navigator:globalThis.navigator,fetch:globalThis.fetch,crypto:globalThis.crypto,React:(globalThis as any).React};
 for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,crypto:webcrypto,React}))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
 (globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;const requests:Array<{id:string;owner:string}>=[],statuses:WechatReviewStatus[]=[];
 globalThis.fetch=async(input,init={})=>{const target=new URL(String(input),origin);assert.equal(target.origin,origin);const match=/^\/api\/workbench\/assets\/(asset-[0-9a-f-]+)$/.exec(target.pathname);assert.ok(match,'unexpected network request');const headers=new Headers(init.headers);requests.push({id:match[1],owner:headers.get('X-Workbench-Expected-Owner')||''});headers.set('cookie',cookie);return assetGET(new Request(target,{headers}),{params:Promise.resolve({id:match[1]})});};
 const {createRoot}=requireModule('react-dom/client'),root=createRoot(dom.window.document.getElementById('root')!);const onStatus=(_row:FrozenRow,status:WechatReviewStatus)=>statuses.push(status);
 const settle=async()=>{for(let i=0;i<20&&!['verified','invalid'].includes(statuses.at(-1)||'');i++)await act(async()=>{await new Promise(resolve=>setTimeout(resolve,50));});if(dom.window.document.querySelector('iframe'))await act(async()=>{paintWechatPreview(dom.window.document,dom.window as unknown as Window);await new Promise(resolve=>setTimeout(resolve,10));});};
 try{
  const wrong=await assetGET(new Request(origin+'/api/workbench/assets/'+first.id,{headers:{cookie,'X-Workbench-Expected-Owner':'wrong-owner'}}),{params:Promise.resolve({id:first.id})});assert.equal(wrong.status,409);
  await act(async()=>root.render(<WechatFrozenPreview key="first" row={row} ownerId={owner.id} onStatus={onStatus}/>));await settle();assert.equal(statuses.at(-1),'verified');assert.deepEqual(requests,[{id:first.id,owner:owner.id}]);assert.match(dom.window.document.body.textContent!,/已核验 2 个私有素材引用/);assert.match(dom.window.document.querySelector<HTMLIFrameElement>('iframe')!.srcdoc,/src="blob:/);
  await updateRecord('assets',first.id,{storageKey:second.data.storageKey,sha256:second.data.sha256,mime:second.data.mime},first.revision,owner);statuses.length=0;
  await act(async()=>root.render(<WechatFrozenPreview key="after-replacement" row={row} ownerId={owner.id} onStatus={onStatus}/>));await settle();assert.equal(statuses.at(-1),'invalid');assert.match(dom.window.document.body.textContent!,/私有素材无法读取、已变化/);assert.equal(dom.window.document.querySelector('iframe'),null);
 }finally{await act(async()=>root.unmount());dom.window.close();for(const [key,value] of Object.entries(old))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;}
});
