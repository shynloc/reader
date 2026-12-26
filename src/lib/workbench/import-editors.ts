import sharp from 'sharp';
import {query} from '../db';
import {requireOwner} from './auth';
import {WorkbenchError} from './errors';
import {ensureWorkbenchSchema} from './schema';
import {createRecord,validateRecordData} from './records';
import {detectImageMime,loadAssetForPublication,MAX_ASSET_BYTES,storeUploadedAsset} from './assets';
import {createSourceBaseline} from './source-baseline';
import {editorHash,editorImageReferences,MAX_EDITOR_FILE_BYTES,parseEditorImport,rewriteEditorImages,type EditorImportAsset,type EditorImportFile} from './editor-import-parser';
import type {Actor,RecordData,WBRecord} from './types';
import type {PortableEditorMetadata} from './portable-editor-shared';
import {rebindPortableXRender} from './portable-x-render';

type AssetPlan={sourceId:string;sourcePath:string|null;name:string;mime:string;sha256:string;status:'existing'|'would-import'|'imported'|'missing';targetId:string|null;url:string|null;reason:string|null};
const text=(value:unknown)=>typeof value==='string'?value:'';
const bytes=(value:unknown)=>Buffer.byteLength(JSON.stringify(value),'utf8');
async function inspect(asset:EditorImportAsset){
  if(!asset.bytes)return;if(asset.bytes.length>MAX_ASSET_BYTES)return;
  const buffer=Buffer.from(asset.bytes);if(detectImageMime(buffer)!==asset.mime)throw new WorkbenchError(415,'导出图片内容与 MIME 不符：'+asset.name,'editor_asset_invalid');
  try{const image=sharp(buffer,{animated:true,limitInputPixels:40000000,failOn:'error'}),metadata=await image.metadata(),height=metadata.pageHeight||metadata.height||0,width=metadata.width||0,pages=metadata.pages||1;if(!width||!height||pages>100||width*height*pages>40000000||asset.width&&asset.width!==width||asset.height&&asset.height!==height)throw new Error('dimensions');await image.stats();}catch{throw new WorkbenchError(415,'导出图片损坏或尺寸声明不一致：'+asset.name,'editor_asset_invalid');}
}
async function existingRecord(id:string){return (await query<{id:string;kind:string;data:RecordData;revision:number;deleted_at:Date|null;created_at:Date;updated_at:Date}>('SELECT id,kind,data,revision,deleted_at,created_at,updated_at FROM wb_records WHERE id=$1',[id])).rows[0];}
/** Raw-body adapter for POST editor-import. Caller authenticates before reading this bounded file. */
export async function readEditorImportFile(req:Request):Promise<EditorImportFile>{
  const declared=Number(req.headers.get('content-length')||0);if(!Number.isFinite(declared)||declared<0||declared>MAX_EDITOR_FILE_BYTES)throw new WorkbenchError(413,'导出文件不能超过40MB。','editor_import_too_large');
  if(req.headers.get('content-encoding')&&!['identity'].includes(req.headers.get('content-encoding')!.toLowerCase()))throw new WorkbenchError(415,'迁入需要原始文件字节。','editor_import_encoding');
  let fileName=req.headers.get('x-file-name')||'';try{fileName=decodeURIComponent(fileName);}catch{}if(!fileName||fileName.length>250||/[\u0000-\u001f]/.test(fileName))throw new WorkbenchError(400,'请提供导出文件名。','editor_import_name');
  const reader=req.body?.getReader();if(!reader)throw new WorkbenchError(400,'请选择导出文件。','editor_import_empty');let size=0;const chunks:Uint8Array[]=[];try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>MAX_EDITOR_FILE_BYTES){await reader.cancel();throw new WorkbenchError(413,'导出文件不能超过40MB。','editor_import_too_large');}chunks.push(value);}}finally{reader.releaseLock();}if(!size)throw new WorkbenchError(400,'导出文件为空。','editor_import_empty');return {fileName,bytes:Buffer.concat(chunks,size)};
}

