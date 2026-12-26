import {createHash,createHmac,timingSafeEqual} from 'node:crypto';
import {constants,type BigIntStats} from 'node:fs';
import {link,lstat,mkdir,open,readdir,realpath,unlink,type FileHandle} from 'node:fs/promises';
import {basename,dirname,join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {getAuthenticatedPacketMedia,getVerifiedPrivateMigrationPacket,type VerifiedPrivateMigrationPacket} from './private-migration-packet';
import {streamAuthenticatedPrivateMigrationMedia} from './private-migration-media-stage';
import {createPrivateMediaInstallPlan,createPrivateMediaPending,privateMediaInventorySha256,reconcilePrivateMediaPending,type PrivateMediaInstallPlan,type PrivateMediaPending} from './private-migration-media-plan';

const KEY=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(?:png|jpg|webp|gif)$/;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HASH=/^[a-f0-9]{64}$/;
type Fixture={root:string;nonce:string};
type StageContext={root:string;media:string;identity:string;mediaIdentity:string;nonce:string};
type Journal={format:'reader-private-media-fixture-intent/1';operationId:string;fixtureNonce:string;pending:PrivateMediaPending;mac:string};
type Options={fixture:Fixture;operationId:string;packet:VerifiedPrivateMigrationPacket;plan:PrivateMediaInstallPlan;beforeDatabaseSha256:string;afterDatabaseSha256:string;journalKey:string};
export class FixtureMediaInstallError extends Error{constructor(readonly code:'invalid'|'changed'|'exists'|'io'|'intent_invalid'){super('Private media fixture install failed ('+code+').');this.name='FixtureMediaInstallError';}}
function fail(code:FixtureMediaInstallError['code']):never{throw new FixtureMediaInstallError(code);}
function own(stat:BigIntStats,directory=false){if(process.platform==='win32'||typeof process.getuid!=='function'||stat.uid!==BigInt(process.getuid())||(stat.mode&0o077n)!==0n||stat.isSymbolicLink()||(directory?!stat.isDirectory():!stat.isFile()||stat.nlink!==1n))fail('changed');}
const identity=(stat:BigIntStats)=>String(stat.dev)+':'+String(stat.ino);
async function fixtureContext(fixture:Fixture):Promise<StageContext>{
 if(!fixture||typeof fixture.root!=='string'||!HASH.test(fixture.nonce))fail('invalid');const root=resolve(fixture.root),temporary=await realpath(tmpdir());
 if(root!==fixture.root||dirname(root)!==temporary||!basename(root).startsWith('reader-private-release-'+fixture.nonce.slice(0,24)+'-'))fail('invalid');
 const rootStat=await lstat(root,{bigint:true});own(rootStat,true);if(await realpath(root)!==root)fail('changed');
 const marker=join(root,'.reader-private-release-fixture'),markerStat=await lstat(marker,{bigint:true});own(markerStat);const handle=await open(marker,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{const opened=await handle.stat({bigint:true});if(identity(opened)!==identity(markerStat)||opened.size!==65n||(await handle.readFile('utf8'))!==fixture.nonce+'\n')fail('invalid');}finally{await handle.close();}
 const media=join(root,'media'),mediaStat=await lstat(media,{bigint:true});own(mediaStat,true);if(await realpath(media)!==media||mediaStat.dev!==rootStat.dev)fail('changed');return {root,media,identity:identity(rootStat),mediaIdentity:identity(mediaStat),nonce:fixture.nonce};
}
/** Candidate identity derived from an existing explicitly marked fixture only. */
export async function privateMediaFixtureTargetIdentity(fixture:Fixture){const context=await fixtureContext(fixture);return createHash('sha256').update(context.identity+':'+context.mediaIdentity+':'+context.nonce).digest('hex');}
async function checkContext(context:StageContext){const root=await lstat(context.root,{bigint:true}),media=await lstat(context.media,{bigint:true});own(root,true);own(media,true);if(identity(root)!==context.identity||identity(media)!==context.mediaIdentity||await realpath(context.root)!==context.root||await realpath(context.media)!==context.media)fail('changed');}
async function syncDirectory(path:string){const directory=await open(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{await directory.sync();}finally{await directory.close();}}
async function readFileDigest(path:string,allowTwoLinks=false){
 const original=await lstat(path,{bigint:true});if(!original.isFile()||original.isSymbolicLink()||original.uid!==BigInt(process.getuid!())||(original.mode&0o077n)!==0n||(!allowTwoLinks&&original.nlink!==1n)||(allowTwoLinks&&original.nlink!==1n&&original.nlink!==2n))fail('changed');
 const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{const first=await handle.stat({bigint:true});if(identity(first)!==identity(original)||first.size!==original.size)fail('changed');const hash=createHash('sha256'),buffer=Buffer.alloc(64*1024);let offset=0;for(;;){const {bytesRead}=await handle.read(buffer,0,buffer.length,offset);if(!bytesRead)break;hash.update(buffer.subarray(0,bytesRead));offset+=bytesRead;}const last=await handle.stat({bigint:true});if(identity(last)!==identity(first)||last.size!==first.size||last.mtimeNs!==first.mtimeNs||last.ctimeNs!==first.ctimeNs||BigInt(offset)!==first.size)fail('changed');return {size:offset,sha256:hash.digest('hex')};}finally{await handle.close();}
}
async function inventory(context:StageContext,allowTwoLinks=false){await checkContext(context);const names=(await readdir(context.media)).sort();if(names.length>100000||names.some(name=>!KEY.test(name)))fail('changed');const files=[];for(const storageKey of names){const item=await readFileDigest(join(context.media,storageKey),allowTwoLinks);files.push({storageKey,...item});}await checkContext(context);return {files,sha256:privateMediaInventorySha256(files)};}
function mac(key:string,body:Omit<Journal,'mac'>){if(typeof key!=='string'||key.length<32||key.length>30000)fail('invalid');const material=createHash('sha256').update(key).digest();try{return createHmac('sha256',material).update('reader-private-media-fixture-intent/1\0').update(JSON.stringify(body)).digest('hex');}finally{material.fill(0);}}
function journalFile(context:StageContext,id:string){if(!UUID.test(id))fail('invalid');return join(context.root,'media-intent-'+id+'.json');}
async function writeIntent(context:StageContext,id:string,pending:PrivateMediaPending,key:string){
 const body:Omit<Journal,'mac'>={format:'reader-private-media-fixture-intent/1',operationId:id,fixtureNonce:context.nonce,pending},record:Journal={...body,mac:mac(key,body)},path=journalFile(context,id);let handle:FileHandle|undefined;
 try{await checkContext(context);handle=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);await handle.writeFile(JSON.stringify(record));await handle.sync();await handle.close();handle=undefined;await syncDirectory(context.root);}catch(error){await handle?.close().catch(()=>{});if((error as NodeJS.ErrnoException)?.code==='EEXIST')fail('exists');if(error instanceof FixtureMediaInstallError)throw error;fail('io');}
}
async function readIntent(context:StageContext,id:string,key:string):Promise<Journal>{
 const path=journalFile(context,id),stat=await lstat(path,{bigint:true});own(stat);if(stat.size<1n||stat.size>65536n)fail('intent_invalid');const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{const opened=await handle.stat({bigint:true});if(identity(opened)!==identity(stat)||opened.size!==stat.size)fail('intent_invalid');const record=JSON.parse(await handle.readFile('utf8')) as Journal;if(!record||record.format!=='reader-private-media-fixture-intent/1'||record.operationId!==id||record.fixtureNonce!==context.nonce||typeof record.mac!=='string'||!HASH.test(record.mac))fail('intent_invalid');const {mac:signature,...body}=record,expected=mac(key,body);if(!timingSafeEqual(Buffer.from(signature,'hex'),Buffer.from(expected,'hex')))fail('intent_invalid');await handle.sync();await syncDirectory(context.root);return record;}catch(error){if(error instanceof FixtureMediaInstallError)throw error;return fail('intent_invalid');}finally{await handle.close();}
}
/** Shared POSIX file kernel. Its caller is responsible for an independently
 * authenticated durable intent and a continuous authority guard. No public
 * endpoint accepts a caller-supplied guard or arbitrary destination. */
async function installMediaFileCore(options:{media:NonNullable<ReturnType<typeof getAuthenticatedPacketMedia>>;packet:VerifiedPrivateMigrationPacket;file:{storageKey:string;size:number;sha256:string};stageDirectory:string;mediaDirectory:string;guard:()=>Promise<void>}){
 const {media,packet,file,stageDirectory,mediaDirectory,guard}=options;if(!KEY.test(file.storageKey))fail('invalid');await guard();const stagePath=join(stageDirectory,file.storageKey),finalPath=join(mediaDirectory,file.storageKey);let writer:FileHandle|undefined,position=0;
 await streamAuthenticatedPrivateMigrationMedia(media,packet,file.storageKey,{async write(bytes){await guard();if(!writer)writer=await open(stagePath,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);let offset=0;while(offset<bytes.length){const result=await writer.write(bytes,offset,bytes.length-offset,position+offset);if(result.bytesWritten<=0)fail('io');offset+=result.bytesWritten;}position+=bytes.length;},async complete(){await guard();if(!writer)writer=await open(stagePath,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);await writer.sync();await writer.close();writer=undefined;},async abort(){await writer?.close();writer=undefined;}});
 const staged=await readFileDigest(stagePath);if(staged.size!==file.size||staged.sha256!==file.sha256)fail('changed');await syncDirectory(stageDirectory);await guard();await link(stagePath,finalPath);await syncDirectory(mediaDirectory);await guard();await unlink(stagePath);await syncDirectory(stageDirectory);await guard();
}
/** Fixture-only file application. A durable signed intent precedes all changes;
 * a failed or ambiguous operation is never retried or rolled back automatically.
 * Database, production gate and production release permissions are not touched. */
export async function installPrivateMediaInFixture(options:Options){
 let context:StageContext;try{context=await fixtureContext(options.fixture);}catch(error){if(error instanceof FixtureMediaInstallError)throw error;return fail('io');}
 const data=getVerifiedPrivateMigrationPacket(options.packet),media=getAuthenticatedPacketMedia(options.packet);if(!media||options.plan.packetId!==options.packet.id||options.plan.packetPlaintextSha256!==options.packet.plaintextSha256||options.plan.targetIdentitySha256!==createHash('sha256').update(context.identity+':'+context.mediaIdentity+':'+context.nonce).digest('hex'))fail('invalid');
 const pending=createPrivateMediaPending(options.plan,options.beforeDatabaseSha256,options.afterDatabaseSha256),before=await inventory(context);if(before.sha256!==pending.beforeMediaSha256)fail('changed');const rebuilt=createPrivateMediaInstallPlan(options.packet,{targetIdentitySha256:options.plan.targetIdentitySha256,targetFiles:before.files,approvedUnreferenced:options.plan.unreferencedFiles});if(rebuilt.planSha256!==options.plan.planSha256)fail('invalid');await writeIntent(context,options.operationId,pending,options.journalKey);
 const stage=join(context.root,'media-stage-'+options.operationId);try{await mkdir(stage,{mode:0o700});const stageStat=await lstat(stage,{bigint:true});own(stageStat,true);if(stageStat.dev!==(await lstat(context.media,{bigint:true})).dev||await realpath(stage)!==stage)fail('changed');await syncDirectory(context.root);const stageIdentity=identity(stageStat),guard=async()=>{await checkContext(context);const current=await lstat(stage,{bigint:true});own(current,true);if(identity(current)!==stageIdentity||await realpath(stage)!==stage)fail('changed');};
  for(const file of data.media.files)await installMediaFileCore({media,packet:options.packet,file,stageDirectory:stage,mediaDirectory:context.media,guard});
  const after=await inventory(context);if(after.sha256!==pending.afterMediaSha256)fail('changed');return {status:'media-installed-database-unconfirmed' as const,operationId:options.operationId,pending,mediaSha256:after.sha256,automaticRetry:false,productionReleaseReady:false};
 }catch(error){if(error instanceof FixtureMediaInstallError)throw error;return fail('io');}
}
/** An observer supplies the independently read DB hash. This never repairs files,
 * alters the journal, removes a fence or says that an unknown commit succeeded. */
export async function inspectPrivateMediaFixture(options:{fixture:Fixture;operationId:string;journalKey:string;observedDatabaseSha256:string}){
 const context=await fixtureContext(options.fixture),journal=await readIntent(context,options.operationId,options.journalKey),actual=await inventory(context,true),pending=journal.pending,stage=join(context.root,'media-stage-'+options.operationId);let stagingIncomplete=false;try{const stat=await lstat(stage,{bigint:true});own(stat,true);if(await realpath(stage)!==stage)fail('changed');stagingIncomplete=(await readdir(stage)).length>0;}catch(error){if((error as NodeJS.ErrnoException)?.code!=='ENOENT')throw error;}
 const targetIdentitySha256=createHash('sha256').update(context.identity+':'+context.mediaIdentity+':'+context.nonce).digest('hex');if(targetIdentitySha256!==pending.targetIdentitySha256)fail('changed');const result=reconcilePrivateMediaPending(pending,{planSha256:pending.planSha256,sourcePacketId:pending.sourcePacketId,targetIdentitySha256,databaseSha256:options.observedDatabaseSha256,mediaSha256:actual.sha256});return {...result,status:stagingIncomplete?'diverged' as const:result.status,stagingIncomplete,mediaSha256:actual.sha256,productionReleaseReady:false as const};
}
