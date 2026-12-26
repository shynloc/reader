import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,open,readdir,realpath} from 'node:fs/promises';
import {isAbsolute,join,resolve} from 'node:path';
import {preparePrivateReleaseMediaCandidate,type PrivateReleaseMediaCandidate} from '../src/lib/workbench/private-release-media-candidate';
import {getVerifiedPrivateMigrationPacket} from '../src/lib/workbench/private-migration-packet';
import {disposePrivateMigrationMediaStage,streamAuthenticatedPrivateMigrationMedia} from '../src/lib/workbench/private-migration-media-stage';
import {privateMediaInventorySha256} from '../src/lib/workbench/private-migration-media-plan';
import {privateReleaseFingerprint,type PrivateReleaseSourceReview} from '../src/lib/workbench/private-release-authority';
import {verifyFinalSourcePackage} from '../src/lib/workbench/final-source-package';

/** The header supplies only a candidate source ID. Nothing from it is trusted
 * until the original master verifies the final receipt and the entire encrypted
 * archive matches both its receipt and the caller's independently selected SHA. */
export async function observeOfflineCloneSource(options:{sourcePath:string;expectedSourceSha256:string;masterKey:string}){
 if(!options||!isAbsolute(options.sourcePath)||!/^[a-f0-9]{64}$/.test(options.expectedSourceSha256))throw new Error('offline_source_invalid');
 const path=resolve(options.sourcePath),before=await lstat(path,{bigint:true});
 if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1n||before.size<13n||before.size>1073774604n||await realpath(path)!==path)throw new Error('offline_source_invalid');
 const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const opened=await handle.stat({bigint:true});if(opened.dev!==before.dev||opened.ino!==before.ino||opened.size!==before.size)throw new Error('offline_source_changed');
  const prefix=Buffer.alloc(12);if((await handle.read(prefix,0,12,0)).bytesRead!==12||prefix.subarray(0,8).toString('ascii')!=='RWBFP01\n')throw new Error('offline_source_invalid');
  const length=prefix.readUInt32BE(8);if(length<1||length>32768||12+length>Number(before.size))throw new Error('offline_source_invalid');
  const header=Buffer.alloc(length);if((await handle.read(header,0,length,12)).bytesRead!==length)throw new Error('offline_source_invalid');
  const candidate=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(header))?.receipt?.sourceId;
  if(typeof candidate!=='string'||!/^[a-f0-9]{64}$/.test(candidate))throw new Error('offline_source_invalid');
  const hash=createHash('sha256');
  async function* source(){const buffer=Buffer.alloc(65536);let position=0;while(position<Number(before.size)){const result=await handle.read(buffer,0,Math.min(buffer.length,Number(before.size)-position),position);if(result.bytesRead<=0)throw new Error('offline_source_changed');const bytes=Buffer.from(buffer.subarray(0,result.bytesRead));hash.update(bytes);position+=bytes.length;yield bytes;}}
  const verified=await verifyFinalSourcePackage({source:source(),masterKey:options.masterKey,expectedSourceId:candidate,sink:{async write(){},async complete(){},async abort(){}}});
  const after=await handle.stat({bigint:true}),linked=await lstat(path,{bigint:true});
  if(hash.digest('hex')!==options.expectedSourceSha256||after.dev!==before.dev||after.ino!==before.ino||after.size!==before.size||after.mtimeNs!==before.mtimeNs||after.ctimeNs!==before.ctimeNs||linked.dev!==before.dev||linked.ino!==before.ino||linked.size!==before.size||linked.mtimeNs!==before.mtimeNs||linked.ctimeNs!==before.ctimeNs)throw new Error('offline_source_changed');
  const r=verified.receipt,s=r.snapshot;
  const sourceReview:PrivateReleaseSourceReview={sourceId:r.sourceId,bootId:r.bootId,instanceId:r.instanceId,jobId:r.jobId,receiptSha256:privateReleaseFingerprint(r),artifactId:s.artifactId,cipherSha256:s.cipherSha256,plaintextSha256:s.plaintextSha256,databaseSha256:s.databaseSha256,schemaSha256:s.schemaSha256};
  return {sourceReview,sourceSha256:options.expectedSourceSha256};
 }finally{await handle.close();}
}

/** Authenticate the entire final handoff before exposing either its packet or
 * any original media. This helper is for an explicitly isolated clone; it does
 * not authorize a database, touch the source instance, or switch traffic. */
