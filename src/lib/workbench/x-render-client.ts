import {sha256,type Conversion,type RenderNode,type RenderedPart} from '../vendor/x-editor/types';
import {parseXRender,X_RENDER_MAX_BYTES,X_RENDER_MAX_IMAGES,X_RENDER_MAX_NODES,type XRender,type XRenderAsset} from './x-render-shared';

/** Generate every page before uploading. Guard around awaits to avoid binding a stale draft. */
export async function generateXRender(body:string,conversion:Conversion,render:(node:RenderNode)=>Promise<RenderedPart[]>,upload:(part:RenderedPart,sha:string)=>Promise<XRenderAsset>,guard:()=>void):Promise<XRender>{
  const nodes=conversion.nodes.filter((node):node is RenderNode=>node.kind==='render');
  const unsupported=conversion.issues.find(issue=>issue.code==='TABLE_NON_TEXT_UNSUPPORTED');if(unsupported)throw new Error(unsupported.message);
  if(!nodes.length)throw new Error('当前 X 长文没有需要生成图片的代码块或表格。');
  if(nodes.length>X_RENDER_MAX_NODES)throw new Error('代码块与表格过多，请拆分文稿。');
  guard();const bodySha256=await sha256(body);guard();
  const generated:Array<{node:RenderNode;parts:RenderedPart[]}>=[];let count=0,bytes=0;
  for(const node of nodes){const parts=await render(node);guard();if(!parts.length||parts.length>20)throw new Error('单个代码块或表格的图片分页数量无效。');for(const part of parts){if(part.blob.type!=='image/png'||part.blob.size<1||part.blob.size>10*1024*1024)throw new Error('生成的 PNG 无效或超过单张 10 MiB 限制。');if(++count>X_RENDER_MAX_IMAGES||(bytes+=part.blob.size)>X_RENDER_MAX_BYTES)throw new Error('生成图片超过总数量或 64 MiB 限制，请拆分文稿。');}generated.push({node,parts});}
  const parts:XRender['parts']=[];for(const group of generated){const assets:XRenderAsset[]=[];for(const part of group.parts){guard();const digest=await sha256(part.blob);guard();const saved=await upload(part,digest);guard();if(saved.sha256!==digest)throw new Error('保存的图片校验值不一致，请重新生成。');assets.push(saved);}parts.push({nodeId:group.node.id,assets});}
  guard();return parseXRender({version:1,converterVersion:conversion.converterVersion,targetProfileVersion:conversion.targetProfileVersion,bodySha256,parts},bodySha256,conversion)!;
}
