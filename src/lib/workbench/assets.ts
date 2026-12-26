import {constants} from 'node:fs';
import {lstat,mkdir,open,realpath,unlink,writeFile} from 'node:fs/promises';
import {basename,join,resolve,sep} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import sharp from 'sharp';
import {query} from '../db';
import {assertScope} from './auth';
import {WorkbenchError} from './errors';
import {createRecord,deleteRecord,listRecords} from './records';
import {ensureWorkbenchSchema} from './schema';
import type {Actor,RecordData,WBRecord} from './types';

export const MAX_ASSET_BYTES=10*1024*1024;
const MAX_IMAGE_PIXELS=40_000_000;
const mimeFormats:Record<string,string>={'image/png':'png','image/jpeg':'jpeg','image/webp':'webp','image/gif':'gif'};
const idPattern=/^asset-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const keyPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:png|jpg|webp|gif)$/;
type AssetPayload={buffer:Buffer;mime:string;name:string;size:number;recordId:string};
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
function validId(id:string){if(!idPattern.test(id))throw new WorkbenchError(400,'素材标识无效。','invalid_asset_id');}
function cleanName(value:string,mime:string){
  let decoded=value;try{decoded=decodeURIComponent(value);}catch{}
  const cleaned=decoded.replace(/[\u0000-\u001f\u007f/\\]/g,'_').trim().slice(0,180);
  return cleaned||'image.'+(mime==='image/jpeg'?'jpg':mimeFormats[mime]);
}
export function detectImageMime(buffer:Buffer):string|null{
  if(buffer.length>=24&&buffer.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))&&buffer.toString('ascii',12,16)==='IHDR')return 'image/png';
  if(buffer.length>=4&&buffer[0]===0xff&&buffer[1]===0xd8&&buffer[2]===0xff)return 'image/jpeg';
  if(buffer.length>=16&&buffer.toString('ascii',0,4)==='RIFF'&&buffer.toString('ascii',8,12)==='WEBP')return 'image/webp';
  if(buffer.length>=14&&['GIF87a','GIF89a'].includes(buffer.toString('ascii',0,6)))return 'image/gif';
  return null;
}
async function readUpload(req:Request):Promise<Buffer>{
  const declared=req.headers.get('content-length');
  if(declared!==null&&(!/^\d+$/.test(declared)||Number(declared)>MAX_ASSET_BYTES))throw new WorkbenchError(Number(declared)>MAX_ASSET_BYTES?413:400,'图片不能超过10MB。','asset_too_large');
  if(req.headers.get('content-encoding')&&!['identity'].includes(req.headers.get('content-encoding')!.toLowerCase()))throw new WorkbenchError(415,'上传需要原始图片字节。','invalid_asset_encoding');
  const reader=req.body?.getReader();if(!reader)throw new WorkbenchError(400,'请选择图片文件。','asset_empty');
  const chunks:Uint8Array[]=[];let size=0;
  try{
    for(;;){const {value,done}=await reader.read();if(done)break;size+=value.byteLength;if(size>MAX_ASSET_BYTES){await reader.cancel();throw new WorkbenchError(413,'图片不能超过10MB。','asset_too_large');}chunks.push(value);}
  }catch(error){if(error instanceof WorkbenchError)throw error;throw new WorkbenchError(400,'图片上传中断，请重试。','asset_read_failed');}
  finally{reader.releaseLock();}
  if(!size)throw new WorkbenchError(400,'图片文件为空。','asset_empty');
  return Buffer.concat(chunks,size);
}
async function inspectImage(buffer:Buffer,claimedMime:string){
  const actual=detectImageMime(buffer);
  if(!actual||!mimeFormats[claimedMime]||actual!==claimedMime)throw new WorkbenchError(415,'仅支持真实的 PNG、JPEG、WebP、GIF 图片，文件内容必须与 MIME 一致。','asset_type_mismatch');
  try{
    const image=sharp(buffer,{animated:true,limitInputPixels:MAX_IMAGE_PIXELS,failOn:'error'});
    const metadata=await image.metadata();
    const pages=metadata.pages||1,width=metadata.width||0,height=metadata.pageHeight||metadata.height||0;
    if(metadata.format!==mimeFormats[actual]||!width||!height||pages>100||width*height*pages>MAX_IMAGE_PIXELS)throw new Error('dimensions');
    // Decode all frames; accepting just a magic prefix or header would admit corrupt/polyglot input.
    await image.stats();
    return {mime:actual,width,height,pages};
  }catch{throw new WorkbenchError(415,'图片损坏、无法解码，或像素／帧数超过限制。','asset_decode_failed');}
}
async function mediaRoot(){
  const root=resolve(process.env.WB_MEDIA_DIR||join(process.cwd(),'var','media'));
  await mkdir(root,{recursive:true,mode:0o700});
  const info=await lstat(root);if(!info.isDirectory()||info.isSymbolicLink())throw new WorkbenchError(500,'素材存储目录不可用。','asset_storage_unavailable');
  return realpath(root);
}
export async function assetStoragePath(key:string):Promise<string>{
  if(!keyPattern.test(key)||basename(key)!==key)throw new WorkbenchError(400,'素材存储标识无效。','invalid_asset_path');
  const root=await mediaRoot(),file=resolve(root,key);
  if(!file.startsWith(root+sep))throw new WorkbenchError(400,'素材路径无效。','invalid_asset_path');
  return file;
}
export async function storeUploadedAsset(req:Request,actor:Actor):Promise<WBRecord>{
  assertScope(actor,'assets:write');
  const claimed=req.headers.get('content-type')?.split(';')[0].trim().toLowerCase()||'';
  if(!mimeFormats[claimed])throw new WorkbenchError(415,'请选择 PNG、JPEG、WebP 或 GIF 图片。','asset_type_unsupported');
  const bytes=await readUpload(req),image=await inspectImage(bytes,claimed),uuid=randomUUID(),id='asset-'+uuid;
  const key=uuid+'.'+(image.mime==='image/jpeg'?'jpg':mimeFormats[image.mime]),file=await assetStoragePath(key);
  const name=cleanName(req.headers.get('x-file-name')||'',image.mime);
  await writeFile(file,bytes,{flag:'wx',mode:0o600});
  try{return await createRecord('assets',{name,filename:name,mime:image.mime,size:bytes.length,width:image.width,height:image.height,pages:image.pages,
    sha256:hash(bytes),storageKey:key,url:'/api/workbench/assets/'+id,origin:'upload',status:'ready',platformMedia:{}},actor,{id});}
  catch(error){await unlink(file).catch(()=>{});throw error;}
}
export async function listAssets(actor:Actor){assertScope(actor,'assets:read');return listRecords('assets',actor,{limit:2000});}
async function loadStoredAsset(id:string):Promise<AssetPayload>{
  validId(id);await ensureWorkbenchSchema();
  // Archived originals remain available to existing private draft references; the library list excludes them.
  const found=await query<{data:RecordData}>('SELECT data FROM wb_records WHERE id=$1 AND kind=$2',[id,'assets']);
  const data=found.rows[0]?.data;if(!data)throw new WorkbenchError(404,'素材不存在。','asset_not_found');
  const key=typeof data.storageKey==='string'?data.storageKey:'',mime=typeof data.mime==='string'?data.mime:'';
  if(!mimeFormats[mime])throw new WorkbenchError(415,'素材格式不可读取。','asset_type_unsupported');
  const file=await assetStoragePath(key);
  let buffer:Buffer;
  try{
    const info=await lstat(file);if(!info.isFile()||info.isSymbolicLink())throw new WorkbenchError(400,'素材路径无效。','invalid_asset_path');
    const handle=await open(file,constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW));
    try{const stat=await handle.stat();if(!stat.isFile()||stat.size>MAX_ASSET_BYTES)throw new WorkbenchError(415,'素材文件无效。','asset_invalid_file');buffer=await handle.readFile();}finally{await handle.close();}
  }catch(error){if(error instanceof WorkbenchError)throw error;if((error as NodeJS.ErrnoException).code==='ENOENT')throw new WorkbenchError(404,'素材原文件暂不可用。','asset_file_missing');throw error;}
  if(buffer.length>MAX_ASSET_BYTES||detectImageMime(buffer)!==mime||typeof data.sha256!=='string'||hash(buffer)!==data.sha256)throw new WorkbenchError(415,'素材原文件校验失败。','asset_integrity_failed');
  return {buffer,mime,name:cleanName(typeof data.name==='string'?data.name:'',mime),size:buffer.length,recordId:id};
}
export async function readAsset(id:string,actor:Actor){assertScope(actor,'assets:read');return loadStoredAsset(id);}
export async function archiveAsset(id:string,revision:number,actor:Actor){validId(id);assertScope(actor,'assets:write');await deleteRecord('assets',id,revision,actor);}
/** Server internal only: the caller MUST authorize the publication and its owning project first. */
export async function loadAssetForPublication(id:string){const asset=await loadStoredAsset(id);return {buffer:asset.buffer,mime:asset.mime,name:asset.name};}
