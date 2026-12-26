import {createHash} from 'node:crypto';
import {constants,type BigIntStats} from 'node:fs';
import {lstat,open,readdir,realpath} from 'node:fs/promises';
import {basename,isAbsolute,join,resolve} from 'node:path';

/** The caller obtains every asset row, including archived rows, inside its DB snapshot. */
export type SourceSnapshotMediaAsset={id:string;storageKey:string;size:number;sha256:string;archived?:boolean};
export type SourceSnapshotMediaFileStart={storageKey:string;assetIds:string[];archivedAssetIds:string[];association:'referenced'|'unreferenced';requiresReview:boolean;size:number;expectedSha256:string|null};
export type SourceSnapshotMediaFile=Omit<SourceSnapshotMediaFileStart,'expectedSha256'>&{sha256:string;copyReceiptVerified:true};
export type SourceSnapshotMediaReceipt={size:number;sha256:string};
/** All files stay pending until the outer DB/archive coordinator commits its complete manifest. */
export type SourceSnapshotMediaSink={
  startFile(file:SourceSnapshotMediaFileStart):Promise<void>;
  writeChunk(bytes:Uint8Array):Promise<void>;
  /** Calculate this receipt from the bytes actually received/written, not from startFile metadata. */
  finishFile():Promise<SourceSnapshotMediaReceipt>;
  /** Idempotent: invalidate/clean only this capture's pending output, including earlier files. */
  abortCapture():Promise<void>;
};
export type SourceSnapshotMediaLimits={maxFileBytes:number;maxTotalBytes:number;maxFiles:number;maxAssetReferences:number;chunkBytes:number};
export const DEFAULT_SOURCE_SNAPSHOT_MEDIA_LIMITS:Readonly<SourceSnapshotMediaLimits>=Object.freeze({maxFileBytes:10*1024*1024,maxTotalBytes:512*1024*1024,maxFiles:100_000,maxAssetReferences:100_000,chunkBytes:64*1024});
type MediaStat=Pick<BigIntStats,'dev'|'ino'|'mode'|'nlink'|'size'|'mtimeNs'|'ctimeNs'|'isFile'|'isDirectory'|'isSymbolicLink'>;
export type SourceSnapshotMediaHandle={stat():Promise<MediaStat>;read(buffer:Buffer,offset:number,length:number,position:number):Promise<{bytesRead:number}>;close():Promise<void>};
/** Trusted adapter injection for controlled fixtures; production should use the default Node reader. */
export type SourceSnapshotMediaIO={lstat(path:string):Promise<MediaStat>;realpath(path:string):Promise<string>;readdir(path:string):Promise<string[]>;open(path:string,flags:number):Promise<SourceSnapshotMediaHandle>};
export const sourceSnapshotNodeMediaIO:SourceSnapshotMediaIO={
  lstat:path=>lstat(path,{bigint:true}),realpath,readdir,
  async open(path,flags){const handle=await open(path,flags);return {stat:()=>handle.stat({bigint:true}),read:(buffer,offset,length,position)=>handle.read(buffer,offset,length,position),close:()=>handle.close()};},
};
export type SourceSnapshotMediaManifest={
  version:1;kind:'reader-workbench-source-media';complete:true;cutoverFrozen:false;
  consistency:'asset-snapshot-and-stable-directory-inventory';integrity:'source-and-sink-receipt';
  assetReferences:number;archivedAssetReferences:number;referencedFiles:number;unreferencedFiles:number;fileCount:number;totalBytes:number;inventorySha256:string;files:SourceSnapshotMediaFile[];
};
type Stage='options'|'metadata'|'root'|'inventory'|'read'|'sink'|'finalize'|'cleanup';
type ErrorCode='media_invalid_options'|'media_invalid_metadata'|'media_metadata_collision'|'media_invalid_root'|'media_unknown_entry'|'media_invalid_file'|'media_file_missing'|'media_directory_changed'|'media_integrity_failed'|'media_sink_integrity_failed'|'media_limit_exceeded'|'media_cancelled'|'media_io_failed'|'media_sink_failed'|'media_cleanup_failed';
/** Fixed messages only: do not attach native errors, paths, metadata, credentials or row contents. */
export class SourceSnapshotMediaError extends Error{
  constructor(readonly code:ErrorCode,readonly stage:Stage){super('Source snapshot media capture failed: '+code);this.name='SourceSnapshotMediaError';}
}
const keyPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:png|jpg|webp|gif)$/;
const assetPattern=/^asset-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const shaPattern=/^[0-9a-f]{64}$/;
const fail=(code:ErrorCode,stage:Stage):never=>{throw new SourceSnapshotMediaError(code,stage);};
const missing=(error:unknown)=>(error as NodeJS.ErrnoException)?.code==='ENOENT';
const samePath=(a:string,b:string)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
const identity=(stat:MediaStat)=>[stat.dev,stat.ino,stat.mode,stat.nlink,stat.size,stat.mtimeNs,stat.ctimeNs].map(String).join(':');
const sha=(bytes:string)=>createHash('sha256').update(bytes).digest('hex');
function limitsFor(input:Partial<SourceSnapshotMediaLimits>|undefined):SourceSnapshotMediaLimits{
  if(input!==undefined&&(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!Object.hasOwn(DEFAULT_SOURCE_SNAPSHOT_MEDIA_LIMITS,key))))fail('media_invalid_options','options');
  const limits={...DEFAULT_SOURCE_SNAPSHOT_MEDIA_LIMITS,...input};
  const caps:SourceSnapshotMediaLimits={maxFileBytes:512*1024*1024,maxTotalBytes:8*1024*1024*1024,maxFiles:1_000_000,maxAssetReferences:1_000_000,chunkBytes:1024*1024};
  for(const key of Object.keys(limits) as (keyof SourceSnapshotMediaLimits)[])if(!Number.isSafeInteger(limits[key])||limits[key]<1||limits[key]>caps[key])fail('media_invalid_options','options');
  return limits;
}
function metadataFor(assets:readonly SourceSnapshotMediaAsset[],limits:SourceSnapshotMediaLimits){
  if(!Array.isArray(assets))fail('media_invalid_metadata','metadata');
  if(assets.length>limits.maxAssetReferences)fail('media_limit_exceeded','metadata');
  const keys=new Map<string,{size:number;sha256:string;assetIds:string[];archivedAssetIds:string[]}>(),ids=new Set<string>();
  for(const asset of assets){
    if(!asset||typeof asset!=='object'||typeof asset.id!=='string'||!assetPattern.test(asset.id)||typeof asset.storageKey!=='string'||!keyPattern.test(asset.storageKey)||basename(asset.storageKey)!==asset.storageKey||!Number.isSafeInteger(asset.size)||asset.size<1||typeof asset.sha256!=='string'||!shaPattern.test(asset.sha256)||(asset.archived!==undefined&&typeof asset.archived!=='boolean'))fail('media_invalid_metadata','metadata');
    if(asset.size>limits.maxFileBytes)fail('media_limit_exceeded','metadata');
    if(ids.has(asset.id))fail('media_metadata_collision','metadata');ids.add(asset.id);
    const existing=keys.get(asset.storageKey);
    if(existing&&(existing.size!==asset.size||existing.sha256!==asset.sha256))fail('media_metadata_collision','metadata');
    const value=existing||{size:asset.size,sha256:asset.sha256,assetIds:[],archivedAssetIds:[]};
    value.assetIds.push(asset.id);if(asset.archived)value.archivedAssetIds.push(asset.id);keys.set(asset.storageKey,value);
  }
  for(const value of keys.values()){value.assetIds.sort();value.archivedAssetIds.sort();}
  return keys;
}

