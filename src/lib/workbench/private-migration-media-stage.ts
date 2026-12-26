import {createHash,type Hash} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,mkdtemp,open,realpath,readdir,rmdir,unlink,type FileHandle} from 'node:fs/promises';
import {isAbsolute,join,resolve} from 'node:path';
import type {SourceSnapshotMediaFile,SourceSnapshotMediaFileStart} from './source-snapshot-media';
import {getVerifiedPrivateMigrationPacket,type VerifiedPrivateMigrationPacket} from './private-migration-packet';

/** A staging capability is process-local and cannot authorize production writes. */
declare const stageBrand:unique symbol;
export type PrivateMigrationMediaStage={readonly [stageBrand]:true};
declare const authenticatedBrand:unique symbol;
export type AuthenticatedPrivateMigrationMedia={readonly [authenticatedBrand]:true};
type Identity={dev:bigint;ino:bigint};
type Entry={size:number;sha256:string;identity:Identity};
type Active={key:string;size:number;expected:number;hash:Hash;handle:FileHandle;identity:Identity};
type Stage={parent:string;parentIdentity:Identity;directory:string;identity:Identity;phase:'new'|'receiving'|'authenticated'|'disposed';active?:Active;files:Map<string,Entry>;packet?:object;archiveId?:string;archiveSha256?:string};
const stages=new WeakMap<object,Stage>(),authenticated=new WeakMap<object,Stage>();
const keyPattern=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(?:png|jpg|webp|gif)$/;
const shaPattern=/^[a-f0-9]{64}$/;
export class PrivateMigrationMediaStageError extends Error {constructor(readonly code:'stage_invalid'|'stage_changed'|'stage_io'|'stage_integrity'|'stage_cleanup'){super('Private migration media staging failed ('+code+').');this.name='PrivateMigrationMediaStageError';}}
function fail(code:PrivateMigrationMediaStageError['code']):never{throw new PrivateMigrationMediaStageError(code);}
function same(a:Identity,b:Identity){return a.dev===b.dev&&a.ino===b.ino;}
function state(value:PrivateMigrationMediaStage):Stage{const found=value&&stages.get(value);if(!found||found.phase==='disposed')return fail('stage_invalid');return found;}
function uid(){if(process.platform==='win32'||typeof process.getuid!=='function')return fail('stage_invalid');return BigInt(process.getuid());}
async function privateDirectory(path:string,expected?:Identity):Promise<Identity>{
 const stat=await lstat(path,{bigint:true}),actual={dev:stat.dev,ino:stat.ino};
 if(!stat.isDirectory()||stat.isSymbolicLink()||stat.uid!==uid()||(stat.mode&0o077n)!==0n||resolve(await realpath(path))!==path||expected&&!same(actual,expected))fail('stage_changed');return actual;
}
async function checkDirectory(stage:Stage){await privateDirectory(stage.parent,stage.parentIdentity);await privateDirectory(stage.directory,stage.identity);}
function entryPath(stage:Stage,key:string){if(!keyPattern.test(key))return fail('stage_invalid');return join(stage.directory,key);}
async function checkEntry(stage:Stage,key:string,entry:Entry){
 await checkDirectory(stage);const path=entryPath(stage,key),stat=await lstat(path,{bigint:true});
 if(!stat.isFile()||stat.isSymbolicLink()||stat.uid!==uid()||stat.nlink!==1n||(stat.mode&0o077n)!==0n||stat.size!==BigInt(entry.size)||!same(stat,entry.identity))fail('stage_changed');return path;
}
/** Approved parent must already exist, be canonical and accessible only to the current POSIX user.
 * Decrypted frames remain private and provisional; no destination files or DB rows are touched. */
