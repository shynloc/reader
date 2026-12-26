import {createHash} from 'node:crypto';
import {identifyPrivateAsset,wechatPrivateMedia as collectPrivateMedia,wechatAmbiguousMedia,type WechatMediaRef} from '../wechat-media-reference';
import {loadAssetForPublication} from './assets';
import {WorkbenchError} from './errors';
import {canonical} from './idempotency-canonical';
import type {CapturedXAsset} from './x-render-server';

export const privateAssetId=(reference:string)=>identifyPrivateAsset(reference,process.env.APP_URL);
export type WechatMediaEntry=WechatMediaRef&{sha256:string;mime:string};
export type WechatMediaGuard={version:'wechat-media-sha256-v1';assets:WechatMediaEntry[]};
type WechatInput={platform:string;cover?:string};
export const wechatPrivateMedia=(frozen:WechatInput,html:string)=>{
  if(wechatAmbiguousMedia(frozen,html,process.env.APP_URL).length)throw new WorkbenchError(409,'素材地址的来源无法确认为本工作台，请改用相对私有素材路径并重新准备。','wechat_media_origin_unverified');
  return collectPrivateMedia(frozen,html,process.env.APP_URL);
};
const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const same=(a:unknown,b:unknown)=>canonical(a)===canonical(b);
/** Capture each distinct asset ID once and bind all references to its actual bytes. */
export async function captureWechatMedia(frozen:WechatInput,html:string,expected?:unknown){
  const refs=wechatPrivateMedia(frozen,html);
  let guard:WechatMediaGuard|undefined;
  if(expected!==undefined){
    if(!expected||typeof expected!=='object'||Array.isArray(expected)||Object.keys(expected).sort().join(',')!=='assets,version')throw new WorkbenchError(409,'公众号素材冻结信息无效，请核验原任务并保存新修订。','wechat_media_guard_invalid');
    const value=expected as WechatMediaGuard;
    if(value.version!=='wechat-media-sha256-v1'||!Array.isArray(value.assets)||value.assets.length!==refs.length)throw new WorkbenchError(409,'公众号素材引用与冻结信息不一致，请核验原任务并保存新修订。','wechat_media_changed');
    for(const [index,item] of value.assets.entries())if(!item||typeof item!=='object'||Object.keys(item).sort().join(',')!=='id,kind,mime,reference,sha256'||!same({reference:item.reference,kind:item.kind,id:item.id},refs[index])||typeof item.mime!=='string'||!/^[a-f0-9]{64}$/.test(item.sha256))throw new WorkbenchError(409,'公众号素材冻结信息无效，请核验原任务并保存新修订。','wechat_media_guard_invalid');
    guard=value;
  }
  const byId=new Map<string,CapturedXAsset>(),captured=new Map<string,CapturedXAsset>();let bytes=0;
  for(const ref of refs){
    let image=byId.get(ref.id);if(!image){image=await loadAssetForPublication(ref.id);bytes+=image.buffer.length;if(bytes>64*1024*1024)throw new WorkbenchError(409,'本次公众号私有图片总量超过 64 MiB，请拆分文稿。','wechat_images_too_large');byId.set(ref.id,image);}captured.set(ref.reference,image);
  }
  const actual:WechatMediaGuard={version:'wechat-media-sha256-v1',assets:refs.map(ref=>{const image=byId.get(ref.id)!;return {...ref,sha256:digest(image.buffer),mime:image.mime};})};
  if(guard&&!same(actual,guard))throw new WorkbenchError(409,'公众号私有素材与准备时不一致；请先核验原任务和平台状态，回创作页保存新修订后重新准备。','wechat_media_changed');
  return {guard:actual,captured};
}
