import {constants,type BigIntStats} from 'node:fs';
import {lstat,link,mkdir,open,readdir,realpath,rmdir,unlink} from 'node:fs/promises';
import {createHash,createHmac,randomUUID,timingSafeEqual} from 'node:crypto';
import {tmpdir} from 'node:os';
import {basename,dirname,isAbsolute,join,parse,relative,resolve,sep} from 'node:path';
import {withTransaction} from '../db';
import {requireOwner} from './auth';
import {WorkbenchError} from './errors';
import {captureSourceSnapshot,SourceSnapshotError,type SourceSnapshotDatabase,type SourceSnapshotManifest,type SourceSnapshotQuery} from './source-snapshot';
import {collectSourceSnapshotMedia,SourceSnapshotMediaError,type SourceSnapshotMediaAsset,type SourceSnapshotMediaManifest} from './source-snapshot-media';
import {createSourceSnapshotArchiveWriter,verifySourceSnapshotArchive,SourceSnapshotArchiveError,type SourceSnapshotArchiveSummary} from './source-snapshot-archive';
import type {Actor} from './types';

export type SourceSnapshotArtifactSummary={
  id:string;createdAt:string;mode:'rehearsal';cutoverFrozen:false;sourceMediaInitialized:boolean;
  database:{tables:number;rows:number;schemaHash:string;dataHash:string};
  media:{files:number;bytes:number;referenced:number;unreferenced:number};
  archive:{bytes:number;cipherHash:string;plainHash:string;frames:number};downloadUrl:string;
};
type FileStat=BigIntStats;
export type SourceSnapshotControlHandle={stat():Promise<FileStat>;write(buffer:Buffer,offset:number,length:number,position:number):Promise<{bytesWritten:number}>;read(buffer:Buffer,offset:number,length:number,position:number):Promise<{bytesRead:number}>;sync():Promise<void>;close():Promise<void>};
export type SourceSnapshotControlIO={
  lstat(path:string):Promise<FileStat>;realpath(path:string):Promise<string>;readdir(path:string):Promise<string[]>;
  mkdir(path:string,mode:number):Promise<void>;open(path:string,flags:number,mode:number):Promise<SourceSnapshotControlHandle>;
  link(from:string,to:string):Promise<void>;unlink(path:string):Promise<void>;rmdir(path:string):Promise<void>;
};
export const sourceSnapshotControlNodeIO:SourceSnapshotControlIO={
  lstat:path=>lstat(path,{bigint:true}),realpath,readdir,mkdir:async(path,mode)=>{await mkdir(path,{mode});},link,unlink,rmdir,
  async open(path,flags,mode){const handle=await open(path,flags,mode);return {stat:()=>handle.stat({bigint:true}),write:(buffer,offset,length,position)=>handle.write(buffer,offset,length,position),read:(buffer,offset,length,position)=>handle.read(buffer,offset,length,position),sync:()=>handle.sync(),close:()=>handle.close()};},
};
/** Server-only capabilities. Never populate these fields from request JSON or query parameters. */
export type SourceSnapshotControlTrusted={
  database?:SourceSnapshotDatabase;storeRoot?:string;mediaRoot?:string;masterKey?:string;workspaceNamespace?:string;
  allowInitializeEmptyMediaRoot?:boolean;io?:Partial<SourceSnapshotControlIO>;verifyArchive?:typeof verifySourceSnapshotArchive;
};
type Code='source_snapshot_key_required'|'source_snapshot_not_configured'|'source_snapshot_busy'|'source_snapshot_invalid_id'|'source_snapshot_storage_unavailable'|'source_snapshot_not_found'|'source_snapshot_integrity_failed'|'source_snapshot_limit'|'source_snapshot_cancelled'|'source_snapshot_media_failed'|'source_snapshot_failed'|'source_snapshot_io'|'source_snapshot_cleanup_failed';
export class SourceSnapshotControlError extends WorkbenchError{
  constructor(code:Code,status=500){super(status,code==='source_snapshot_key_required'?'完整快照需要服务端配置原部署加密主密钥。':code==='source_snapshot_busy'?'已有快照正在生成，请稍后再试。':code==='source_snapshot_not_found'?'快照不存在或不属于当前工作台。':code==='source_snapshot_cancelled'?'快照生成已取消。':'完整快照未能通过验证，请检查存储和来源状态。',code);this.name='SourceSnapshotControlError';}
}
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/,HASH=/^[a-f0-9]{64}$/;
const BASE_MARKER='.reader-source-snapshot-store',NAMESPACE_MARKER='.reader-source-snapshot-namespace',OWN_MARKER='.reader-source-snapshot-artifact';
const ARCHIVE='archive.rwbs',METADATA='metadata.json',MAX_ARCHIVE_BYTES=1024*1024*1024+4096,MAX_METADATA_BYTES=32768,MAX_DIRECTORY_ENTRIES=5000;
const globalControl=globalThis as unknown as {readerSourceSnapshotActive?:Set<string>};
const active=globalControl.readerSourceSnapshotActive||(globalControl.readerSourceSnapshotActive=new Set<string>());
function fail(code:Code,status=500):never{throw new SourceSnapshotControlError(code,status);}
const isMissing=(error:unknown)=>(error as NodeJS.ErrnoException)?.code==='ENOENT';
const samePath=(a:string,b:string)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
const identity=(stat:FileStat)=>[stat.dev,stat.ino,stat.mode,stat.nlink,stat.size,stat.mtimeNs,stat.ctimeNs].map(String).join(':');
const inode=(stat:FileStat)=>[stat.dev,stat.ino].map(String).join(':');
const within=(parent:string,path:string)=>samePath(parent,path)||(!relative(parent,path).startsWith('..'+sep)&&relative(parent,path)!=='..'&&!isAbsolute(relative(parent,path)));
function checkSignal(signal?:AbortSignal){if(signal?.aborted)fail('source_snapshot_cancelled',409);}
function privateOwned(stat:FileStat,directory=false,links=1n){
  if(stat.isSymbolicLink()||(directory?!stat.isDirectory():!stat.isFile())||(!directory&&stat.nlink!==links))fail('source_snapshot_integrity_failed');
  if(process.platform!=='win32'&&((stat.mode&0o077n)!==0n||(typeof process.getuid==='function'&&stat.uid!==BigInt(process.getuid()))))fail('source_snapshot_storage_unavailable',503);
}
function mac(master:string,domain:string,value:string){
  const seed=createHash('sha256').update(master).digest(),key=createHmac('sha256',seed).update('reader-workbench:source-snapshot:'+domain+':v1').digest();seed.fill(0);
  try{return createHmac('sha256',key).update(value).digest('hex');}finally{key.fill(0);}
}
function sameHash(a:unknown,b:string){return typeof a==='string'&&HASH.test(a)&&timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));}
async function maybeStat(io:SourceSnapshotControlIO,path:string){try{return await io.lstat(path);}catch(error){if(isMissing(error))return null;throw error;}}
async function canonicalPath(io:SourceSnapshotControlIO,input:string):Promise<string>{
  if(typeof input!=='string'||!input||input.includes('\0')||!isAbsolute(input))fail('source_snapshot_not_configured',503);
  const absolute=resolve(input),root=parse(absolute).root,parts=absolute.slice(root.length).split(sep).filter(Boolean);let path=root;
  for(let index=0;index<parts.length;index++){
    path=join(path,parts[index]);const stat=await maybeStat(io,path);
    if(!stat)return join(await io.realpath(dirname(path)),...parts.slice(index));
    if(!stat.isDirectory()||stat.isSymbolicLink())fail('source_snapshot_storage_unavailable',503);
  }
  return io.realpath(path);
}
function defaults(trusted:SourceSnapshotControlTrusted|undefined){
  const masterKey=trusted?.masterKey??process.env.WB_MASTER_KEY;
  if(typeof masterKey!=='string'||masterKey.length<32||masterKey.length>30000)fail('source_snapshot_key_required',503);
  let source:string;
  if(trusted?.workspaceNamespace!==undefined){if(typeof trusted.workspaceNamespace!=='string'||!trusted.workspaceNamespace||trusted.workspaceNamespace.length>1000)fail('source_snapshot_not_configured',503);source=trusted.workspaceNamespace;}
  else if(process.env.LOCAL_PGLITE_PATH)source='pglite:'+resolve(process.env.LOCAL_PGLITE_PATH);
  else{
    try{const url=new URL(process.env.DATABASE_URL||'');if(!['postgres:','postgresql:'].includes(url.protocol))throw 0;source='pg:'+url.hostname+':'+url.port+url.pathname;}catch{fail('source_snapshot_not_configured',503);}
  }
  let origin='';try{origin=process.env.APP_URL?new URL(process.env.APP_URL).origin:'';}catch{fail('source_snapshot_not_configured',503);}
  const namespace=mac(masterKey,'namespace',source+'\0'+origin);
  const database=trusted?.database||{transaction:<T>(callback:(tx:SourceSnapshotQuery)=>Promise<T>)=>withTransaction(client=>callback({query:async(sql,params)=>({rows:(await client.query(sql,params)).rows})}))};
  return {masterKey,namespace,database,storeRoot:trusted?.storeRoot??resolve(process.env.WB_SOURCE_SNAPSHOT_DIR||join(tmpdir(),'reader-workbench-source-snapshots')),mediaRoot:trusted?.mediaRoot??resolve(process.env.WB_MEDIA_DIR||join(process.cwd(),'var','media')),allowInitializeEmptyMediaRoot:trusted?trusted.allowInitializeEmptyMediaRoot===true:true,io:{...sourceSnapshotControlNodeIO,...trusted?.io},verifyArchive:trusted?.verifyArchive||verifySourceSnapshotArchive};
}
type Context=ReturnType<typeof defaults>&{base:string;root:string;media:string};
async function checkDirectory(io:SourceSnapshotControlIO,path:string){const stat=await io.lstat(path);privateOwned(stat,true);if(!samePath(await io.realpath(path),path))fail('source_snapshot_storage_unavailable',503);return stat;}
async function writeAll(handle:SourceSnapshotControlHandle,bytes:Buffer,position=0){let offset=0;while(offset<bytes.length){const result=await handle.write(bytes,offset,bytes.length-offset,position+offset);if(!Number.isSafeInteger(result.bytesWritten)||result.bytesWritten<=0||result.bytesWritten>bytes.length-offset)fail('source_snapshot_io');offset+=result.bytesWritten;}}
async function readSmall(io:SourceSnapshotControlIO,path:string,maximum:number,links=1n){
  const before=await io.lstat(path);privateOwned(before,false,links);if(before.size>BigInt(maximum)||!samePath(await io.realpath(path),path))fail('source_snapshot_integrity_failed');
  const handle=await io.open(path,constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW),0o600);
  try{const opened=await handle.stat();if(identity(opened)!==identity(before))fail('source_snapshot_integrity_failed');const buffer=Buffer.alloc(Number(before.size));let position=0;while(position<buffer.length){const part=await handle.read(buffer,position,buffer.length-position,position);if(!Number.isSafeInteger(part.bytesRead)||part.bytesRead<=0||part.bytesRead>buffer.length-position)fail('source_snapshot_integrity_failed');position+=part.bytesRead;}if(identity(await handle.stat())!==identity(before)||identity(await io.lstat(path))!==identity(before))fail('source_snapshot_integrity_failed');return buffer;}finally{await handle.close();}
}
async function writeNew(io:SourceSnapshotControlIO,path:string,value:Buffer){
  const handle=await io.open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|(process.platform==='win32'?0:constants.O_NOFOLLOW),0o600);
  try{privateOwned(await handle.stat());await writeAll(handle,value);await handle.sync();}finally{await handle.close();}
}
async function markedDirectory(io:SourceSnapshotControlIO,path:string,marker:string,text:string,create:boolean){
  const found=await maybeStat(io,path);if(!found&&!create)return false;
  if(!found)await io.mkdir(path,0o700);await checkDirectory(io,path);
  const markerPath=join(path,marker),existing=await maybeStat(io,markerPath);
  if(!existing){if(!create||(await io.readdir(path)).length)fail('source_snapshot_storage_unavailable',503);await writeNew(io,markerPath,Buffer.from(text));}
  if((await readSmall(io,markerPath,1024)).toString('utf8')!==text)fail('source_snapshot_storage_unavailable',503);return true;
}
async function context(trusted:SourceSnapshotControlTrusted|undefined,create:boolean):Promise<Context|null>{
  const options=defaults(trusted),base=await canonicalPath(options.io,options.storeRoot),media=await canonicalPath(options.io,options.mediaRoot);
  if(within(media,base)||within(base,media))fail('source_snapshot_storage_unavailable',503);
  const parent=await maybeStat(options.io,dirname(base));if(!parent||!parent.isDirectory()||parent.isSymbolicLink())fail('source_snapshot_storage_unavailable',503);
  if(!await markedDirectory(options.io,base,BASE_MARKER,'reader-source-snapshot-store-v1\n',create))return null;
  const root=join(base,options.namespace);
  if(!await markedDirectory(options.io,root,NAMESPACE_MARKER,'reader-source-snapshot-namespace-v1:'+options.namespace+'\n',create))return null;
  return {...options,base,root,media};
}
async function checkContext(value:Context){
  await checkDirectory(value.io,value.base);await checkDirectory(value.io,value.root);
  if((await readSmall(value.io,join(value.base,BASE_MARKER),1024)).toString()!=='reader-source-snapshot-store-v1\n'||(await readSmall(value.io,join(value.root,NAMESPACE_MARKER),1024)).toString()!=='reader-source-snapshot-namespace-v1:'+value.namespace+'\n')fail('source_snapshot_storage_unavailable',503);
}
function safeError(error:unknown):SourceSnapshotControlError{
  if(error instanceof SourceSnapshotControlError)return error;
  if(error instanceof SourceSnapshotMediaError)return new SourceSnapshotControlError(error.code==='media_cancelled'?'source_snapshot_cancelled':error.code==='media_limit_exceeded'?'source_snapshot_limit':'source_snapshot_media_failed',error.code==='media_cancelled'?409:error.code==='media_limit_exceeded'?413:503);
  if(error instanceof SourceSnapshotArchiveError)return new SourceSnapshotControlError(error.code==='snapshot_archive_cancelled'?'source_snapshot_cancelled':error.code==='snapshot_archive_limit'?'source_snapshot_limit':'source_snapshot_integrity_failed',error.code==='snapshot_archive_cancelled'?409:error.code==='snapshot_archive_limit'?413:500);
  if(error instanceof SourceSnapshotError)return new SourceSnapshotControlError(error.code==='aborted'?'source_snapshot_cancelled':error.code==='limit_exceeded'?'source_snapshot_limit':'source_snapshot_failed',error.code==='aborted'?409:error.code==='limit_exceeded'?413:500);
  return new SourceSnapshotControlError('source_snapshot_io');
}
function mediaAssets(rows:Record<string,unknown>[]):SourceSnapshotMediaAsset[]{
  return rows.map(row=>{if(typeof row.size_value!=='string'||!/^\d{1,9}$/.test(row.size_value)||(row.deleted_at!==null&&typeof row.deleted_at!=='string'))fail('source_snapshot_media_failed',503);return {id:row.id as string,storageKey:row.storage_key as string,size:Number(row.size_value),sha256:row.sha256 as string,archived:row.deleted_at!==null};});
}
async function* fileChunks(handle:SourceSnapshotControlHandle,size:number,signal?:AbortSignal){let position=0;const buffer=Buffer.alloc(64*1024);while(position<size){checkSignal(signal);const requested=Math.min(buffer.length,size-position),{bytesRead}=await handle.read(buffer,0,requested,position);if(!Number.isInteger(bytesRead)||bytesRead<=0||bytesRead>requested)fail('source_snapshot_integrity_failed');position+=bytesRead;yield Buffer.from(buffer.subarray(0,bytesRead));}checkSignal(signal);}