export async function createPrivateMigrationMediaStage(approvedParent:string):Promise<PrivateMigrationMediaStage>{
 try{
  if(typeof approvedParent!=='string'||!isAbsolute(approvedParent)||approvedParent.includes('\0'))fail('stage_invalid');
  const parent=resolve(approvedParent),parentIdentity=await privateDirectory(parent),directory=await mkdtemp(join(parent,'reader-media-stage-'),{encoding:'utf8'});
  const identity=await privateDirectory(directory);const capability=Object.freeze({}) as PrivateMigrationMediaStage;
  stages.set(capability,{parent,parentIdentity,directory,identity,phase:'new',files:new Map()});return capability;
 }catch(error){if(error instanceof PrivateMigrationMediaStageError)throw error;return fail('stage_io');}
}
export function claimPrivateMigrationMediaStage(value:PrivateMigrationMediaStage){const item=state(value);if(item.phase!=='new')fail('stage_invalid');item.phase='receiving';}
export async function beginPrivateMigrationMediaFile(value:PrivateMigrationMediaStage,file:SourceSnapshotMediaFileStart){
 const item=state(value);if(item.phase!=='receiving'||item.active||!keyPattern.test(file.storageKey)||item.files.has(file.storageKey)||!Number.isSafeInteger(file.size)||file.size<0)fail('stage_invalid');
 try{await checkDirectory(item);const path=entryPath(item,file.storageKey),handle=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{const stat=await handle.stat({bigint:true});if(!stat.isFile()||stat.nlink!==1n||stat.uid!==uid()||(stat.mode&0o077n)!==0n)fail('stage_changed');item.active={key:file.storageKey,size:0,expected:file.size,hash:createHash('sha256'),handle,identity:{dev:stat.dev,ino:stat.ino}};}catch(error){await handle.close();throw error;}}catch(error){if(error instanceof PrivateMigrationMediaStageError)throw error;fail('stage_io');}
}
export async function writePrivateMigrationMediaChunk(value:PrivateMigrationMediaStage,bytes:Uint8Array){
 const item=state(value),active=item.active;if(item.phase!=='receiving'||!active||!(bytes instanceof Uint8Array)||!bytes.length||active.size+bytes.length>active.expected)fail('stage_invalid');
 try{await checkDirectory(item);let offset=0;while(offset<bytes.length){const written=await active.handle.write(bytes,offset,bytes.length-offset,active.size+offset);if(written.bytesWritten<=0)fail('stage_io');offset+=written.bytesWritten;}active.hash.update(bytes);active.size+=bytes.length;}catch(error){if(error instanceof PrivateMigrationMediaStageError)throw error;fail('stage_io');}
}
export async function finishPrivateMigrationMediaFile(value:PrivateMigrationMediaStage,expectedSha256:string){
 const item=state(value),active=item.active;if(item.phase!=='receiving'||!active||active.size!==active.expected||!shaPattern.test(expectedSha256))fail('stage_invalid');
 try{if(active.hash.digest('hex')!==expectedSha256)fail('stage_integrity');await active.handle.sync();const stat=await active.handle.stat({bigint:true});if(!stat.isFile()||stat.nlink!==1n||stat.size!==BigInt(active.size)||!same(stat,active.identity))fail('stage_changed');await active.handle.close();item.active=undefined;const entry={size:active.size,sha256:expectedSha256,identity:active.identity};await checkEntry(item,active.key,entry);item.files.set(active.key,entry);}catch(error){if(error instanceof PrivateMigrationMediaStageError)throw error;fail('stage_io');}
}
/** Called only after the complete archive was authenticated and its manifest accepted. */
export async function authenticatePrivateMigrationMediaStage(value:PrivateMigrationMediaStage,packet:object,archiveId:string,plaintextSha256:string,files:readonly SourceSnapshotMediaFile[]):Promise<AuthenticatedPrivateMigrationMedia>{
 const item=state(value);if(item.phase!=='receiving'||item.active||!packet||!shaPattern.test(plaintextSha256)||item.files.size!==files.length)fail('stage_invalid');
 const verified=getVerifiedPrivateMigrationPacket(packet as VerifiedPrivateMigrationPacket);if(verified.context.id!==archiveId||verified.archive.plaintextSha256!==plaintextSha256||JSON.stringify(verified.media.files)!==JSON.stringify(files))fail('stage_integrity');
 try{await checkDirectory(item);for(const file of files){const entry=item.files.get(file.storageKey);if(!entry||entry.size!==file.size||entry.sha256!==file.sha256)fail('stage_integrity');await checkEntry(item,file.storageKey,entry);}const names=(await readdir(item.directory)).sort(),expected=[...item.files.keys()].sort();if(names.length!==expected.length||names.some((key,index)=>key!==expected[index]))fail('stage_changed');item.packet=packet;item.archiveId=archiveId;item.archiveSha256=plaintextSha256;item.phase='authenticated';const token=Object.freeze({}) as AuthenticatedPrivateMigrationMedia;authenticated.set(token,item);return token;}catch(error){if(error instanceof PrivateMigrationMediaStageError)throw error;return fail('stage_io');}
}
/** Destination must itself be provisional. complete occurs only after bytes are re-read and hashed.
 * This helper never publishes a file, changes database state or releases a maintenance fence. */
export async function streamAuthenticatedPrivateMigrationMedia(token:AuthenticatedPrivateMigrationMedia,packet:object,key:string,sink:{write(chunk:Uint8Array):Promise<void>;complete():Promise<void>;abort():Promise<void>}){
 const item=token&&authenticated.get(token),entry=item?.files.get(key);if(!item||item.phase!=='authenticated'||item.packet!==packet||!entry||!sink||typeof sink.write!=='function'||typeof sink.complete!=='function'||typeof sink.abort!=='function')fail('stage_invalid');
 let handle:FileHandle|undefined;try{const path=await checkEntry(item,key,entry);handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);const opened=await handle.stat({bigint:true});if(!opened.isFile()||opened.nlink!==1n||opened.size!==BigInt(entry.size)||!same(opened,entry.identity))fail('stage_changed');const hash=createHash('sha256'),buffer=Buffer.alloc(64*1024);let offset=0;while(offset<entry.size){const {bytesRead}=await handle.read(buffer,0,Math.min(buffer.length,entry.size-offset),offset);if(bytesRead<=0)fail('stage_integrity');hash.update(buffer.subarray(0,bytesRead));await sink.write(Buffer.from(buffer.subarray(0,bytesRead)));offset+=bytesRead;}if(hash.digest('hex')!==entry.sha256)fail('stage_integrity');const end=await handle.stat({bigint:true});if(end.size!==opened.size||end.mtimeNs!==opened.mtimeNs||end.ctimeNs!==opened.ctimeNs||!same(end,entry.identity))fail('stage_changed');await checkEntry(item,key,entry);await sink.complete();}catch(error){try{await sink.abort();}catch{}if(error instanceof PrivateMigrationMediaStageError)throw error;fail('stage_io');}finally{await handle?.close().catch(()=>{});}
}
/** Removes only the capability's own direct files; a modified path is never traversed. */
export async function disposePrivateMigrationMediaStage(value:PrivateMigrationMediaStage){
 const item=state(value);try{await item.active?.handle.close();item.active=undefined;await checkDirectory(item);const names=await readdir(item.directory);for(const name of names){if(!keyPattern.test(name))fail('stage_cleanup');const path=entryPath(item,name),stat=await lstat(path,{bigint:true});if(!stat.isFile()||stat.isSymbolicLink()||stat.uid!==uid()||stat.nlink!==1n)fail('stage_cleanup');await unlink(path);}await rmdir(item.directory);item.phase='disposed';}catch(error){if(error instanceof PrivateMigrationMediaStageError)throw error;fail('stage_cleanup');}
}
