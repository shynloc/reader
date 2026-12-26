import {createHash} from 'node:crypto';
import {convert} from '../vendor/x-editor/convert';
import {parseXRender,type XRender} from './x-render-shared';
import type {PortableXRender} from './portable-editor-shared';

const hash=(body:string)=>createHash('sha256').update(body,'utf8').digest('hex');
const fake=(index:number)=>'asset-00000000-0000-4000-8000-'+index.toString(16).padStart(12,'0');
function semantic(body:string){return convert(body).nodes.map(node=>{
  if(node.kind==='render')return {kind:node.kind,renderKind:node.renderKind,source:node.source,lang:node.lang||'',rows:node.rows||[]};
  if(node.kind==='image')return {kind:node.kind,alt:node.alt,caption:node.caption};
  if(node.kind==='text')return {kind:node.kind,type:node.type,text:node.text,spans:node.spans};
  if(node.kind==='post')return {kind:node.kind,postId:node.postId};return {kind:node.kind};
});}
function equivalent(before:string,after:string){if(JSON.stringify(semantic(before))!==JSON.stringify(semantic(after)))throw new Error('图片引用重写改变了 X 文稿节点，请重新生成后导出。');}
function renderNodes(body:string){return convert(body).nodes.filter(node=>node.kind==='render');}
/** Validate the portable mapping without trusting its archive paths as local IDs. */
export function validatePortableXRender(body:string,mapping:PortableXRender){
  let index=0;const shape={...mapping,parts:mapping.parts.map(part=>({nodeId:part.nodeId,assets:part.assets.map(asset=>({id:fake(++index),sha256:asset.sha256}))}))};
  if(!parseXRender(shape,hash(body),convert(body)))throw new Error('便携派生图片没有对应的代码或表格节点。');
}
export function makePortableXRender(body:string,portableBody:string,value:unknown,replacements:Record<string,string>):PortableXRender|undefined{
  const mapping=parseXRender(value,hash(body),convert(body));if(!mapping)return undefined;equivalent(body,portableBody);
  const nodes=renderNodes(portableBody),result:PortableXRender={...mapping,bodySha256:hash(portableBody),parts:mapping.parts.map((part,index)=>({nodeId:nodes[index].id,assets:part.assets.map(asset=>{const path=replacements[asset.id];if(!path||!path.endsWith('.png'))throw new Error('派生 PNG 缺失或未打包。');return {path,sha256:asset.sha256};})}))};
  validatePortableXRender(portableBody,result);return result;
}
export function rebindPortableXRender(portableBody:string,body:string,mapping:PortableXRender,resolve:(path:string,node:number,page:number)=>string):XRender{
  validatePortableXRender(portableBody,mapping);equivalent(portableBody,body);
  const nodes=renderNodes(body),next={...mapping,bodySha256:hash(body),parts:mapping.parts.map((part,node)=>({nodeId:nodes[node].id,assets:part.assets.map((asset,page)=>({id:resolve(asset.path,node,page),sha256:asset.sha256}))}))};
  const result=parseXRender(next,hash(body),convert(body));if(!result)throw new Error('X 派生图片没有对应代码或表格节点。');return result;
}
