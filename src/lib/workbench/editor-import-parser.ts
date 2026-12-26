import {createHash} from 'node:crypto';
import {unzipSync} from 'fflate';
import {unified} from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import {assertArticle} from '../vendor/x-editor/validate';
import {canonicalSourceJSON} from './source-baseline';
import {MAX_PORTABLE_METADATA_BYTES,portableEditorSchema} from './portable-editor-shared';
import {validatePortableXRender} from './portable-x-render';
import {isNewWechatPortableTheme,wechatPortableThemeWarning} from './wechat-portable-compat';

export const MAX_EDITOR_FILE_BYTES=40*1024*1024,MAX_EDITOR_EXPANDED_BYTES=80*1024*1024,MAX_EDITOR_TEXT_BYTES=500000;
export type EditorImportFile={fileName:string;bytes:Uint8Array};
export type EditorImportAsset={id:string;name:string;mime:string;sha256:string;bytes?:Uint8Array;path?:string;kind?:string;width?:number;height?:number;alt?:string;caption?:string};
export type ParsedEditorImport={format:'x-json'|'xas-zip'|'wechat-json'|'wechat-zip';source:'x-editor'|'wechat-editor'|'reader-workbench';sourceDocumentId:string|null;identity:string;fingerprint:string;title:string;body:string;platform:'x_article'|'wechat'|'x_post'|'x_thread'|'wordpress'|'manual'|'source';sourceRevision:number|null;createdAt:string|null;updatedAt:string|null;metadata:Record<string,unknown>;assets:EditorImportAsset[];coverId:string;archived:boolean;warnings:string[]};
export const editorHash=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex');
const text=(value:unknown)=>typeof value==='string'?value:'';
const object=(value:unknown):value is Record<string,any>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const json=(bytes:Uint8Array,name:string)=>{if(bytes.length>12*1024*1024)throw new Error(name+' 元数据超过12MB。');try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes).replace(/^\uFEFF/,''));}catch{throw new Error(name+' 不是有效的明文 UTF-8 JSON。');}};
const time=(value:unknown)=>typeof value==='string'&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():null;
function safeData(value:unknown,depth=0):void{if(depth>20)throw new Error('导出元数据嵌套过深。');if(!value||typeof value!=='object')return;for(const [key,child]of Object.entries(value)){if(/^(?:__proto__|constructor|prototype|api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|session|password|authorization|cookie|credentials?|ciphertext|encrypted|encryptedContent|private[_-]?key)$/i.test(key))throw new Error('此文件包含凭据、密文或非文稿字段；请从原编辑器导出明文文章包。');safeData(child,depth+1);}}
function safePath(path:string){if(!path||path.length>500||path.includes('\\')||path.startsWith('/')||/^[a-z]:/i.test(path)||/[\u0000-\u001f]/.test(path)||path.split('/').some(part=>!part||part==='.'||part==='..'))throw new Error('原生包包含无效或越界路径。');return path;}
function archive(bytes:Uint8Array){
  const names=new Set<string>();let count=0,total=0;
  try{const files=unzipSync(bytes,{filter(file){if(++count>512)throw new Error('原生包不能超过512个条目。');if(file.name.endsWith('/')){safePath(file.name.slice(0,-1));return false;}safePath(file.name);if(names.has(file.name))throw new Error('原生包有重复路径。');names.add(file.name);total+=file.originalSize;if(total>MAX_EDITOR_EXPANDED_BYTES||file.originalSize>MAX_EDITOR_EXPANDED_BYTES||file.originalSize>Math.max(file.size,1)*200)throw new Error('原生包展开大小或压缩比超过限制。');return true;}});if(Object.values(files).reduce((sum,value)=>sum+value.length,0)>MAX_EDITOR_EXPANDED_BYTES)throw new Error('原生包展开后过大。');return files;}catch(error){throw new Error(error instanceof Error?error.message:'ZIP 无法读取，可能为加密包或不支持的压缩格式。');}
}
const parser=unified().use(remarkParse).use(remarkGfm);
/** Rewrite only actual image nodes, never code examples containing asset: markers. */
export function rewriteEditorImages(body:string,replacements:Record<string,string>){
  const root=parser.parse(body) as any,definitions=new Map<string,any>(),edits:{from:number;to:number;text:string}[]=[];
  for(const node of root.children||[])if(node.type==='definition')definitions.set(node.identifier,node);
  const visit=(node:any)=>{const ref=node.type==='imageReference'?definitions.get(node.identifier):node;if((node.type==='image'||node.type==='imageReference')&&ref?.url&&replacements[ref.url]&&node.position){const alt=text(node.alt).replace(/[\\\[\]]/g,'\\$&'),title=text(node.title||ref.title).replace(/[\\"]/g,'\\$&');edits.push({from:node.position.start.offset,to:node.position.end.offset,text:`![${alt}](${replacements[ref.url]}${title?' "'+title+'"':''})`});}if(node.type==='html'&&node.position){const next=text(node.value).replace(/(<img\b[^>]*\ssrc\s*=\s*)(["'])([^"']+)\2/gi,(_all,start,quote,url)=>replacements[url]?start+quote+replacements[url]+quote:_all);if(next!==node.value)edits.push({from:node.position.start.offset,to:node.position.end.offset,text:next});}for(const child of node.children||[])visit(child);};visit(root);
  let output=body;for(const edit of edits.sort((a,b)=>b.from-a.from))output=output.slice(0,edit.from)+edit.text+output.slice(edit.to);return output;
}
export function editorImageReferences(body:string){const root=parser.parse(body) as any,definitions=new Map<string,string>(),references=new Set<string>();for(const node of root.children||[])if(node.type==='definition')definitions.set(node.identifier,node.url);const visit=(node:any)=>{if(node.type==='image')references.add(node.url);if(node.type==='imageReference'&&definitions.has(node.identifier))references.add(definitions.get(node.identifier)!);if(node.type==='html')for(const match of text(node.value).matchAll(/<img\b[^>]*\ssrc\s*=\s*["']([^"']+)["']/gi))references.add(match[1]);for(const child of node.children||[])visit(child);};visit(root);return [...references];}
/** Unsupported rendered resource forms must be reported, while code/prose examples remain untouched. */
export function editorUnsupportedPortableImages(body:string){
  let unsupported=false;const root=parser.parse(body) as any,definitions=new Map<string,string>();for(const node of root.children||[])if(node.type==='definition')definitions.set(node.identifier,node.url);
  const visit=(node:any)=>{if(node.type==='html'){const html=text(node.value);if(/(?:\bsrcset\s*=|<source\b|<(?:svg|video|audio|iframe|object|embed)\b|\burl\s*\(|\bhref\s*=\s*["'][^"']*\/api\/workbench\/assets\/)/i.test(html))unsupported=true;for(const tag of html.matchAll(/<img\b[^>]*>/gi))if(!/\ssrc\s*=\s*(["'])[^"']+\1/i.test(tag[0]))unsupported=true;}
    // Marked (the preview renderer) accepts some unquoted HTML that remark treats as text.
    // Inspect only original text-node spans, so escaped text and code nodes remain literal.
    if(node.type==='text'&&node.position){const raw=body.slice(node.position.start.offset,node.position.end.offset);if(/(^|[^\\])<(?:img|source|svg|video|audio|iframe|object|embed)\b/i.test(raw))unsupported=true;}
    const link=node.type==='link'?node.url:node.type==='linkReference'?definitions.get(node.identifier):null;if(link&&/\/api\/workbench\/assets\//i.test(text(link)))unsupported=true;for(const child of node.children||[])visit(child);};visit(root);return unsupported;
}
function xDocument(value:unknown,files?:Record<string,Uint8Array>):Omit<ParsedEditorImport,'fingerprint'>{
  safeData(value);const wrapper=object(value)&&object(value.article)?value:null,article=wrapper?wrapper.article:value;assertArticle(article);
  const assets:EditorImportAsset[]=article.assets.map(asset=>({id:asset.id,name:asset.filename,mime:asset.mime,sha256:asset.sha256,kind:asset.kind,width:asset.width,height:asset.height,alt:asset.alt,caption:asset.caption}));
  const warnings=['源格式只含导出当前修订，不含 IndexedDB 历史快照链；不会伪造历史版本。'];let manifest:Record<string,any>|undefined;
  if(files){
    for(const name of Object.keys(files))if(!/^(?:manifest\.json|article\.json|article\.md|conversion\.json|validation\.json|assets\/(?:original|derived)\/[a-f0-9]{64}\.(?:png|jpg|webp))$/.test(name))throw new Error('不是受支持的 X 原生包文件：'+name);
    manifest=json(files['manifest.json'],'manifest.json');safeData(manifest);if(!manifest||manifest.formatVersion!=='1.0.0'||!Array.isArray(manifest.files)||!object(manifest.assetPaths))throw new Error('X 原生包 manifest 格式或版本不受支持。');
    if(manifest.documentId!==article.id||manifest.revision!==article.revision)throw new Error('X 包的文稿 ID 或修订与 manifest 不一致。');
    const declared=new Set<string>();for(const file of manifest.files){if(!object(file)||typeof file.path!=='string'||declared.has(file.path)||!files[file.path])throw new Error('X manifest 重复声明或缺少文件。');declared.add(file.path);if(files[file.path].length!==file.byteLength||editorHash(files[file.path])!==file.sha256)throw new Error('X 原生包完整性校验失败：'+file.path);}
    for(const name of ['article.json','article.md','conversion.json','validation.json'])if(!declared.has(name))throw new Error('X 原生包缺少 '+name);if(Object.keys(files).some(name=>name!=='manifest.json'&&!declared.has(name)))throw new Error('X 原生包存在未声明文件。');
    const hash=editorHash(JSON.stringify({title:article.title,body:article.body,coverId:article.coverId??null,assets:article.assets.map(asset=>[asset.id,asset.sha256,asset.alt,asset.caption])}));if(hash!==manifest.sourceHash)throw new Error('X 文稿 sourceHash 不一致。');
    for(const asset of assets){const path=manifest.assetPaths[asset.id],metadata=article.assets.find(item=>item.id===asset.id)!;if(typeof path!=='string'||!files[path])throw new Error('X 包缺少图片文件：'+asset.name);if(files[path].length!==metadata.byteLength||editorHash(files[path])!==asset.sha256)throw new Error('X 图片校验失败：'+asset.name);asset.path=path;asset.bytes=files[path];}
    if(manifest.recovery)warnings.push('这是原编辑器抢救包；只有实际包含的文件可恢复，缺失素材会列入报告。');
  }
  return {format:files?'xas-zip':'x-json',source:'x-editor',sourceDocumentId:article.id,identity:article.id,title:article.title,body:article.body,platform:'x_article',sourceRevision:article.revision,createdAt:time(article.createdAt),updatedAt:time(article.updatedAt),assets,coverId:article.coverId||'',archived:article.archived===true||!!article.deletedAt,metadata:{schemaVersion:article.schemaVersion,lastExportRevision:article.lastExportRevision??null,lastExportAt:article.lastExportAt??null,cloudRevision:wrapper?.cloudRevision??null,serverUpdatedAt:time(wrapper?.serverUpdatedAt),sourceDeletedAt:article.deletedAt||null,assetMetadata:article.assets.map(asset=>({...asset})),...(manifest?{package:{formatVersion:manifest.formatVersion,appVersion:manifest.appVersion||null,converterVersion:manifest.converterVersion||null,targetProfileVersion:manifest.targetProfileVersion||null,createdAt:time(manifest.createdAt),recovery:manifest.recovery===true,recoveryWarnings:Array.isArray(manifest.recoveryWarnings)?manifest.recoveryWarnings:[]}}:{})},warnings};
}
function dataImage(value:string){const match=/^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i.exec(value);if(!match)throw new Error('公众号图片仅支持 Base64 PNG、JPEG、WebP、GIF。');const encoded=match[2].replace(/\s/g,''),bytes=Buffer.from(encoded,'base64');if(bytes.toString('base64')!==encoded.replace(/=+$/,'')+'='.repeat((4-encoded.replace(/=+$/,'').length%4)%4))throw new Error('公众号图片 Base64 无效。');return {bytes,mime:'image/'+(match[1].toLowerCase()==='jpg'?'jpeg':match[1].toLowerCase())};}
function wechatDocument(value:unknown,files?:Record<string,Uint8Array>):Omit<ParsedEditorImport,'fingerprint'>{
  if(!object(value)||value.version!==3||typeof value.source!=='string')throw new Error('公众号需要实际 version:3、source 正文的 .acks.json 或原生 ZIP。');safeData(value);
  const assets:EditorImportAsset[]=[];if(value.assets!==undefined&&!object(value.assets))throw new Error('公众号 assets 图片表无效。');
  for(const [id,asset]of Object.entries(value.assets||{})){if(!/^img-[a-z0-9-]+$/i.test(id)||!object(asset)||typeof asset.data!=='string')throw new Error('公众号图片资源标识无效。');const image=dataImage(asset.data);assets.push({id,name:text(asset.name)||id,mime:image.mime,sha256:editorHash(image.bytes),bytes:image.bytes});}
  if(files)for(const [path,bytes]of Object.entries(files)){if(!/^(?:article\.md|layout\.acks\.json|images\/img-[a-z0-9-]+\.(?:png|jpe?g|webp|gif))$/i.test(path))throw new Error('不是受支持的公众号原生包文件：'+path);if(path.startsWith('images/')){const ext=path.split('.').at(-1)!.toLowerCase(),id=path.split('/').at(-1)!.replace(/\.[^.]+$/,'');assets.push({id,name:path.split('/').at(-1)!,mime:'image/'+(ext==='jpg'?'jpeg':ext),sha256:editorHash(bytes),bytes,path});}}
  if(new Set(assets.map(asset=>asset.id)).size!==assets.length)throw new Error('公众号原生包出现重复图片 ID。');
  const metadata:Record<string,unknown>={version:3,themeId:text(value.themeId),recipeId:text(value.recipeId),themeSnapshot:value.themeSnapshot??null,themeSnapshotBeforeUpgrade:value.themeSnapshotBeforeUpgrade??null,overrides:value.overrides??{},sourceSaveRevision:text(value.saveRevision)||null};
  if(value.readerWorkbench!==undefined){
    if(!files)throw new Error('Reader 便携元数据需要包含原图的完整 ZIP。');
    if(Buffer.byteLength(JSON.stringify(value.readerWorkbench),'utf8')>MAX_PORTABLE_METADATA_BYTES)throw new Error('Reader 便携元数据超过150KB。');
    const result=portableEditorSchema.safeParse(value.readerWorkbench);if(!result.success)throw new Error('Reader 便携元数据字段或版本无效。');const portable=result.data;
    if(editorHash(value.source)!==portable.bodySha256||portable.assets.length!==assets.length)throw new Error('Reader 便携正文或图片清单校验失败。');
    for(const declared of portable.assets){const found=assets.find(asset=>asset.id===declared.id&&asset.path===declared.path);if(!found?.bytes||found.sha256!==declared.sha256||found.bytes.length!==declared.byteLength||found.mime!==declared.mime||declared.id!=='img-'+declared.sha256)throw new Error('Reader 便携原图完整性校验失败。');Object.assign(found,{name:declared.name,width:declared.width,height:declared.height});}
    if(portable.version===2){
      validatePortableXRender(value.source,portable.xRender);
      for(const part of portable.xRender.parts)for(const image of part.assets){const declared=portable.assets.find(asset=>asset.path===image.path);if(!declared||declared.mime!=='image/png'||declared.sha256!==image.sha256||image.path!=='images/img-'+image.sha256+'.png')throw new Error('Reader 派生 PNG 清单或校验值无效。');}
    }
    const refs=[...editorImageReferences(value.source),...editorImageReferences(portable.source.context),portable.fields.cover,...portable.fields.mediaAssets].filter(Boolean);if(refs.some(ref=>!portable.assets.some(asset=>asset.path===ref))||editorUnsupportedPortableImages(value.source)||editorUnsupportedPortableImages(portable.source.context))throw new Error('Reader 正文、资料、封面或附件含未打包／不支持的图片引用。');
    metadata.readerWorkbench=portable;
    return {format:'wechat-zip',source:'reader-workbench',sourceDocumentId:portable.record.id,identity:portable.identity,title:portable.title,body:value.source,platform:portable.platform,sourceRevision:portable.record.revision,createdAt:portable.record.createdAt,updatedAt:portable.record.updatedAt,assets,coverId:portable.assets.find(asset=>asset.path===portable.fields.cover)?.id||'',archived:false,metadata,warnings:['Reader 当前稿件与实际原图便携包；不是完整项目历史、原编辑器历史柜或主题库。','来源项目／平台稿 ID 与修订仅供溯源，不覆盖原对象，不恢复账号连接或发布执行资格。',...(portable.platform==='wechat'&&isNewWechatPortableTheme(portable.fields.theme)?[wechatPortableThemeWarning]:[])]};
  }
  const stable:Record<string,string>={};for(const asset of assets){stable['asset:'+asset.id]='editor-image:'+asset.sha256;if(asset.path)stable[asset.path]='editor-image:'+asset.sha256;}
  const identity=editorHash(canonicalSourceJSON({source:rewriteEditorImages(value.source,stable),themeId:metadata.themeId,recipeId:metadata.recipeId,themeSnapshot:metadata.themeSnapshot,overrides:metadata.overrides})),heading=/^#\s+(.+)$/m.exec(value.source)?.[1],title=(heading||'未命名公众号文章').replace(/[*_`~<>]/g,'').trim().slice(0,1000);
  return {format:files?'wechat-zip':'wechat-json',source:'wechat-editor',sourceDocumentId:null,identity,title,body:value.source,platform:'wechat',sourceRevision:null,createdAt:null,updatedAt:time(value.updatedAt),assets,coverId:'',archived:false,metadata,warnings:['公众号原生导出不含文章柜文稿 ID；相同正文、图片和排版元数据用内容指纹去重，改变正文的另一次导出会建立独立项目。','version:3 是文档格式版本，不能当作第3次修订；浏览器历史库未包含在本包。','原公众号主题与排版元数据将保留供参考，Reader 使用自己的编辑排版，不能声称原主题像素级复原。']};
}
export function parseEditorImport(input:EditorImportFile):ParsedEditorImport{
  if(!input||typeof input.fileName!=='string'||!(input.bytes instanceof Uint8Array)||!input.bytes.length)throw new Error('请选择编辑器的真实明文导出文件。');if(input.bytes.length>MAX_EDITOR_FILE_BYTES)throw new Error('原生导出文件不能超过40MB。');
  let parsed:Omit<ParsedEditorImport,'fingerprint'>;
  if(/\.zip$/i.test(input.fileName)||input.bytes[0]===0x50&&input.bytes[1]===0x4b){const files=archive(input.bytes);if(files['manifest.json']){if(!files['article.json'])throw new Error('X 原生包缺少 article.json。');parsed=xDocument(json(files['article.json'],'article.json'),files);}else if(files['article.md']&&files['layout.acks.json']){const layout=json(files['layout.acks.json'],'layout.acks.json');if(!object(layout)||layout.version!==undefined&&layout.version!==3)throw new Error('公众号排版元数据格式或版本无效。');parsed=wechatDocument({...layout,version:3,source:new TextDecoder('utf-8',{fatal:true}).decode(files['article.md']),assets:{}},files);}else throw new Error('ZIP 不符合 X .xas.zip 或公众号 article.md + layout.acks.json 原生格式。');}
  else{const value=json(input.bytes,input.fileName);safeData(value);parsed=object(value)&&(value.schemaVersion==='1.0.0'||object(value.article))?xDocument(value):wechatDocument(value);}
  if(Buffer.byteLength(parsed.body,'utf8')>MAX_EDITOR_TEXT_BYTES)throw new Error('此迁入入口单篇正文上限500KB；请保留原包并拆分文稿。');if(parsed.assets.length>400)throw new Error('单篇迁入最多400个图片资源。');
  if(editorImageReferences(parsed.body).some(reference=>/^data:/i.test(reference)))throw new Error('正文仍含内嵌图片数据；请在原编辑器归入图片资源后重新导出完整包，避免把原图字节写入正文记录。');
  return {...parsed,fingerprint:editorHash(input.bytes)};
}