export async function createSourceSnapshotArtifact(actor:Actor,options:{signal?:AbortSignal;trusted?:SourceSnapshotControlTrusted}={}):Promise<SourceSnapshotArtifactSummary>{
  requireOwner(actor);checkSignal(options.signal);const lockNamespace=defaults(options.trusted).namespace;let value:Context;
  if(active.has(lockNamespace))fail('source_snapshot_busy',409);active.add(lockNamespace);
  try{const prepared=await context(options.trusted,true);if(!prepared||prepared.namespace!==lockNamespace)fail('source_snapshot_storage_unavailable',503);value=prepared;}catch(error){active.delete(lockNamespace);throw safeError(error);}
  const id=randomUUID(),pending=join(value.root,'.pending-'+id),completed=join(value.root,'complete-'+id+'.json'),file=join(pending,ARCHIVE),ownerMarker='reader-source-snapshot-artifact-v1:'+id+':'+value.namespace+'\n';
  let handle:SourceSnapshotControlHandle|undefined,pendingIdentity:string|undefined,published=false,invalidated=false,cipherBytes=0,mediaInitialized=false,attachmentError:unknown;
  let media:SourceSnapshotMediaManifest|undefined;const cipherHash=createHash('sha256');
  async function close(){if(handle){const closing=handle;handle=undefined;await closing.close();}}
  async function cleanup(){
    if(published)return;const found=await maybeStat(value.io,pending);if(!found)return;
    await checkContext(value);privateOwned(found,true);if(!pendingIdentity||inode(found)!==pendingIdentity||!samePath(await value.io.realpath(pending),pending)||basename(pending)!=='.pending-'+id)fail('source_snapshot_cleanup_failed');
    const names=await value.io.readdir(pending);if(names.some(name=>![OWN_MARKER,ARCHIVE,METADATA].includes(name)))fail('source_snapshot_cleanup_failed');
    if(names.length&&(!names.includes(OWN_MARKER)||(await readSmall(value.io,join(pending,OWN_MARKER),1024)).toString()!==ownerMarker))fail('source_snapshot_cleanup_failed');
    // Validate the entire pending set before deleting any entry: an uncertain successful link has
    // metadata nlink=2 and must preserve its marker and encrypted archive for later reconciliation.
    for(const name of names)privateOwned(await value.io.lstat(join(pending,name)));
    for(const name of names)await value.io.unlink(join(pending,name));await value.io.rmdir(pending);
  }
  try{
    await checkContext(value);checkSignal(options.signal);if(await maybeStat(value.io,pending)||await maybeStat(value.io,completed))fail('source_snapshot_integrity_failed');
    await value.io.mkdir(pending,0o700);pendingIdentity=inode(await checkDirectory(value.io,pending));await writeNew(value.io,join(pending,OWN_MARKER),Buffer.from(ownerMarker));
    handle=await value.io.open(file,constants.O_RDWR|constants.O_CREAT|constants.O_EXCL|(process.platform==='win32'?0:constants.O_NOFOLLOW),0o600);privateOwned(await handle.stat());
    const writer=await createSourceSnapshotArchiveWriter({masterKey:value.masterKey,id,signal:options.signal,sink:{
      async write(bytes){checkSignal(options.signal);if(invalidated||published||!handle)fail('source_snapshot_io');if(cipherBytes+bytes.length>MAX_ARCHIVE_BYTES)fail('source_snapshot_limit',413);const buffer=Buffer.from(bytes);await writeAll(handle,buffer,cipherBytes);cipherHash.update(buffer);cipherBytes+=buffer.length;checkSignal(options.signal);},
      async abort(){if(published)return;invalidated=true;await close();await cleanup();},
    }});
    await writer.write({type:'capture-context',format:'reader-private-source-artifact/1',id,ownerId:actor.id,namespace:value.namespace,mode:'rehearsal',cutoverFrozen:false});
    const database=await captureSourceSnapshot({database:value.database,signal:options.signal,sink:{write:frame=>writer.write(frame),async complete(){},abort:()=>writer.abort()},withinSnapshot:async tx=>{
      try{
        const count=(await tx.query('SELECT COUNT(*)::text AS count FROM wb_records WHERE kind=$1',['assets'])).rows[0]?.count;
        if(typeof count!=='string'||!/^\d{1,12}$/.test(count))fail('source_snapshot_media_failed',503);if(BigInt(count)>100000n)fail('source_snapshot_limit',413);
        const assets:SourceSnapshotMediaAsset[]=[];
        for(let offset=0;offset<Number(count);offset+=256){
          checkSignal(options.signal);const rows=(await tx.query("SELECT id,data->>'storageKey' AS storage_key,CASE WHEN jsonb_typeof(data->'size')='number' THEN data->>'size' ELSE NULL END AS size_value,data->>'sha256' AS sha256,deleted_at::text AS deleted_at FROM wb_records WHERE kind=$1 ORDER BY id COLLATE \"C\" LIMIT $2 OFFSET $3",['assets',256,offset])).rows;
          if(!rows.length||rows.length>256)fail('source_snapshot_media_failed',503);assets.push(...mediaAssets(rows));
        }
        if(assets.length!==Number(count))fail('source_snapshot_media_failed',503);
        const found=await maybeStat(value.io,value.media);
        if(!found){
          if(assets.length||!value.allowInitializeEmptyMediaRoot)fail('source_snapshot_media_failed',503);
          const parent=await value.io.lstat(dirname(value.media));if(!parent.isDirectory()||parent.isSymbolicLink()||(process.platform!=='win32'&&(parent.mode&0o022n)!==0n&&(parent.mode&0o1000n)===0n))fail('source_snapshot_media_failed',503);
          await value.io.mkdir(value.media,0o700);privateOwned(await value.io.lstat(value.media),true);mediaInitialized=true;
        }
        const approvedRoot=await value.io.realpath(value.media);if(!samePath(approvedRoot,value.media))fail('source_snapshot_media_failed',503);
        let current:string|undefined,bytes=0,index=0,digest=createHash('sha256');
        media=await collectSourceSnapshotMedia({approvedRoot,assets,signal:options.signal,sink:{
          async startFile(entry){if(current)fail('source_snapshot_integrity_failed');current=entry.storageKey;bytes=0;index=0;digest=createHash('sha256');await writer.write({type:'media-file',...entry});},
          async writeChunk(chunk){if(!current)fail('source_snapshot_integrity_failed');const received=Buffer.from(chunk);await writer.write({type:'media-chunk',storageKey:current,index,base64:received.toString('base64')});digest.update(received);bytes+=received.length;index++;},
          async finishFile(){if(!current)fail('source_snapshot_integrity_failed');const receipt={size:bytes,sha256:digest.digest('hex')};await writer.write({type:'media-file-end',storageKey:current,...receipt,chunks:index});current=undefined;return receipt;},
          abortCapture:()=>writer.abort(),
        }});
      }catch(error){attachmentError=error;throw error;}
    }});
    if(!media)fail('source_snapshot_integrity_failed');checkSignal(options.signal);
    const {files:_,...mediaSummary}=media;
    await writer.write({type:'archive-manifest',format:'reader-private-source-artifact/1',complete:true,mode:'rehearsal',cutoverFrozen:false,sourceMediaInitialized:mediaInitialized,database,media:mediaSummary});
    const sealed=await writer.finish();if(!handle)fail('source_snapshot_integrity_failed');await handle.sync();checkSignal(options.signal);
    const before=await handle.stat();privateOwned(before);if(before.size!==BigInt(cipherBytes)||cipherBytes>MAX_ARCHIVE_BYTES)fail('source_snapshot_integrity_failed');
    let authenticated:SourceSnapshotArchiveSummary|undefined,contextValid=false,manifestSeen=false;const readHash=createHash('sha256');
    async function* source(){for await(const chunk of fileChunks(handle!,cipherBytes,options.signal)){readHash.update(chunk);yield chunk;}}
    const verified=await value.verifyArchive({masterKey:value.masterKey,source:source(),signal:options.signal,sink:{
      async write(frame){if(frame.type==='capture-context')contextValid=frame.id===id&&frame.ownerId===actor.id&&frame.namespace===value.namespace&&frame.mode==='rehearsal'&&frame.cutoverFrozen===false;if(frame.type==='archive-manifest')manifestSeen=frame.complete===true&&frame.mode==='rehearsal'&&frame.cutoverFrozen===false;},
      async complete(summary){authenticated=summary;},async abort(){authenticated=undefined;},
    }});
    const fileHash=cipherHash.digest('hex');
    if(!authenticated||!contextValid||!manifestSeen||verified.header.id!==id||verified.header.id!==sealed.header.id||verified.frames!==sealed.frames||verified.plaintextBytes!==sealed.plaintextBytes||verified.plaintextSha256!==sealed.plaintextSha256||readHash.digest('hex')!==fileHash||identity(await handle.stat())!==identity(before)||identity(await value.io.lstat(file))!==identity(before)||!samePath(await value.io.realpath(file),file))fail('source_snapshot_integrity_failed');
    await close();checkSignal(options.signal);
    const summary:SourceSnapshotArtifactSummary={id,createdAt:sealed.header.createdAt,mode:'rehearsal',cutoverFrozen:false,sourceMediaInitialized:mediaInitialized,database:{tables:database.tables.length,rows:database.totalRows,schemaHash:database.schemaSha256,dataHash:database.dataSha256},media:{files:media.fileCount,bytes:media.totalBytes,referenced:media.referencedFiles,unreferenced:media.unreferencedFiles},archive:{bytes:cipherBytes,cipherHash:fileHash,plainHash:sealed.plaintextSha256,frames:sealed.frames},downloadUrl:'/api/workbench/source-snapshots?id='+id};
    const unsigned={version:1,id,ownerId:actor.id,namespace:value.namespace,summary},metadata={...unsigned,signature:mac(value.masterKey,'metadata',JSON.stringify(unsigned))};
    const encoded=Buffer.from(JSON.stringify(metadata)+'\n');if(encoded.length>MAX_METADATA_BYTES)fail('source_snapshot_limit',413);await writeNew(value.io,join(pending,METADATA),encoded);checkSignal(options.signal);await checkContext(value);
    if(await maybeStat(value.io,completed))fail('source_snapshot_integrity_failed');if((await readSmall(value.io,join(pending,OWN_MARKER),1024)).toString()!==ownerMarker)fail('source_snapshot_integrity_failed');
    // link is atomic and refuses every pre-existing destination; rename could overwrite an empty directory.
    await value.io.link(join(pending,METADATA),completed);published=true;return summary;
  }catch(error){
    let cleanupFailed=false;try{await close();await cleanup();}catch{cleanupFailed=true;}
    if(cleanupFailed)throw new SourceSnapshotControlError('source_snapshot_cleanup_failed');if(options.signal?.aborted)throw new SourceSnapshotControlError('source_snapshot_cancelled',409);throw safeError(attachmentError||error);
  }finally{active.delete(lockNamespace);}
}

