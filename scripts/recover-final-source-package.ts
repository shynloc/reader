/** Offline recovery only: original closed receipt + original encrypted artifact.
 * No database, instrumentation, worker, environment secret or network import. */
import {constants,type BigIntStats} from 'node:fs';
import {lstat,realpath,readdir,open,link,unlink,type FileHandle} from 'node:fs/promises';
import {createHash,createHmac,randomUUID,timingSafeEqual} from 'node:crypto';
import {basename,dirname,isAbsolute,join,parse,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {verifyFinalFreezeReceipt,type FreezeFinalReceipt} from '../src/lib/workbench/freeze-store';
import {createFinalSourcePackage,finalSourcePackageLength,verifyFinalSourcePackage} from '../src/lib/workbench/final-source-package';
import {verifyPrivateMigrationPacket,getVerifiedPrivateMigrationPacket} from '../src/lib/workbench/private-migration-packet';
import {offlineRecoverySourceProfile,type OfflineRecoverySchemaProfile} from '../src/lib/workbench/offline-recovery-profiles';
import type {SourceSnapshotArtifactSummary} from '../src/lib/workbench/source-snapshot-control';

const FORMAT='reader-final-source-recovery/1',MARKER='.reader-final-source-recovery',MARKER_TEXT='reader-final-source-recovery-v1\n';
const PROFILE='recovery-profile.json',RECEIPT='closed.json',METADATA='metadata.json',ARCHIVE='archive.rwbs',MASTER='master-key.json',LOCK='.recovery-active',OUTPUT='recovered-final-source.rwbfp';
const INPUTS=[MARKER,PROFILE,RECEIPT,METADATA,ARCHIVE,MASTER],HASH=/^[a-f0-9]{64}$/,UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const PROFILES=['pglite18-15','pglite18-18','pglite18-21','pglite18-22'];
type Code='invalid_options'|'unsafe_root'|'unsafe_input'|'invalid_profile'|'identity_mismatch'|'invalid_receipt'|'invalid_metadata'|'invalid_archive'|'output_exists'|'recovery_busy'|'io_failed'|'publication_unconfirmed'|'cleanup_failed';
export class FinalSourceRecoveryError extends Error{constructor(readonly code:Code){super('Offline final source recovery did not complete ('+code+').');this.name='FinalSourceRecoveryError';}toJSON(){return {code:this.code};}}
const fail=(code:Code):never=>{throw new FinalSourceRecoveryError(code);};
function check(value:unknown,code:Code='invalid_profile'):asserts value{if(!value)fail(code);}
function object(value:unknown,keys:readonly string[]):asserts value is Record<string,unknown>{check(value&&typeof value==='object'&&!Array.isArray(value)&&[null,Object.prototype].includes(Object.getPrototypeOf(value)));const descriptors=Object.getOwnPropertyDescriptors(value);check(Reflect.ownKeys(descriptors).length===keys.length&&keys.every(key=>Object.hasOwn(descriptors,key)&&descriptors[key].enumerable&&Object.hasOwn(descriptors[key],'value')));}
export type FinalSourceRecoveryProfile={format:typeof FORMAT;sourceId:string;bootId:string;instanceId:string;jobId:string;artifactId:string;schemaProfile:OfflineRecoverySchemaProfile};
export type FinalSourceRecoveryOptions={execute:boolean;profile?:string};
export function parseFinalSourceRecoveryOptions(args:readonly string[]):FinalSourceRecoveryOptions{
  let execute=false,profile:string|undefined;const seen=new Set<string>();for(const arg of args){const name=arg.split('=')[0];check(!seen.has(name),'invalid_options');seen.add(name);if(arg==='--execute')execute=true;else if(arg.startsWith('--profile='))profile=arg.slice(10);else fail('invalid_options');}
  if(profile!==undefined)check(isAbsolute(profile)&&basename(profile)===PROFILE&&!profile.includes('\0'),'invalid_options');if(execute)check(profile,'invalid_options');return {execute,...(profile?{profile}:{})};
}
/** Pure plan: ignores paths, never reads files/environment or creates a runtime. */
export function finalSourceRecoveryPlan(){return {format:FORMAT,mode:'plan',executionRequiresExplicitProfile:true,inputs:'fixed-private-marker-root',sourceDatabaseOpened:false,sourceFenceChanged:false,networkUsed:false,plaintextFilesWritten:false,output:'new-encrypted-final-package',steps:['check-private-inputs','authenticate-closed-receipt-and-identity','authenticate-original-archive-and-fixed-schema','bind-all-five-hashes','write-private-staging','verify-encrypted-output','publish-without-overwrite']};}
const stamp=(stat:BigIntStats)=>[stat.dev,stat.ino,stat.mode,stat.nlink,stat.size,stat.mtimeNs,stat.ctimeNs].map(String).join(':');
const inode=(stat:BigIntStats)=>[stat.dev,stat.ino].map(String).join(':');
const samePath=(a:string,b:string)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
function privateOwned(stat:BigIntStats,directory=false,links=1n){check(!stat.isSymbolicLink()&&(directory?stat.isDirectory():stat.isFile()&&stat.nlink===links),'unsafe_input');if(process.platform!=='win32')check((stat.mode&0o077n)===0n&&(typeof process.getuid!=='function'||stat.uid===BigInt(process.getuid())),'unsafe_input');}
async function checkedRoot(profilePath:string){
  check(isAbsolute(profilePath)&&basename(profilePath)===PROFILE,'invalid_options');const absolute=resolve(dirname(profilePath));check(absolute!==parse(absolute).root,'unsafe_root');const prefix=parse(absolute).root,parts=absolute.slice(prefix.length).split(/[\\/]/).filter(Boolean);let path=prefix;
  // Public ancestors such as /tmp or Windows profile folders are allowed. Every
  // ancestor still must be a real directory; only the final marker root must be private.
  for(const part of parts){path=join(path,part);const stat=await lstat(path,{bigint:true});check(stat.isDirectory()&&!stat.isSymbolicLink(),'unsafe_root');}
  const canonical=await realpath(absolute),stat=await lstat(canonical,{bigint:true});privateOwned(stat,true);return {path:canonical,stat};
}
type Root=Awaited<ReturnType<typeof checkedRoot>>;
async function stableRoot(root:Root){const stat=await lstat(root.path,{bigint:true});privateOwned(stat,true);check(inode(stat)===inode(root.stat)&&samePath(await realpath(root.path),root.path),'unsafe_root');}
type Input={path:string;before:BigIntStats;handle:FileHandle};
async function checkedInput(root:Root,name:string,max:number):Promise<Input>{
  check(INPUTS.includes(name),'unsafe_input');await stableRoot(root);const path=join(root.path,name),before=await lstat(path,{bigint:true});privateOwned(before);check(before.size>0n&&before.size<=BigInt(max)&&samePath(await realpath(path),path),'unsafe_input');
  const handle=await open(path,constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW));try{check(stamp(await handle.stat({bigint:true}))===stamp(before),'unsafe_input');return {path,before,handle};}catch(error){await handle.close();throw error;}
}
async function stableInput(root:Root,input:Input){await stableRoot(root);check(stamp(await input.handle.stat({bigint:true}))===stamp(input.before)&&stamp(await lstat(input.path,{bigint:true}))===stamp(input.before)&&samePath(await realpath(input.path),input.path),'unsafe_input');}
async function* inputChunks(root:Root,input:Input){let position=0;const size=Number(input.before.size);while(position<size){const buffer=Buffer.alloc(Math.min(64*1024,size-position)),part=await input.handle.read(buffer,0,buffer.length,position);check(part.bytesRead>0&&part.bytesRead<=buffer.length,'unsafe_input');position+=part.bytesRead;yield buffer.subarray(0,part.bytesRead);}await stableInput(root,input);}
async function bytes(root:Root,input:Input){const parts:Buffer[]=[];for await(const chunk of inputChunks(root,input))parts.push(chunk);return Buffer.concat(parts);}
function json(raw:Buffer){try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw)) as unknown;}catch{fail('invalid_profile');}}
function profile(value:unknown):FinalSourceRecoveryProfile{object(value,['format','sourceId','bootId','instanceId','jobId','artifactId','schemaProfile']);check(value.format===FORMAT&&typeof value.sourceId==='string'&&HASH.test(value.sourceId)&&['bootId','instanceId','jobId','artifactId'].every(key=>typeof value[key]==='string'&&UUID.test(value[key] as string))&&typeof value.schemaProfile==='string'&&PROFILES.includes(value.schemaProfile));return value as unknown as FinalSourceRecoveryProfile;}
function master(value:unknown){object(value,['format','masterKey']);check(value.format==='reader-source-master-key/1'&&typeof value.masterKey==='string'&&value.masterKey.length>=32&&value.masterKey.length<=30000,'unsafe_input');return value.masterKey;}
function metadata(value:unknown,key:string){
  object(value,['version','id','ownerId','namespace','summary','signature']);check(value.version===1&&typeof value.id==='string'&&UUID.test(value.id)&&typeof value.ownerId==='string'&&value.ownerId.length>0&&value.ownerId.length<=128&&typeof value.namespace==='string'&&HASH.test(value.namespace)&&typeof value.signature==='string'&&HASH.test(value.signature),'invalid_metadata');
  const {signature,...unsigned}=value,seed=createHash('sha256').update(key).digest(),macKey=createHmac('sha256',seed).update('reader-workbench:source-snapshot:metadata:v1').digest();seed.fill(0);
  try{const expected=createHmac('sha256',macKey).update(JSON.stringify(unsigned)).digest();check(timingSafeEqual(Buffer.from(signature,'hex'),expected),'invalid_metadata');}finally{macKey.fill(0);}
  return {id:value.id,ownerId:value.ownerId,namespace:value.namespace,summary:value.summary as SourceSnapshotArtifactSummary};
}
async function syncDirectory(path:string){if(process.platform==='win32')return;const handle=await open(path,constants.O_RDONLY|constants.O_DIRECTORY);try{await handle.sync();}finally{await handle.close();}}
async function writeAll(handle:FileHandle,buffer:Uint8Array,position:number){let offset=0;while(offset<buffer.length){const result=await handle.write(buffer,offset,buffer.length-offset,position+offset);check(result.bytesWritten>0&&result.bytesWritten<=buffer.length-offset,'io_failed');offset+=result.bytesWritten;}}
export type FinalSourceRecoveryResult={format:typeof FORMAT;mode:'execute';completed:true;receiptVerified:true;sourceArchiveVerified:true;originalCiphertextPreserved:true;sourceDatabaseOpened:false;sourceFenceChanged:false;plaintextFilesWritten:false;outputSha256:string;durability:'file-and-directory-fsync'|'file-fsync-windows-directory-sync-unavailable'};

