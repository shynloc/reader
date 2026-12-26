import {wechatPrivateMedia,type WechatMediaRef} from '@/lib/wechat-media-reference';

type FrozenAsset=WechatMediaRef&{sha256:string;mime:string};
type FrozenGuard={version:'wechat-media-sha256-v1';assets:FrozenAsset[]};
const maxImage=10*1024*1024,maxTotal=64*1024*1024;
const validMime=new Set(['image/png','image/jpeg','image/webp','image/gif']);
const sameRef=(left:WechatMediaRef,right:WechatMediaRef)=>left.reference===right.reference&&left.kind===right.kind&&left.id===right.id;

async function readBounded(response:Response,signal:AbortSignal):Promise<ArrayBuffer>{
 const announced=Number(response.headers.get('content-length'));
 if(Number.isFinite(announced)&&announced>maxImage)throw Error('素材过大');
 if(!response.body)throw Error('素材不可读取');
 const reader=response.body.getReader(),parts:Uint8Array[]=[];let size=0;
 try{for(;;){if(signal.aborted)throw Error('已取消');const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>maxImage){await reader.cancel();throw Error('素材过大');}parts.push(value);}}finally{reader.releaseLock();}
 if(!size)throw Error('素材为空');const buffer=new ArrayBuffer(size),bytes=new Uint8Array(buffer);let offset=0;for(const part of parts){bytes.set(part,offset);offset+=part.length;}return buffer;
}

/** Validate the frozen references and capture the exact bytes used by this preview. */
export async function captureWechatPreviewMedia(input:{cover:string;html:string;guard:unknown;ownerId:string;signal:AbortSignal}){
 const origin=window.location.origin,refs=wechatPrivateMedia({platform:'wechat',cover:input.cover},input.html,origin);
 const value=input.guard as FrozenGuard;
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!=='assets,version'||value.version!=='wechat-media-sha256-v1'||!Array.isArray(value.assets)||value.assets.length!==refs.length)throw Error('素材冻结清单无效');
 for(const [i,asset] of value.assets.entries()){
  if(!asset||typeof asset!=='object'||Array.isArray(asset)||Object.keys(asset).sort().join(',')!=='id,kind,mime,reference,sha256'||!sameRef(asset,refs[i])||!validMime.has(asset.mime)||!/^[a-f0-9]{64}$/.test(asset.sha256))throw Error('素材冻结信息无效');
 }
 const captured=new Map<string,{bytes:ArrayBuffer;mime:string;hash:string}>();let total=0;
 for(const asset of value.assets){
  let item=captured.get(asset.id);
  if(!item){
   const response=await fetch('/api/workbench/assets/'+encodeURIComponent(asset.id),{cache:'no-store',credentials:'same-origin',redirect:'error',headers:{'X-Workbench-Expected-Owner':input.ownerId},signal:input.signal});
   if(!response.ok)throw Error('素材无法读取');const mime=(response.headers.get('content-type')||'').split(';')[0].trim().toLowerCase();
   const bytes=await readBounded(response,input.signal);total+=bytes.byteLength;if(total>maxTotal)throw Error('素材总量过大');
   const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),byte=>byte.toString(16).padStart(2,'0')).join('');item={bytes,mime,hash};captured.set(asset.id,item);
  }
  if(item.hash!==asset.sha256||item.mime!==asset.mime)throw Error('素材已变化');
 }
 if(input.signal.aborted)throw Error('已取消');
 const urls=new Map<string,string>(),created:string[]=[];
 try{
  for(const [id,item] of captured){const url=URL.createObjectURL(new Blob([item.bytes],{type:item.mime}));urls.set(id,url);created.push(url);}
  const document=new window.DOMParser().parseFromString(input.html,'text/html');
  for(const image of Array.from(document.querySelectorAll('img'))){const reference=image.getAttribute('src');const entry=value.assets.find(asset=>asset.kind==='content'&&asset.reference===reference);if(entry)image.setAttribute('src',urls.get(entry.id)!);}
  const cover=value.assets.find(asset=>asset.kind==='thumb'&&asset.reference===input.cover);
  return {html:document.body.innerHTML,coverURL:cover?urls.get(cover.id):undefined,urls:created,refs};
 }catch(error){for(const url of created)URL.revokeObjectURL(url);throw error;}
}

export function privateWechatPreviewRefs(cover:string,html:string){return wechatPrivateMedia({platform:'wechat',cover},html,window.location.origin);}