/**
 * Capture only an explicitly approved, existing canonical flat media root. No env, DB, path creation
 * or source deletion occurs. A stable two-pass inventory is a point-in-time rehearsal boundary,
 * not an operational write freeze. Raw bytes are preserved; this is not a MIME/decoder replacement.
 * The caller must encrypt/stage its sink and independently validate its final sealed archive.
 */
export async function collectSourceSnapshotMedia(options:{approvedRoot:string;assets:readonly SourceSnapshotMediaAsset[];sink:SourceSnapshotMediaSink;signal?:AbortSignal;limits?:Partial<SourceSnapshotMediaLimits>;io?:Partial<SourceSnapshotMediaIO>}):Promise<SourceSnapshotMediaManifest>{
  let stage:Stage='options',successful=false;
  const sink=options?.sink,signal=options?.signal;
  const cancelled=()=>{if(signal?.aborted)fail('media_cancelled',stage);};
  try{
    if(!options||typeof options!=='object'||!sink||['startFile','writeChunk','finishFile','abortCapture'].some(key=>typeof sink[key as keyof SourceSnapshotMediaSink]!=='function'))fail('media_invalid_options',stage);
    cancelled();const limits=limitsFor(options.limits),io={...sourceSnapshotNodeMediaIO,...options.io};
    if(Object.values(io).some(value=>typeof value!=='function'))fail('media_invalid_options',stage);
    stage='metadata';const metadata=metadataFor(options.assets,limits),assetReferences=options.assets.length,archivedAssetReferences=options.assets.filter(asset=>asset.archived).length;
    stage='root';const approved=options.approvedRoot;
    if(typeof approved!=='string'||!approved||approved.includes('\0')||!isAbsolute(approved))fail('media_invalid_root',stage);
    const root=resolve(approved);let rootStat:MediaStat,canonical:string;
    try{rootStat=await io.lstat(root);canonical=await io.realpath(root);}catch(error){if(missing(error))fail('media_invalid_root',stage);throw error;}
    if(!rootStat.isDirectory()||rootStat.isSymbolicLink()||!samePath(root,canonical))fail('media_invalid_root',stage);
    const rootIdentity=identity(rootStat);
    async function checkRoot(){
      cancelled();let current:MediaStat;try{current=await io.lstat(root);}catch(error){if(missing(error))fail('media_directory_changed',stage);throw error;}
      if(!current.isDirectory()||current.isSymbolicLink()||!samePath(await io.realpath(root),canonical)||identity(current)!==rootIdentity)fail('media_directory_changed',stage);
    }
    async function names(){
      const entries=await io.readdir(root);
      if(!Array.isArray(entries)||entries.length>limits.maxFiles)fail('media_limit_exceeded',stage);
      if(entries.some(key=>typeof key!=='string'||!keyPattern.test(key)||basename(key)!==key)||new Set(entries).size!==entries.length)fail('media_unknown_entry',stage);
      return entries.sort();
    }
    stage='inventory';const initial=await names(),initialStats=new Map<string,MediaStat>();let totalBytes=0;
    for(const key of initial){
      cancelled();let stat:MediaStat;try{stat=await io.lstat(join(root,key));}catch(error){if(missing(error))fail('media_directory_changed',stage);throw error;}
      if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1n)fail('media_invalid_file',stage);
      if(stat.size<0n||stat.size>BigInt(limits.maxFileBytes))fail('media_limit_exceeded',stage);
      totalBytes+=Number(stat.size);if(totalBytes>limits.maxTotalBytes)fail('media_limit_exceeded',stage);
      initialStats.set(key,stat);
    }
    for(const key of metadata.keys())if(!initialStats.has(key))fail('media_file_missing',stage);
    await checkRoot();
    const files:SourceSnapshotMediaFile[]=[];
    for(const key of initial){
      stage='read';cancelled();await checkRoot();const path=join(root,key),original=initialStats.get(key)!;
      let current:MediaStat;try{current=await io.lstat(path);}catch(error){if(missing(error))fail('media_directory_changed',stage);throw error;}
      if(current.isSymbolicLink()||!current.isFile()||identity(current)!==identity(original)||!samePath(await io.realpath(path),path))fail('media_directory_changed',stage);
      const expected=metadata.get(key);
      if(expected&&expected.size!==Number(original.size))fail('media_integrity_failed',stage);
      const start:SourceSnapshotMediaFileStart={storageKey:key,assetIds:[...(expected?.assetIds||[])],archivedAssetIds:[...(expected?.archivedAssetIds||[])],association:expected?'referenced':'unreferenced',requiresReview:!expected,size:Number(original.size),expectedSha256:expected?.sha256||null};
      const handle=await io.open(path,constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW));let handleClosed=false;
      try{
        const opened=await handle.stat();if(!opened.isFile()||opened.nlink!==1n||identity(opened)!==identity(original))fail('media_directory_changed',stage);
        stage='sink';cancelled();await sink.startFile({...start,assetIds:[...start.assetIds],archivedAssetIds:[...start.archivedAssetIds]});cancelled();
        const digest=createHash('sha256'),buffer=Buffer.alloc(limits.chunkBytes);let size=0;
        for(;;){
          stage='read';cancelled();const {bytesRead}=await handle.read(buffer,0,buffer.length,size);
          if(!Number.isInteger(bytesRead)||bytesRead<0||bytesRead>buffer.length)fail('media_io_failed',stage);
          if(bytesRead===0)break;
          size+=bytesRead;if(size>Number(original.size)||size>limits.maxFileBytes)fail('media_directory_changed',stage);
          const chunk=Buffer.from(buffer.subarray(0,bytesRead));digest.update(chunk);
          stage='sink';await sink.writeChunk(chunk);cancelled();
        }
        stage='read';const endStat=await handle.stat();
        if(size!==Number(original.size)||identity(endStat)!==identity(original))fail('media_directory_changed',stage);
        const actualSha=digest.digest('hex');if(expected&&actualSha!==expected.sha256)fail('media_integrity_failed',stage);
        let pathStat:MediaStat;try{pathStat=await io.lstat(path);}catch(error){if(missing(error))fail('media_directory_changed',stage);throw error;}
        if(!pathStat.isFile()||pathStat.isSymbolicLink()||identity(pathStat)!==identity(original)||!samePath(await io.realpath(path),path))fail('media_directory_changed',stage);
        await handle.close();handleClosed=true;
        stage='sink';cancelled();const receipt=await sink.finishFile();cancelled();
        if(!receipt||!Number.isSafeInteger(receipt.size)||receipt.size!==size||typeof receipt.sha256!=='string'||!shaPattern.test(receipt.sha256)||receipt.sha256!==actualSha)fail('media_sink_integrity_failed',stage);
        const {expectedSha256:_,...entry}=start;files.push({...entry,sha256:actualSha,copyReceiptVerified:true});
      }finally{if(!handleClosed)await handle.close();}
    }
    stage='finalize';cancelled();await checkRoot();const final=await names();
    if(final.length!==initial.length||final.some((key,index)=>key!==initial[index]))fail('media_directory_changed',stage);
    for(const key of final){cancelled();let stat:MediaStat;try{stat=await io.lstat(join(root,key));}catch(error){if(missing(error))fail('media_directory_changed',stage);throw error;}
      if(!stat.isFile()||stat.isSymbolicLink()||identity(stat)!==identity(initialStats.get(key)!))fail('media_directory_changed',stage);}
    await checkRoot();cancelled();
    const manifest:SourceSnapshotMediaManifest={version:1,kind:'reader-workbench-source-media',complete:true,cutoverFrozen:false,consistency:'asset-snapshot-and-stable-directory-inventory',integrity:'source-and-sink-receipt',assetReferences,archivedAssetReferences,referencedFiles:files.filter(file=>file.association==='referenced').length,unreferencedFiles:files.filter(file=>file.association==='unreferenced').length,fileCount:files.length,totalBytes,inventorySha256:sha(JSON.stringify(files)),files};
    successful=true;return manifest;
  }catch(error){
    if(error instanceof SourceSnapshotMediaError)throw error;
    if(signal?.aborted)return fail('media_cancelled',stage);
    return fail(stage==='sink'?'media_sink_failed':'media_io_failed',stage);
  }finally{
    if(!successful&&sink&&typeof sink.abortCapture==='function'){
      try{await sink.abortCapture();}catch{fail('media_cleanup_failed','cleanup');}
    }
  }
}
