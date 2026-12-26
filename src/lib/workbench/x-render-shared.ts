import type {Conversion} from '../vendor/x-editor/types';

/** Derived PNGs are bound to the exact Markdown and ordered conversion nodes. */
export type XRenderAsset={id:string;sha256:string};
export type XRenderPart={nodeId:string;assets:XRenderAsset[]};
export type XRender={version:1;converterVersion:string;targetProfileVersion:string;bodySha256:string;parts:XRenderPart[]};
export const X_RENDER_MAX_NODES=50,X_RENDER_MAX_IMAGES=100,X_RENDER_MAX_PAGES=30,X_RENDER_MAX_BYTES=64*1024*1024;
const id=/^asset-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sha=/^[0-9a-f]{64}$/;
const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const keys=(value:Record<string,unknown>,allowed:string[])=>Object.keys(value).length===allowed.length&&allowed.every(key=>Object.prototype.hasOwnProperty.call(value,key));
/** No Node APIs: a browser may compute bodySha256 with WebCrypto and use the same parser. */
export function parseXRender(value:unknown,bodySha256:string,conversion:Conversion):XRender|undefined{
  const expected=conversion.nodes.filter(node=>node.kind==='render');
  if(!expected.length)return undefined;
  if(expected.length>X_RENDER_MAX_NODES)throw new Error('X 文章的代码块与表格过多，请拆分文稿。');
  if(object(value)&&typeof value.converterVersion==='string'&&typeof value.targetProfileVersion==='string'&&(value.converterVersion!==conversion.converterVersion||value.targetProfileVersion!==conversion.targetProfileVersion))throw new Error('X 派生图片转换版本已更新，请在创作中心重新生成并复核图片，再新建发布任务；原冻结任务保持不变。');
  if(!sha.test(bodySha256)||!object(value)||!keys(value,['version','converterVersion','targetProfileVersion','bodySha256','parts'])||value.version!==1||value.converterVersion!==conversion.converterVersion||value.targetProfileVersion!==conversion.targetProfileVersion||value.bodySha256!==bodySha256||!Array.isArray(value.parts)||value.parts.length!==expected.length)throw new Error('X 文章图片未生成、正文或平台转换版本已改变，或图片映射无效，请重新生成。');
  let total=0;const parts:XRenderPart[]=[];
  for(let i=0;i<expected.length;i++){
    const part=value.parts[i];if(!object(part)||!keys(part,['nodeId','assets'])||part.nodeId!==expected[i].id||!Array.isArray(part.assets)||part.assets.length<1||part.assets.length>X_RENDER_MAX_PAGES)throw new Error('X 文章图片顺序或分页无效，请重新生成。');
    const seen=new Set<string>(),assets:XRenderAsset[]=[];
    for(const asset of part.assets){if(!object(asset)||!keys(asset,['id','sha256'])||typeof asset.id!=='string'||!id.test(asset.id)||typeof asset.sha256!=='string'||!sha.test(asset.sha256)||seen.has(asset.id))throw new Error('X 文章图片标识、校验值或分页重复无效。');seen.add(asset.id);assets.push({id:asset.id,sha256:asset.sha256});if(++total>X_RENDER_MAX_IMAGES)throw new Error('X 文章生成图片过多，请拆分文稿。');}
    parts.push({nodeId:expected[i].id,assets});
  }
  return {version:1,converterVersion:conversion.converterVersion,targetProfileVersion:conversion.targetProfileVersion,bodySha256,parts};
}