export async function recoverFinalSourcePackage(profilePath:string):Promise<FinalSourceRecoveryResult>{
  let root:Root|undefined,staging:string|undefined,stagingInode:string|undefined,output:FileHandle|undefined,lock:FileHandle|undefined,lockInode:string|undefined,publicationAttempted=false;const inputs:Input[]=[];
  try{
    root=await checkedRoot(profilePath);const names=await readdir(root.path);if(names.includes(OUTPUT))fail('output_exists');if(names.includes(LOCK))fail('recovery_busy');check(names.length===INPUTS.length&&names.every(name=>INPUTS.includes(name)),'unsafe_root');
    const read=async(name:string,max:number)=>{const input=await checkedInput(root!,name,max);inputs.push(input);return input;};
    check((await bytes(root,await read(MARKER,128))).toString('utf8')===MARKER_TEXT,'unsafe_root');
    const selected=profile(json(await bytes(root,await read(PROFILE,4096)))),key=master(json(await bytes(root,await read(MASTER,200000))));
    const receipt=json(await bytes(root,await read(RECEIPT,32768)));check(verifyFinalFreezeReceipt(receipt,{masterKey:key,sourceId:selected.sourceId}),'invalid_receipt');const closed=receipt as FreezeFinalReceipt;
    check(closed.bootId===selected.bootId&&closed.instanceId===selected.instanceId&&closed.jobId===selected.jobId&&closed.snapshot.artifactId===selected.artifactId,'identity_mismatch');
    const meta=metadata(json(await bytes(root,await read(METADATA,32768))),key);check(meta.id===selected.artifactId,'identity_mismatch');
    const expectedLength=finalSourcePackageLength({masterKey:key,expectedSourceId:selected.sourceId,receipt:closed,snapshot:meta.summary});
    const encrypted=await read(ARCHIVE,1024*1024*1024),cipher=createHash('sha256');
    async function* cipherSource(){for await(const chunk of inputChunks(root!,encrypted)){cipher.update(chunk);yield chunk;}}
    let packet;try{packet=await verifyPrivateMigrationPacket({source:cipherSource(),masterKey:key,trustedSourceSchemas:[offlineRecoverySourceProfile(selected.schemaProfile)]});}catch{fail('invalid_archive');}check(packet,'invalid_archive');
    const actual=getVerifiedPrivateMigrationPacket(packet),summary=meta.summary;
    check(cipher.digest('hex')===closed.snapshot.cipherSha256&&Number(encrypted.before.size)===summary.archive.bytes&&packet.plaintextSha256===closed.snapshot.plaintextSha256&&packet.databaseSha256===closed.snapshot.databaseSha256&&packet.schemaSha256===closed.snapshot.schemaSha256,'invalid_archive');
    check(actual.context.id===meta.id&&actual.context.ownerId===meta.ownerId&&actual.context.namespace===meta.namespace&&actual.archive.header.id===meta.id&&actual.archive.header.createdAt===summary.createdAt&&actual.archive.frames===summary.archive.frames&&packet.tableCount===summary.database.tables&&packet.rowCount===summary.database.rows&&packet.mediaFiles===summary.media.files&&packet.mediaBytes===summary.media.bytes&&actual.media.summary.referencedFiles===summary.media.referenced&&actual.media.summary.unreferencedFiles===summary.media.unreferenced,'invalid_archive');
    await stableRoot(root);lock=await open(join(root.path,LOCK),constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|(process.platform==='win32'?0:constants.O_NOFOLLOW),0o600);privateOwned(await lock.stat({bigint:true}));lockInode=inode(await lock.stat({bigint:true}));await writeAll(lock,Buffer.from(FORMAT+'\n'),0);await lock.sync();
    staging=join(root.path,'.pending-recovered-'+randomUUID()+'.rwbfp');output=await open(staging,constants.O_RDWR|constants.O_CREAT|constants.O_EXCL|(process.platform==='win32'?0:constants.O_NOFOLLOW),0o600);privateOwned(await output.stat({bigint:true}));stagingInode=inode(await output.stat({bigint:true}));
    let written=0;const digest=createHash('sha256');for await(const chunk of createFinalSourcePackage({source:inputChunks(root,encrypted),masterKey:key,expectedSourceId:selected.sourceId,receipt:closed,snapshot:summary})){await writeAll(output,chunk,written);written+=chunk.length;digest.update(chunk);}
    check(written===expectedLength&&Number((await output.stat({bigint:true})).size)===written,'io_failed');await output.sync();
    const staged:Input={path:staging,before:await output.stat({bigint:true}),handle:output};
    const verified=await verifyFinalSourcePackage({source:inputChunks(root,staged),masterKey:key,expectedSourceId:selected.sourceId,sink:{async write(){},async complete(){},async abort(){}}});
    check(JSON.stringify(verified.receipt)===JSON.stringify(closed)&&verified.snapshot.archive.cipherHash===summary.archive.cipherHash,'io_failed');
    for(const input of inputs)await stableInput(root,input);await stableInput(root,staged);await output.close();output=undefined;await stableRoot(root);
    const destination=join(root.path,OUTPUT);publicationAttempted=true;await link(staging,destination);
    for(const path of [staging,destination]){const stat=await lstat(path,{bigint:true});privateOwned(stat,false,2n);check(inode(stat)===stagingInode&&samePath(await realpath(path),path),'publication_unconfirmed');}
    await unlink(staging);staging=undefined;await syncDirectory(root.path);const completed=await lstat(destination,{bigint:true});privateOwned(completed);check(inode(completed)===stagingInode&&Number(completed.size)===written,'publication_unconfirmed');
    const result:FinalSourceRecoveryResult={format:FORMAT,mode:'execute',completed:true,receiptVerified:true,sourceArchiveVerified:true,originalCiphertextPreserved:true,sourceDatabaseOpened:false,sourceFenceChanged:false,plaintextFilesWritten:false,outputSha256:digest.digest('hex'),durability:process.platform==='win32'?'file-fsync-windows-directory-sync-unavailable':'file-and-directory-fsync'};return result;
  }catch(error){if(publicationAttempted)fail('publication_unconfirmed');throw error instanceof FinalSourceRecoveryError?new FinalSourceRecoveryError(error.code):new FinalSourceRecoveryError('io_failed');}
  finally{
    let cleanupFailed=false;for(const input of inputs)try{await input.handle.close();}catch{cleanupFailed=true;}if(output)try{await output.close();}catch{cleanupFailed=true;}
    // Once publication was attempted, an ambiguous filesystem result is reconciled
    // offline. Never erase a possibly successful link or its encrypted staging inode.
    if(root&&staging&&!publicationAttempted)try{await stableRoot(root);const stat=await lstat(staging,{bigint:true});privateOwned(stat);check(inode(stat)===stagingInode,'cleanup_failed');await unlink(staging);}catch{cleanupFailed=true;}
    if(lock)try{await lock.close();const held=root;check(held,'cleanup_failed');await stableRoot(held);const path=join(held.path,LOCK),stat=await lstat(path,{bigint:true});privateOwned(stat);check(inode(stat)===lockInode,'cleanup_failed');await unlink(path);await syncDirectory(held.path);}catch{cleanupFailed=true;}
    if(cleanupFailed)fail(publicationAttempted?'publication_unconfirmed':'cleanup_failed');
  }
}
export async function finalSourceRecoveryMain(args:readonly string[]){const options=parseFinalSourceRecoveryOptions(args);return options.execute?recoverFinalSourcePackage(options.profile!):finalSourceRecoveryPlan();}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){finalSourceRecoveryMain(process.argv.slice(2)).then(result=>process.stdout.write(JSON.stringify(result)+'\n')).catch(error=>{const fixed=error instanceof FinalSourceRecoveryError?error:new FinalSourceRecoveryError('io_failed');process.stderr.write(JSON.stringify({format:FORMAT,completed:false,code:fixed.code})+'\n');process.exitCode=1;});}