/** Import explicit readable export bytes only. No remote account reads, credential extraction or publication. */
async function importOne(actor:Actor,input:EditorImportFile,options:{dryRun?:boolean;fingerprint?:string}={}){
  requireOwner(actor);let parsed;try{parsed=parseEditorImport(input);}catch(error){throw new WorkbenchError(400,error instanceof Error?error.message:'不支持的编辑器导出格式。','editor_import_invalid');}
  if(options.fingerprint&&options.fingerprint!==parsed.fingerprint)throw new WorkbenchError(409,'文件已变化，请重新预览后确认。','editor_import_changed');
  if(!options.dryRun&&!options.fingerprint)throw new WorkbenchError(409,'请先预览原包，再使用预览返回的文件指纹确认迁入。','editor_import_preview_required');
  await ensureWorkbenchSchema();const suffix=editorHash(parsed.source+':'+parsed.identity).slice(0,40),projectId='editor-import-project-'+suffix,variantId='editor-import-variant-'+suffix,hasVariant=parsed.platform!=='source';
  const project=await existingRecord(projectId),variant=hasVariant?await existingRecord(variantId):undefined,skip=!!project&&(!!project.deleted_at||project.revision>1||!!variant||!hasVariant);
  if(project&&(project.kind!=='projects'||!project.data.editorImport)||variant&&(variant.kind!=='variants'||!variant.data.editorImport))throw new WorkbenchError(409,'同一来源标识已被其他业务记录占用，未覆盖。','editor_import_identity_conflict');
  const report={dryRun:!!options.dryRun,fingerprint:parsed.fingerprint,source:{format:parsed.format,editor:parsed.source,documentId:parsed.sourceDocumentId,identityMethod:parsed.sourceDocumentId?'source-document-id':'content-fingerprint',sourceRevision:parsed.sourceRevision,createdAt:parsed.createdAt,updatedAt:parsed.updatedAt,fullHistoryIncluded:false},title:parsed.title,bodyPreview:parsed.body.slice(0,1800),project:{id:projectId,action:project?'existing-preserved':options.dryRun?'would-create':'created',visible:!project?.deleted_at},variant:{id:variantId,action:!hasVariant?'source-only':variant?'existing-preserved':skip?'not-added':options.dryRun?'would-create':'created',visible:hasVariant&&!variant?.deleted_at},counts:{projects:project?0:1,variants:!hasVariant||variant||skip?0:1,assets:0,skippedProjects:project?1:0,skippedVariants:variant?1:0,missingAssets:0},assets:[] as AssetPlan[],missingReferences:[] as string[],warnings:[...parsed.warnings],message:''};
  if(project&&project.data.editorImport&&typeof project.data.editorImport==='object'&&(project.data.editorImport as RecordData).source!==parsed.source)throw new WorkbenchError(409,'导入来源标识与已有项目冲突。','editor_import_identity_conflict');
  if(skip){report.warnings.push(project?.deleted_at?'此前导入的项目已移除，本次不会恢复。':'同一来源项目已存在，当前正文、资料和平台版本均保留；新的导出修订不会覆盖 Owner 编辑。');report.message='已有项目保持现状，未重复迁入私有文稿或原图。';return report;}
  // Validate all supplied original images before the first content/file write.
  for(const asset of parsed.assets)await inspect(asset);
  const replacements:Record<string,string>={},bySource=new Map(parsed.assets.map(asset=>[asset.id,asset])),reusable=new Map<string,{id:string;url:string}>(),plannedHashes=new Set<string>();
  for(const asset of parsed.assets){
    let found=reusable.get(asset.sha256);
    if(!found){const candidates=(await query<{id:string;data:RecordData}>('SELECT id,data FROM wb_records WHERE kind=$1 AND data->>\'sha256\'=$2 ORDER BY deleted_at NULLS FIRST,updated_at DESC LIMIT 10',['assets',asset.sha256])).rows;
      for(const candidate of candidates)if(candidate.data.mime===asset.mime){try{const original=await loadAssetForPublication(candidate.id);if(editorHash(original.buffer)===asset.sha256){found={id:candidate.id,url:'/api/workbench/assets/'+candidate.id};break;}}catch{/* A stale metadata row is not proof that its original bytes exist. */}}
    }
    const plan:AssetPlan={sourceId:asset.id,sourcePath:asset.path||null,name:asset.name,mime:asset.mime,sha256:asset.sha256,status:found?'existing':asset.bytes&&asset.bytes.length<=MAX_ASSET_BYTES?'would-import':'missing',targetId:found?.id||null,url:found?.url||null,reason:!found&&!asset.bytes?'源 JSON 只有图片元数据，没有原图字节。':!found&&asset.bytes&&asset.bytes.length>MAX_ASSET_BYTES?'原图超过Reader单张10MB限制，请另行缩小后补充。':null};
    if(found)reusable.set(asset.sha256,found);report.assets.push(plan);if(plan.status==='missing')report.counts.missingAssets++;else if(!found&&!plannedHashes.has(asset.sha256)){report.counts.assets++;plannedHashes.add(asset.sha256);}
    const previewURL=found?.url||'/api/workbench/assets/asset-00000000-0000-4000-8000-000000000000';if(plan.status!=='missing'){replacements['asset:'+asset.id]=previewURL;if(asset.path)replacements[asset.path]=previewURL;}
  }
  for(const ref of editorImageReferences(parsed.body))if(!/^https?:\/\//i.test(ref)&&!replacements[ref])report.missingReferences.push(ref);
  if(parsed.coverId&&!report.assets.some(asset=>asset.sourceId===parsed.coverId&&asset.status!=='missing'))report.missingReferences.push('封面：'+parsed.coverId);
  report.missingReferences=[...new Set(report.missingReferences)];if(report.missingReferences.length)report.warnings.push('存在待补正文图片或封面；对应原引用保留，必须在创作中心补充素材后检查平台稿件。');
  const external=editorImageReferences(parsed.body).filter(ref=>/^https?:\/\//i.test(ref));if(external.length)report.warnings.push(`保留 ${external.length} 个外链图片引用，未下载或冒充已迁入的原图。`);
  const portable=parsed.source==='reader-workbench'?parsed.metadata.readerWorkbench as PortableEditorMetadata:undefined;
  const originalAssetCount=report.assets.length,clones:Array<{node:number;page:number;source:EditorImportAsset;plan:AssetPlan}>=[];
  if(portable?.version===2)for(const [node,part] of portable.xRender.parts.entries()){
    const seen=new Set<string>();for(const [page,ref] of part.assets.entries()){
      if(!seen.has(ref.path)){seen.add(ref.path);continue;}
      const source=parsed.assets.find(asset=>asset.path===ref.path);if(!source?.bytes)throw new WorkbenchError(400,'重复派生页缺少 PNG 原图。','editor_asset_invalid');
      const plan:AssetPlan={sourceId:source.id+'#'+node+':'+page,sourcePath:ref.path,name:source.name,mime:source.mime,sha256:source.sha256,status:'would-import',targetId:null,url:null,reason:'同一节点重复图片需独立素材 ID 以保留分页顺序。'};
      clones.push({node,page,source,plan});report.assets.push(plan);report.counts.assets++;
    }
  }
  if(portable?.version===2)report.warnings.push('Reader 便携包包含 X 代码及表格派生 PNG；迁入后需人工核对图片与正文是否一致，再解除素材复核标记。包内哈希校验不证明图片内容真实对应正文。');
  const build=(urls:Record<string,string>,actualDerived=false)=>{
    const body=rewriteEditorImages(parsed.body,urls),assetMap=report.assets.map(asset=>({...asset})),editorImport={source:parsed.source,format:parsed.format,sourceDocumentId:parsed.sourceDocumentId,identity:parsed.identity,sourceRevision:parsed.sourceRevision,sourceCreatedAt:parsed.createdAt,sourceUpdatedAt:parsed.updatedAt,sourceArchived:parsed.archived,sourceFingerprint:parsed.fingerprint,fullHistoryIncluded:false,metadata:parsed.metadata,assetMap,missingReferences:report.missingReferences,requiresMaterials:!!report.missingReferences.length||report.counts.missingAssets>0||portable?.version===2,...(portable?.version===2?{derivedReviewRequired:true}:{})};
    const context={editorImport:{...editorImport,assetMap:assetMap.map(({name,mime,sourceId,url,reason})=>({name,mime,sourceId,url,reason}))},importNote:'来自用户明确提供的明文编辑器导出。原修订与排版仅作来源资料；当前Reader正文和平台版本独立保存。'};
    const projectData:RecordData={title:parsed.title||'未命名导入文稿',body,context,status:parsed.archived?'archived':'draft',origin:'editor-import',sourceDate:parsed.updatedAt,editorImport,accountIds:[],articleIds:[],history:[]};
    const cover=parsed.coverId?urls['asset:'+parsed.coverId]||'':'';
    const variantData:RecordData={projectId,platform:parsed.platform,title:projectData.title,body,status:'draft',theme:'editorial',cover,summary:'',accountId:null,history:[],editorImport,sourceDate:parsed.updatedAt,origin:'editor-import'};
    if(parsed.source==='reader-workbench'){
      const portable=parsed.metadata.readerWorkbench as PortableEditorMetadata,fields=portable.fields;
      projectData.context=rewriteEditorImages(portable.source.context,urls);projectData.portableSource={record:portable.record,source:portable.source};
      if(fields.typography)projectData.typography=fields.typography;
      Object.assign(variantData,{theme:fields.theme,summary:fields.summary,slug:fields.slug,tags:fields.tags,categories:fields.categories,coverAlt:fields.coverAlt,mediaAssets:fields.mediaAssets.map(reference=>urls[reference]).filter(Boolean),...(fields.typography?{typography:fields.typography}:{}),portableSource:{record:portable.record,source:portable.source}});
      if(portable.version===2){let fakeIndex=0;try{variantData.xRender=rebindPortableXRender(parsed.body,body,portable.xRender,(path,node,page)=>{
        if(!actualDerived)return 'asset-00000000-0000-4000-8000-'+(++fakeIndex).toString(16).padStart(12,'0');
        const clone=clones.find(item=>item.node===node&&item.page===page),original=report.assets.slice(0,originalAssetCount).find(item=>item.sourcePath===path),target=clone?.plan.targetId||original?.targetId;if(!target)throw new Error('导入后的派生 PNG 缺失。');return target;
      });}catch(error){throw new WorkbenchError(400,error instanceof Error?error.message:'派生图片与正文不一致。','editor_x_render_invalid');}}
    }
    if(bytes(parsed.metadata)>150000)throw new WorkbenchError(413,'原排版元数据超过150KB，请保留原包并精简自定义主题。','editor_metadata_too_large');validateRecordData('projects',projectData);validateRecordData('variants',variantData);return {projectData,variantData};
  };
  const initial=build(replacements);initial.variantData.sourceBaseline=await createSourceBaseline({id:projectId,revision:project?.revision||1,data:project?.data||initial.projectData},'established');validateRecordData('variants',initial.variantData);
  if(!options.dryRun){
    for(const plan of report.assets.slice(0,originalAssetCount)){if(plan.status!=='would-import')continue;const asset=bySource.get(plan.sourceId)!;const duplicate=reusable.get(asset.sha256);let saved:WBRecord|undefined;if(duplicate){plan.status='existing';plan.targetId=duplicate.id;plan.url=duplicate.url;}else{saved=await storeUploadedAsset(new Request('http://reader-import.internal/assets',{method:'POST',headers:{'content-type':asset.mime,'x-file-name':encodeURIComponent(asset.name)},body:Buffer.from(asset.bytes!)}),actor);plan.status='imported';plan.targetId=saved.id;plan.url=text(saved.data.url);reusable.set(asset.sha256,{id:saved.id,url:plan.url});}replacements['asset:'+asset.id]=plan.url!;if(asset.path)replacements[asset.path]=plan.url!;}
    for(const clone of clones){const saved=await storeUploadedAsset(new Request('http://reader-import.internal/assets',{method:'POST',headers:{'content-type':clone.source.mime,'x-file-name':encodeURIComponent(clone.source.name)},body:Buffer.from(clone.source.bytes!)}),actor);if(saved.data.sha256!==clone.source.sha256)throw new WorkbenchError(409,'重复派生 PNG 校验失败。','editor_asset_invalid');clone.plan.status='imported';clone.plan.targetId=saved.id;clone.plan.url=text(saved.data.url);}
    const {projectData,variantData}=build(replacements,true);let target:WBRecord;
    if(project)target={id:project.id,kind:'projects',data:project.data,revision:project.revision,createdAt:new Date(project.created_at).toISOString(),updatedAt:new Date(project.updated_at).toISOString(),secretsConfigured:[]};else{try{target=await createRecord('projects',projectData,actor,{id:projectId,idempotencyKey:projectId});}catch(error){if(!(error instanceof WorkbenchError)||!['record_exists','idempotency_conflict'].includes(error.code))throw error;report.project.action='existing-preserved';report.counts.projects=0;report.counts.skippedProjects=1;report.variant.action='not-added';report.counts.variants=0;report.warnings.push('另一导入已建立项目，本次未追加或覆盖其版本。');report.message='同源项目已存在，保留已有内容。';return report;}}
    variantData.sourceBaseline=await createSourceBaseline(target,'established');validateRecordData('variants',variantData);
    if(hasVariant&&!variant)try{await createRecord('variants',variantData,actor,{id:variantId,idempotencyKey:variantId});}catch(error){if(!(error instanceof WorkbenchError)||!['record_exists','idempotency_conflict'].includes(error.code))throw error;report.variant.action='existing-preserved';report.counts.variants=0;report.counts.skippedVariants=1;}
  }
  report.message=(options.dryRun?'预览：':'已迁入：')+`新增 ${report.counts.projects} 个项目、${report.counts.variants} 个平台草稿、${report.counts.assets} 份图片素材；待补 ${report.counts.missingAssets} 份图片与 ${report.missingReferences.length} 个引用。未创建任何平台发布任务。`;return report;
}
const flights=new Map<string,Promise<Awaited<ReturnType<typeof importOne>>>>();
/** Coalesce retries of the same confirmed file in this process; deterministic record IDs also guard database races. */
export async function importEditorBundle(actor:Actor,input:EditorImportFile,options:{dryRun?:boolean;fingerprint?:string}={}){
  requireOwner(actor);if(options.dryRun)return importOne(actor,input,options);
  if(!input||!(input.bytes instanceof Uint8Array)||!input.bytes.length||input.bytes.length>MAX_EDITOR_FILE_BYTES)return importOne(actor,input,options);
  const fingerprint=editorHash(input.bytes);if(!options.fingerprint||options.fingerprint!==fingerprint)return importOne(actor,input,options);
  const key=actor.id+':'+fingerprint,existing=flights.get(key);if(existing)return existing;
  const operation=importOne(actor,input,options).finally(()=>{if(flights.get(key)===operation)flights.delete(key);});flights.set(key,operation);return operation;
}