type Metadata={version:1;id:string;ownerId:string;namespace:string;summary:SourceSnapshotArtifactSummary;signature:string};
async function metadataFor(value:Context,actor:Actor,id:string):Promise<{metadata:Metadata;directory:string;file:string}>{
  if(!UUID.test(id))fail('source_snapshot_invalid_id',400);await checkContext(value);const pointer=join(value.root,'complete-'+id+'.json'),found=await maybeStat(value.io,pointer);if(!found)fail('source_snapshot_not_found',404);privateOwned(found,false,2n);
  const directory=join(value.root,'.pending-'+id);await checkDirectory(value.io,directory);const marker=(await readSmall(value.io,join(directory,OWN_MARKER),1024)).toString();if(marker!=='reader-source-snapshot-artifact-v1:'+id+':'+value.namespace+'\n')fail('source_snapshot_integrity_failed');
  const inner=await value.io.lstat(join(directory,METADATA));privateOwned(inner,false,2n);if(inode(inner)!==inode(found)||identity(inner)!==identity(found))fail('source_snapshot_integrity_failed');
  let metadata:Metadata;try{metadata=JSON.parse((await readSmall(value.io,pointer,MAX_METADATA_BYTES,2n)).toString('utf8'));}catch(error){if(error instanceof SourceSnapshotControlError)throw error;fail('source_snapshot_integrity_failed');}
  if(!metadata||Object.keys(metadata).sort().join(',')!=='id,namespace,ownerId,signature,summary,version'||metadata.version!==1||metadata.id!==id||metadata.namespace!==value.namespace||typeof metadata.ownerId!=='string')fail('source_snapshot_integrity_failed');
  const {signature,...unsigned}=metadata;if(!sameHash(signature,mac(value.masterKey,'metadata',JSON.stringify(unsigned))))fail('source_snapshot_integrity_failed');
  if(metadata.ownerId!==actor.id)fail('source_snapshot_not_found',404);
  const summary=metadata.summary;
  if(!summary||summary.id!==id||summary.mode!=='rehearsal'||summary.cutoverFrozen!==false||!summary.archive||!HASH.test(summary.archive.cipherHash)||!HASH.test(summary.archive.plainHash)||!Number.isSafeInteger(summary.archive.bytes)||summary.archive.bytes<1||summary.archive.bytes>MAX_ARCHIVE_BYTES||summary.downloadUrl!=='/api/workbench/source-snapshots?id='+id)fail('source_snapshot_integrity_failed');
  return {metadata,directory,file:join(directory,ARCHIVE)};
}
export async function listSourceSnapshotArtifacts(actor:Actor,trusted?:SourceSnapshotControlTrusted):Promise<SourceSnapshotArtifactSummary[]>{
  requireOwner(actor);try{const value=await context(trusted,false);if(!value)return [];await checkContext(value);const names=await value.io.readdir(value.root);if(names.length>MAX_DIRECTORY_ENTRIES)fail('source_snapshot_limit',413);
    const items:SourceSnapshotArtifactSummary[]=[];for(const name of names){if(name===NAMESPACE_MARKER||/^\.pending-[a-f0-9-]{36}$/.test(name))continue;const match=/^complete-([a-f0-9-]{36})\.json$/.exec(name);if(!match||!UUID.test(match[1]))fail('source_snapshot_integrity_failed');try{items.push((await metadataFor(value,actor,match[1])).metadata.summary);}catch(error){if(error instanceof SourceSnapshotControlError&&error.code==='source_snapshot_not_found')continue;throw error;}}
    return items.sort((a,b)=>b.createdAt.localeCompare(a.createdAt)||b.id.localeCompare(a.id));
  }catch(error){throw safeError(error);}
}
export async function openSourceSnapshotArtifact(actor:Actor,id:string,options:{signal?:AbortSignal;trusted?:SourceSnapshotControlTrusted}={}):Promise<{summary:SourceSnapshotArtifactSummary;body:ReadableStream<Uint8Array>}>{
  requireOwner(actor);if(!UUID.test(id))fail('source_snapshot_invalid_id',400);checkSignal(options.signal);let handle:SourceSnapshotControlHandle|undefined;
  try{
    const value=await context(options.trusted,false);if(!value)fail('source_snapshot_not_found',404);const {metadata,file}=await metadataFor(value,actor,id),before=await value.io.lstat(file);privateOwned(before);
    if(before.size!==BigInt(metadata.summary.archive.bytes)||!samePath(await value.io.realpath(file),file))fail('source_snapshot_integrity_failed');
    handle=await value.io.open(file,constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW),0o600);if(identity(await handle.stat())!==identity(before))fail('source_snapshot_integrity_failed');
    const hash=createHash('sha256');for await(const chunk of fileChunks(handle,metadata.summary.archive.bytes,options.signal))hash.update(chunk);
    if(hash.digest('hex')!==metadata.summary.archive.cipherHash||identity(await handle.stat())!==identity(before))fail('source_snapshot_integrity_failed');checkSignal(options.signal);
    const opened=handle;handle=undefined;let position=0,closed=false,closing:Promise<void>|undefined;
    function close(){if(!closing){closed=true;options.signal?.removeEventListener('abort',abort);closing=opened.close();}return closing;}
    function abort(){void close().catch(()=>{});}
    options.signal?.addEventListener('abort',abort,{once:true});
    const body=new ReadableStream<Uint8Array>({async pull(controller){try{checkSignal(options.signal);if(closed)fail('source_snapshot_cancelled',409);const buffer=Buffer.alloc(Math.min(64*1024,metadata.summary.archive.bytes-position));
      if(!buffer.length){if(identity(await opened.stat())!==identity(before)||identity(await value.io.lstat(file))!==identity(before))fail('source_snapshot_integrity_failed');await close();controller.close();return;}
      const {bytesRead}=await opened.read(buffer,0,buffer.length,position);if(!Number.isSafeInteger(bytesRead)||bytesRead<=0||bytesRead>buffer.length)fail('source_snapshot_integrity_failed');position+=bytesRead;controller.enqueue(buffer.subarray(0,bytesRead));
    }catch(error){await close().catch(()=>{});controller.error(safeError(error));}},async cancel(){await close();}});
    return {summary:metadata.summary,body};
  }catch(error){if(handle)await handle.close().catch(()=>{});throw safeError(error);}
}
