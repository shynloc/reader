import {createHash} from 'node:crypto';
import {convert} from '../vendor/x-editor/convert';
import type {Conversion,ImageNode} from '../vendor/x-editor/types';
import {loadAssetForPublication} from './assets';
import {WorkbenchError} from './errors';
import {parseXRender,X_RENDER_MAX_BYTES,type XRender} from './x-render-shared';

const digest=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex');
export type CapturedXAsset={buffer:Buffer;mime:string;name:string};
export type ValidatedXRender={mapping:XRender|undefined;conversion:Conversion;assets:Map<string,CapturedXAsset>};
/** Capture verified bytes before any connector call; returned only to the server executor. */
export async function validateXRender(body:string,value:unknown):Promise<ValidatedXRender>{
  const conversion=convert(body);let mapping:XRender|undefined;
  const unsupported=conversion.issues.find(issue=>issue.code==='TABLE_NON_TEXT_UNSUPPORTED');if(unsupported)throw new WorkbenchError(409,unsupported.message,'x_render_unsupported_table');
  try{mapping=parseXRender(value,digest(body),conversion);}catch(error){throw new WorkbenchError(409,error instanceof Error?error.message:'X 文章派生图片无效。','x_render_invalid');}
  const assets=new Map<string,CapturedXAsset>();if(!mapping)return {mapping,conversion,assets};
  let bytes=0;
  for(const part of mapping.parts)for(const reference of part.assets){
    const asset=assets.get(reference.id)||await loadAssetForPublication(reference.id);bytes+=asset.buffer.length;
    if(asset.mime!=='image/png'||digest(asset.buffer)!==reference.sha256)throw new WorkbenchError(409,'X 文章派生图片内容或格式已变化，请重新生成。','x_render_asset_mismatch');
    if(bytes>X_RENDER_MAX_BYTES)throw new WorkbenchError(409,'X 文章派生图片总量超过64 MiB，请拆分文稿。','x_render_too_large');
    assets.set(reference.id,asset);
  }
  return {mapping,conversion,assets};
}
/** Convert each render node to ordered native X image nodes while preserving source positions. */
export function expandXRender(conversion:Conversion,mapping:XRender|undefined):Conversion{
  let index=0;
  const nodes=conversion.nodes.flatMap(node=>{
    if(node.kind!=='render')return [node];
    const part=mapping?.parts[index++];if(!part||part.nodeId!==node.id)throw new WorkbenchError(409,'X 文章派生图片不完整。','x_render_invalid');
    return part.assets.map((asset,page):ImageNode=>({kind:'image',id:`${node.id}-part-${page}`,path:'asset:'+asset.id,alt:node.renderKind==='table'?'表格图片':'代码图片',caption:'',line:node.line,from:node.from,to:node.to}));
  });
  return {...conversion,nodes};
}