export async function openOfflineCloneSource(options:{sourcePath:string;expectedSourceSha256:string;sourceReview:PrivateReleaseSourceReview;masterKey:string;stageParent:string}):Promise<PrivateReleaseMediaCandidate>{
 if(!options||!isAbsolute(options.sourcePath)||!/^[a-f0-9]{64}$/.test(options.expectedSourceSha256))throw new Error('offline_source_invalid');
 const file=resolve(options.sourcePath),before=await lstat(file,{bigint:true});
 if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1n||before.size<=0n||await realpath(file)!==file)throw new Error('offline_source_invalid');
 const digest=createHash('sha256');
 async function* source(){
  const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
   const opened=await handle.stat({bigint:true});if(opened.dev!==before.dev||opened.ino!==before.ino||opened.size!==before.size)throw new Error('offline_source_changed');
   const buffer=Buffer.alloc(65536);let position=0;
   while(position<Number(before.size)){const result=await handle.read(buffer,0,Math.min(buffer.length,Number(before.size)-position),position);if(result.bytesRead<=0)throw new Error('offline_source_changed');const bytes=Buffer.from(buffer.subarray(0,result.bytesRead));digest.update(bytes);position+=bytes.length;yield bytes;}
   const end=await handle.stat({bigint:true});if(end.dev!==before.dev||end.ino!==before.ino||end.size!==before.size||end.mtimeNs!==before.mtimeNs||end.ctimeNs!==before.ctimeNs)throw new Error('offline_source_changed');
  }finally{await handle.close();}
 }
 let candidate:PrivateReleaseMediaCandidate|undefined;
 try{
  candidate=await preparePrivateReleaseMediaCandidate({source:source(),masterKey:options.masterKey,expected:options.sourceReview,approvedStageParent:options.stageParent});
  const after=await lstat(file,{bigint:true});
  if(digest.digest('hex')!==options.expectedSourceSha256||before.dev!==after.dev||before.ino!==after.ino||before.size!==after.size||before.mtimeNs!==after.mtimeNs||before.ctimeNs!==after.ctimeNs)throw new Error('offline_source_changed');
  return candidate;
 }catch(error){if(candidate)await disposePrivateMigrationMediaStage(candidate.stage).catch(()=>{});throw error;}
}

/** Copy only authenticated stage files into an empty private target. Every file
 * is created exclusively and rehashed; partial output is deliberately retained
 * for inspection if anything fails. The caller must discard a failed clone,
 * not rerun over that directory. */
export async function installOfflineCloneMedia(candidate:PrivateReleaseMediaCandidate,targetDirectory:string){
 if(process.platform==='win32'||typeof process.getuid!=='function'||typeof targetDirectory!=='string'||!isAbsolute(targetDirectory))throw new Error('offline_media_target_invalid');
 const directory=resolve(targetDirectory),initial=await lstat(directory,{bigint:true}),uid=BigInt(process.getuid());
 if(directory==='/'||!initial.isDirectory()||initial.isSymbolicLink()||initial.uid!==uid||(initial.mode&0o077n)!==0n||await realpath(directory)!==directory||(await readdir(directory)).length!==0)throw new Error('offline_media_target_invalid');
 const data=getVerifiedPrivateMigrationPacket(candidate.packet),files=data.media.files;
 const checkDirectory=async()=>{const s=await lstat(directory,{bigint:true});if(!s.isDirectory()||s.isSymbolicLink()||s.dev!==initial.dev||s.ino!==initial.ino||s.uid!==uid||(s.mode&0o077n)!==0n||await realpath(directory)!==directory)throw new Error('offline_media_target_changed');};
 for(const file of files){
  if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(?:png|jpg|webp|gif)$/.test(file.storageKey))throw new Error('offline_media_name_invalid');
  await checkDirectory();const path=join(directory,file.storageKey),handle=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  let closed=false,size=0;const digest=createHash('sha256');
  try{
   const initialFile=await handle.stat({bigint:true});if(!initialFile.isFile()||initialFile.nlink!==1n||initialFile.uid!==uid||(initialFile.mode&0o077n)!==0n||initialFile.dev!==initial.dev)throw new Error('offline_media_target_changed');
   await streamAuthenticatedPrivateMigrationMedia(candidate.media,candidate.packet,file.storageKey,{
    async write(chunk){let offset=0;while(offset<chunk.length){const result=await handle.write(chunk,offset,chunk.length-offset,size+offset);if(result.bytesWritten<=0)throw new Error('offline_media_write_failed');offset+=result.bytesWritten;}digest.update(chunk);size+=chunk.length;},
    async complete(){if(size!==file.size||digest.digest('hex')!==file.sha256)throw new Error('offline_media_integrity');await handle.sync();const s=await handle.stat({bigint:true});if(s.dev!==initialFile.dev||s.ino!==initialFile.ino||s.nlink!==1n||s.size!==BigInt(file.size))throw new Error('offline_media_target_changed');await handle.close();closed=true;},
    async abort(){if(!closed){await handle.close();closed=true;}},
   });
  }finally{if(!closed)await handle.close();}
 }
 await checkDirectory();const names=(await readdir(directory)).sort(),expected=files.map(file=>file.storageKey).sort();
 if(names.length!==expected.length||names.some((name,index)=>name!==expected[index]))throw new Error('offline_media_target_changed');
 const directoryHandle=await open(directory,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{await directoryHandle.sync();}finally{await directoryHandle.close();}
 return {files:files.length,bytes:files.reduce((sum,file)=>sum+file.size,0),inventorySha256:privateMediaInventorySha256(files)};
}

