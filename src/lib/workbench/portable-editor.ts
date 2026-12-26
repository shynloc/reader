import {zipSync,strToU8} from 'fflate';
import sharp from 'sharp';
import {z} from 'zod';
import {assertScope} from './auth';
import {getRecord} from './records';
import {readAsset} from './assets';
import {WorkbenchError} from './errors';
import {editorHash,editorImageReferences,editorUnsupportedPortableImages,rewriteEditorImages,MAX_EDITOR_FILE_BYTES,MAX_EDITOR_TEXT_BYTES,parseEditorImport} from './editor-import-parser';
import {canonicalSourceJSON,sourceContextText} from './source-baseline';
import {MAX_PORTABLE_TOTAL_BYTES,MAX_PORTABLE_METADATA_BYTES,portableEditorSchema,type PortableEditorMetadata,type PortableExportPreview,type PortableExportRequest} from './portable-editor-shared';
import type {Actor} from './types';
import {normalizeWechatTypography} from '../wechat-typography';
import {convert} from '../vendor/x-editor/convert';
import {parseXRender,type XRender} from './x-render-shared';
import {makePortableXRender} from './portable-x-render';
import {isNewWechatPortableTheme,wechatPortableThemeWarning} from './wechat-portable-compat';

const id=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/);
const inputSchema=z.object({projectId:id,variantId:id.optional(),revision:z.number().int().min(1),projectRevision:z.number().int().min(1).optional(),fingerprint:z.string().regex(/^[a-f0-9]{64}$/).optional()}).strict();
const text=(value:unknown)=>typeof value==='string'?value:'';
const taxonomy=(value:unknown)=>Array.isArray(value)?value:typeof value==='string'?value.split(/[,，]/).map(item=>item.trim()).filter(Boolean):[];
const assetPattern=/^asset-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function assetId(reference:string){
  if(assetPattern.test(reference))return reference;
  if(reference.startsWith('//')||!reference.startsWith('/api/workbench/assets/')&&!/^https?:\/\//i.test(reference))return null;
  try{const url=new URL(reference,'http://portable-reader.invalid');if(/^https?:\/\//i.test(reference)&&(!process.env.APP_URL||url.origin!==new URL(process.env.APP_URL).origin))return null;const match=/^\/api\/workbench\/assets\/(asset-[0-9a-f-]{36})$/.exec(url.pathname);return match&&assetPattern.test(match[1])?match[1]:null;}catch{return null;}
}
const platformName=(value:unknown)=>({x:'x_post',thread:'x_thread',xarticle:'x_article',blog:'wordpress'}[text(value)]||text(value));

async function plan(actor:Actor,input:PortableExportRequest){
  const parsed=inputSchema.safeParse(input);if(!parsed.success)throw new WorkbenchError(400,'请选择已保存的稿件与有效修订。','editor_export_invalid');
  const request=parsed.data,project=await getRecord('projects',request.projectId,actor),record=request.variantId?await getRecord('variants',request.variantId,actor):project;
  if(request.variantId&&record.data.projectId!==project.id)throw new WorkbenchError(409,'平台稿与来源项目不一致。','editor_export_project_mismatch');
  if(record.revision!==request.revision||request.projectRevision!==undefined&&project.revision!==request.projectRevision)throw new WorkbenchError(409,'稿件或资料已更新，请保存后重新预览。','editor_export_revision_changed');
  const body=text(record.data.body),context=sourceContextText(project.data.context),cover=text(record.data.cover||record.data.thumb_media_id),attachments=record.data.mediaAssets===undefined?[]:record.data.mediaAssets;
  const issues:PortableExportPreview['issues']=[],warnings=['只包含当前稿件和来源资料摘要，不包含完整历史库、账号连接或发布执行资格。'];
  if(request.variantId&&platformName(record.data.platform)==='wechat'&&isNewWechatPortableTheme(record.data.theme))warnings.push(wechatPortableThemeWarning);
  let xRender:XRender|undefined;
  if(platformName(record.data.platform)==='x_article'){
    const conversion=convert(body);if(conversion.nodes.some(node=>node.kind==='render')){
      if(record.data.xRender===undefined||record.data.xRender===null)warnings.push('X 长文代码和表格尚无派生图片；包保留 Markdown，导入后需要生成图片。');
      else try{xRender=parseXRender(record.data.xRender,editorHash(body),conversion);}catch{issues.push({code:'x_render_invalid',message:'X 派生图片映射与正文或转换版本不一致，请重新生成后导出。'});}
    }else if(record.data.xRender)warnings.push('正文已无代码或表格，旧派生图片不包含在便携包。');
  }
  let typography;try{typography=normalizeWechatTypography(record.data.typography);}catch{issues.push({code:'typography_invalid',message:'公众号排版参数无效，请在创作中心重置或修正后导出。'});}
  if(Buffer.byteLength(body,'utf8')>MAX_EDITOR_TEXT_BYTES)issues.push({code:'body_too_large',message:'当前正文超过便携包500KB上限。'});
  if((record.data.editorImport as any)?.requiresMaterials===true)issues.push({code:'materials_unreviewed',message:'当前稿件仍有迁入素材待补／待复核，请先补齐并完成已有素材复核。'});
  if(editorUnsupportedPortableImages(body)||editorUnsupportedPortableImages(context))issues.push({code:'unsupported_image_syntax',message:'包含 srcset、CSS 图片或私有图片普通链接；请改为 Markdown 图片或标准 img src，以便完整回读。'});
  if(!Array.isArray(attachments)||attachments.some(reference=>typeof reference!=='string'))issues.push({code:'unsupported_attachments',message:'附件表含未支持的引用格式，请在创作中心重新关联私有原图。'});
  const derived=xRender?.parts.flatMap(part=>part.assets)||[],expectedDerived=new Map<string,string>();for(const asset of derived){const prior=expectedDerived.get(asset.id);if(prior&&prior!==asset.sha256)issues.push({code:'x_render_invalid',message:'同一派生图片的校验值不一致。'});expectedDerived.set(asset.id,asset.sha256);}
  const references=[...new Set([...editorImageReferences(body),...editorImageReferences(context),...(cover?[cover]:[]),...(Array.isArray(attachments)?attachments.filter((ref):ref is string=>typeof ref==='string'):[]),...derived.map(asset=>asset.id)])];
  if(references.length>400)issues.push({code:'too_many_images',message:'单份便携包最多400个图片引用。'});
  const files:Record<string,Uint8Array>={},replacements:Record<string,string>={},assets:PortableEditorMetadata['assets']=[];
  let total=Buffer.byteLength(body,'utf8')+Buffer.byteLength(context,'utf8');
  if(references.length)assertScope(actor,'assets:read');
  const byId=new Map<string,string>(),byHash=new Map<string,string>();
  if(references.length<=400)for(const reference of references){
    const referenceId=assetId(reference);if(!referenceId){issues.push({code:'image_not_local',message:'存在外链、平台媒体编号或未关联原图的图片；请关联私有素材，导出不会联网下载。'});continue;}
    if(byId.has(referenceId)){replacements[reference]=byId.get(referenceId)!;continue;}
    try{
      const original=await readAsset(referenceId,actor),hash=editorHash(original.buffer),expected=expectedDerived.get(referenceId);
      if(expected&&(original.mime!=='image/png'||hash!==expected))throw new Error('derived_mismatch');
      if(byHash.has(hash)){replacements[reference]=byHash.get(hash)!;byId.set(referenceId,replacements[reference]);continue;}
      if(total+original.buffer.length>MAX_PORTABLE_TOTAL_BYTES){issues.push({code:'package_too_large',message:'原图与内容总量超过35MiB；请拆分文稿或缩小原图。'});continue;}
      const image=sharp(original.buffer,{animated:true,limitInputPixels:40000000,failOn:'error'}),metadata=await image.metadata(),width=metadata.width||0,height=metadata.pageHeight||metadata.height||0,pages=metadata.pages||1;
      if(!width||!height||pages>100||width*height*pages>40000000)throw new Error('image_dimensions');await image.stats();
      const extension={'image/png':'png','image/jpeg':'jpg','image/webp':'webp','image/gif':'gif'}[original.mime];if(!extension)throw new Error('image_mime');
      const path='images/img-'+hash+'.'+extension;files[path]=original.buffer;assets.push({id:'img-'+hash,path,name:original.name,mime:original.mime as PortableEditorMetadata['assets'][number]['mime'],sha256:hash,byteLength:original.buffer.length,width,height});
      replacements[reference]=path;byId.set(referenceId,path);byHash.set(hash,path);total+=original.buffer.length;
    }catch(error){if((error as WorkbenchError).status===403)throw error;issues.push({code:'original_unavailable',message:'一份引用原图已缺失、校验失败或无法解码，请先在素材库核对。'});}
  }
  const portableBody=rewriteEditorImages(body,replacements),portableContext=rewriteEditorImages(context,replacements);
  let portableXRender;try{if(xRender)portableXRender=makePortableXRender(body,portableBody,xRender,replacements);}catch(error){issues.push({code:'x_render_unavailable',message:error instanceof Error?error.message:'X 派生图片不可用。'});}
  if(portableXRender)warnings.push('X 长文派生 PNG 已包含；导入时会重新核对正文、节点及图片。');
  const candidate={version:portableXRender?2:1,identity:editorHash('reader-workbench:'+record.kind+':'+record.id),record:{kind:request.variantId?'variants':'projects',id:record.id,revision:record.revision,createdAt:record.createdAt,updatedAt:record.updatedAt},title:text(record.data.title),platform:request.variantId?platformName(record.data.platform):'source',bodySha256:editorHash(portableBody),fields:{theme:text(record.data.theme)||'editorial',summary:text(record.data.summary),slug:text(record.data.slug),tags:taxonomy(record.data.tags),categories:taxonomy(record.data.categories),cover:cover?replacements[cover]||'':'',coverAlt:text(record.data.coverAlt),mediaAssets:Array.isArray(attachments)?attachments.filter((ref):ref is string=>typeof ref==='string').map(ref=>replacements[ref]).filter(Boolean):[]},source:{projectId:project.id,projectRevision:project.revision,projectTitle:text(project.data.title),context:portableContext,sourceDate:typeof project.data.sourceDate==='string'?project.data.sourceDate:null,baselineFingerprint:typeof (record.data.sourceBaseline as any)?.fingerprint==='string'?(record.data.sourceBaseline as any).fingerprint:null,origin:text(project.data.origin)},assets,historyIncluded:false,executionAuthorityIncluded:false,...(portableXRender?{xRender:portableXRender}:{})};
  if(typography)Object.assign(candidate.fields,{typography});
  const metadata=portableEditorSchema.safeParse(candidate);
  if(!metadata.success)issues.push({code:'metadata_invalid',message:'稿件平台字段或来源资料超过便携格式限制，请检查标题、资料长度和字段。'});
  const encoded=JSON.stringify(candidate);if(Buffer.byteLength(encoded,'utf8')>MAX_PORTABLE_METADATA_BYTES)issues.push({code:'metadata_too_large',message:'来源资料和平台元数据超过150KB，请精简资料后重新导出。'});
  total=Object.values(files).reduce((sum,bytes)=>sum+bytes.length,0)+Buffer.byteLength(portableBody,'utf8')+Buffer.byteLength(encoded,'utf8');
  if(total>MAX_PORTABLE_TOTAL_BYTES)issues.push({code:'package_too_large',message:'原图、正文和元数据总量超过35MiB。'});
  const fingerprint=editorHash(canonicalSourceJSON(candidate));
  const preview:PortableExportPreview={canExport:issues.length===0,fingerprint,title:text(record.data.title),platform:String(candidate.platform),recordId:record.id,revision:record.revision,sourceProjectId:project.id,sourceProjectRevision:project.revision,images:assets.map(asset=>({name:asset.name,mime:asset.mime,bytes:asset.byteLength,sha256:asset.sha256})),totalBytes:total,issues,warnings};
  const [latestRecord,latestProject]=await Promise.all([getRecord(request.variantId?'variants':'projects',record.id,actor),getRecord('projects',project.id,actor)]);
  if(latestRecord.revision!==record.revision||latestProject.revision!==project.revision)throw new WorkbenchError(409,'预览期间稿件或资料已变化，请重新保存并预览。','editor_export_revision_changed');
  return {preview,metadata:metadata.success?metadata.data:null,files,body:portableBody};
}
export async function previewEditorExport(actor:Actor,input:PortableExportRequest){return (await plan(actor,input)).preview;}
export async function exportEditorBundle(actor:Actor,input:PortableExportRequest){
  if(!input?.fingerprint)throw new WorkbenchError(409,'请先预览并确认同一版本的便携包。','editor_export_preview_required');
  const prepared=await plan(actor,input);if(input.fingerprint!==prepared.preview.fingerprint)throw new WorkbenchError(409,'稿件、资料或原图在预览后已变化，请重新预览。','editor_export_preview_changed');
  if(!prepared.preview.canExport||!prepared.metadata)throw new WorkbenchError(409,'便携包仍有待补原图或字段问题，请先处理。','editor_export_incomplete',{issues:prepared.preview.issues});
  const files={...prepared.files,'article.md':strToU8(prepared.body),'layout.acks.json':strToU8(JSON.stringify({version:3,themeId:prepared.metadata.fields.theme,overrides:{},updatedAt:prepared.metadata.record.updatedAt,readerWorkbench:prepared.metadata}))};
  const bytes=zipSync(files,{level:0,mtime:new Date('2020-01-01T00:00:00Z')});if(bytes.length>MAX_EDITOR_FILE_BYTES)throw new WorkbenchError(413,'便携包超过现有导入器40MiB上限。','editor_export_too_large');
  const name=(prepared.preview.title||'文稿').replace(/[\\/:*?"<>|\u0000-\u001f]/g,'-').slice(0,100)+'.reader.zip';
  // Every generated package must already be accepted by the same bounded native import parser.
  parseEditorImport({fileName:name,bytes});return {bytes,fileName:name,preview:prepared.preview};
}