/** Independently reread the installed media against the authenticated packet.
 * This does not repair or delete any mismatched file. */
export async function verifyOfflineCloneMedia(candidate:PrivateReleaseMediaCandidate,targetDirectory:string){
 if(process.platform==='win32'||typeof process.getuid!=='function'||typeof targetDirectory!=='string'||!isAbsolute(targetDirectory))throw new Error('offline_media_target_invalid');
 const directory=resolve(targetDirectory),before=await lstat(directory,{bigint:true}),uid=BigInt(process.getuid());
 if(directory==='/'||!before.isDirectory()||before.isSymbolicLink()||before.uid!==uid||(before.mode&0o077n)!==0n||await realpath(directory)!==directory)throw new Error('offline_media_target_invalid');
 const files=getVerifiedPrivateMigrationPacket(candidate.packet).media.files,expected=files.map(file=>file.storageKey).sort();
 const names=(await readdir(directory)).sort();if(names.length!==expected.length||names.some((name,index)=>name!==expected[index]))throw new Error('offline_media_target_changed');
 for(const file of files){
  if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(?:png|jpg|webp|gif)$/.test(file.storageKey))throw new Error('offline_media_name_invalid');
  const path=join(directory,file.storageKey),linked=await lstat(path,{bigint:true});
  if(!linked.isFile()||linked.isSymbolicLink()||linked.nlink!==1n||linked.uid!==uid||(linked.mode&0o077n)!==0n||linked.dev!==before.dev||linked.size!==BigInt(file.size))throw new Error('offline_media_target_changed');
  const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
   const opened=await handle.stat({bigint:true});if(opened.dev!==linked.dev||opened.ino!==linked.ino||opened.size!==linked.size||opened.mtimeNs!==linked.mtimeNs||opened.ctimeNs!==linked.ctimeNs)throw new Error('offline_media_target_changed');
   const hash=createHash('sha256'),buffer=Buffer.alloc(65536);let offset=0;
   while(offset<file.size){const result=await handle.read(buffer,0,Math.min(buffer.length,file.size-offset),offset);if(result.bytesRead<=0)throw new Error('offline_media_integrity');hash.update(buffer.subarray(0,result.bytesRead));offset+=result.bytesRead;}
   const after=await handle.stat({bigint:true}),again=await lstat(path,{bigint:true});
   if(hash.digest('hex')!==file.sha256||after.dev!==opened.dev||after.ino!==opened.ino||after.size!==opened.size||after.mtimeNs!==opened.mtimeNs||after.ctimeNs!==opened.ctimeNs||again.dev!==opened.dev||again.ino!==opened.ino||again.size!==opened.size||again.mtimeNs!==opened.mtimeNs||again.ctimeNs!==opened.ctimeNs)throw new Error('offline_media_integrity');
  }finally{await handle.close();}
 }
 const after=await lstat(directory,{bigint:true}),last=(await readdir(directory)).sort();
 if(after.dev!==before.dev||after.ino!==before.ino||after.mtimeNs!==before.mtimeNs||after.ctimeNs!==before.ctimeNs||last.length!==expected.length||last.some((name,index)=>name!==expected[index]))throw new Error('offline_media_target_changed');
 return {files:files.length,bytes:files.reduce((sum,file)=>sum+file.size,0),inventorySha256:privateMediaInventorySha256(files)};
}

export async function disposeOfflineCloneSource(candidate:PrivateReleaseMediaCandidate){await disposePrivateMigrationMediaStage(candidate.stage);}
