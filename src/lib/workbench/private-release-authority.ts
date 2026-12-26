import {constants,type BigIntStats} from 'node:fs';
import {lstat,open,readdir,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {basename,dirname,isAbsolute,join} from 'node:path';
import {verifyFinalSourcePackage} from './final-source-package';
import {getVerifiedPrivateMigrationPacket,verifyPrivateMigrationPacket,privateMigrationPacketAcceptsMaster,type VerifiedPrivateMigrationPacket} from './private-migration-packet';
import {privateReleaseSourceProfiles} from './private-release-schema';
import type {SourceSnapshotDatabase,SourceSnapshotQuery} from './source-snapshot';

type Code='invalid_review'|'final_source_invalid'|'zero_media_required'|'source_capability_required'|'target_capability_required'|'target_identity_mismatch'|'rehearsal_target_required'|'media_root_invalid'|'core_permit_required';
export class PrivateReleaseAuthorityError extends Error{constructor(readonly code:Code){super('Private release authority refused ('+code+').');this.name='PrivateReleaseAuthorityError';}toJSON(){return {code:this.code};}}
function fail(code:Code):never{throw new PrivateReleaseAuthorityError(code);}
function check(value:unknown,code:Code):asserts value{if(!value)fail(code);}
const HASH=/^[a-f0-9]{64}$/,UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export function privateReleaseFingerprint(value:unknown):string{const canonical=(value:unknown):string=>{if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical((value as Record<string,unknown>)[key])).join(',')+'}';const result=JSON.stringify(value);check(result!==undefined,'invalid_review');return result;};return createHash('sha256').update(canonical(value)).digest('hex');}
function record(value:unknown,keys:readonly string[]):asserts value is Record<string,unknown>{check(value&&typeof value==='object'&&!Array.isArray(value)&&[null,Object.prototype].includes(Object.getPrototypeOf(value)),'invalid_review');const properties=Object.getOwnPropertyDescriptors(value);check(Reflect.ownKeys(properties).length===keys.length&&keys.every(key=>properties[key]?.enumerable&&Object.hasOwn(properties[key],'value')),'invalid_review');}
export type PrivateReleaseSourceReview={sourceId:string;bootId:string;instanceId:string;jobId:string;receiptSha256:string;artifactId:string;cipherSha256:string;plaintextSha256:string;databaseSha256:string;schemaSha256:string};
export type PrivateReleaseTargetIdentity={databaseName:'reader';databaseOid:string;systemIdentifier:string;serverVersion:string;role:'reader'};
export type PrivateReleaseFixtureReview={root:string;nonce:string;port:number};
declare const sourceBrand:unique symbol,targetBrand:unique symbol,permitBrand:unique symbol;
export type VerifiedPrivateReleaseSource={readonly format:'reader-final-release-source/1';readonly fingerprint:string;readonly [sourceBrand]:true};
export type VerifiedPrivateReleaseTarget={readonly format:'reader-rehearsal-release-target/1';readonly fingerprint:string;readonly [targetBrand]:true};
export type PrivateReleaseCorePermit={readonly format:'reader-private-release-core-permit/1';readonly [permitBrand]:true};
type Source=Readonly<{packet:VerifiedPrivateMigrationPacket;master:string;review:PrivateReleaseSourceReview;prepareOnly:boolean}>;
type Target={database:SourceSnapshotDatabase;expected:PrivateReleaseTargetIdentity;fixture:PrivateReleaseFixtureReview;root:string;media:string;rootInode:string;mediaInode:string;beforeCommit?:(result:unknown)=>Promise<void>};
type Permit={source:Source;target:Target;mode:'read-only'|'locked-plan'|'apply'};
const sources=new WeakMap<object,Source>(),targets=new WeakMap<object,Target>(),permits=new WeakMap<object,Permit>();
export function validatePrivateReleaseSourceReview(value:unknown):PrivateReleaseSourceReview{
  record(value,['sourceId','bootId','instanceId','jobId','receiptSha256','artifactId','cipherSha256','plaintextSha256','databaseSha256','schemaSha256']);
  check(['sourceId','receiptSha256','cipherSha256','plaintextSha256','databaseSha256','schemaSha256'].every(key=>typeof value[key]==='string'&&HASH.test(value[key] as string))&&['bootId','instanceId','jobId','artifactId'].every(key=>typeof value[key]==='string'&&UUID.test(value[key] as string)),'invalid_review');return Object.freeze({...value}) as PrivateReleaseSourceReview;
}
export function validatePrivateReleaseTargetIdentity(value:unknown):PrivateReleaseTargetIdentity{
  record(value,['databaseName','databaseOid','systemIdentifier','serverVersion','role']);check(value.databaseName==='reader'&&value.role==='reader'&&typeof value.databaseOid==='string'&&/^[1-9]\d{0,9}$/.test(value.databaseOid)&&typeof value.systemIdentifier==='string'&&/^[1-9]\d{0,19}$/.test(value.systemIdentifier)&&typeof value.serverVersion==='string'&&/^16\d{4}$/.test(value.serverVersion),'invalid_review');return Object.freeze({...value}) as PrivateReleaseTargetIdentity;
}
export function validatePrivateReleaseFixtureReview(value:unknown):PrivateReleaseFixtureReview{
  record(value,['root','nonce','port']);check(typeof value.root==='string'&&isAbsolute(value.root)&&typeof value.nonce==='string'&&HASH.test(value.nonce)&&Number.isInteger(value.port)&&Number(value.port)>=1024&&Number(value.port)<=65535&&!['4180','5588'].includes(String(value.port)),'invalid_review');return Object.freeze({...value}) as PrivateReleaseFixtureReview;
}
export async function verifyPrivateReleaseSource(options:{source:AsyncIterable<Uint8Array>;masterKey:string;expected:PrivateReleaseSourceReview;signal?:AbortSignal}):Promise<VerifiedPrivateReleaseSource>{
  const expected=validatePrivateReleaseSourceReview(options.expected),encrypted:Buffer[]=[];let bytes=0;
  try{
    const result=await verifyFinalSourcePackage({source:options.source,masterKey:options.masterKey,expectedSourceId:expected.sourceId,signal:options.signal,sink:{async write(value){bytes+=value.byteLength;check(bytes<=128*1024*1024,'final_source_invalid');encrypted.push(Buffer.from(value));},async complete(){},async abort(){for(const part of encrypted)part.fill(0);encrypted.length=0;}}});
    const receipt=result.receipt;check(privateReleaseFingerprint(receipt)===expected.receiptSha256&&receipt.bootId===expected.bootId&&receipt.instanceId===expected.instanceId&&receipt.jobId===expected.jobId&&receipt.snapshot.artifactId===expected.artifactId&&['cipherSha256','plaintextSha256','databaseSha256','schemaSha256'].every(key=>receipt.snapshot[key as keyof typeof receipt.snapshot]===expected[key as keyof PrivateReleaseSourceReview]),'final_source_invalid');
    async function* source(){for(const part of encrypted)yield part;}
    const packet=await verifyPrivateMigrationPacket({source:source(),masterKey:options.masterKey,trustedSourceSchemas:privateReleaseSourceProfiles,signal:options.signal});
    check(packet.id===expected.artifactId&&packet.plaintextSha256===expected.plaintextSha256&&packet.databaseSha256===expected.databaseSha256&&packet.schemaSha256===expected.schemaSha256,'final_source_invalid');
    const data=getVerifiedPrivateMigrationPacket(packet),records=data.tables.find(table=>table.name==='wb_records')!,kind=records.columns.findIndex(column=>column.name==='kind');
    check(packet.mediaFiles===0&&packet.mediaBytes===0&&data.media.summary.assetReferences===0&&data.media.summary.archivedAssetReferences===0&&data.media.summary.fileCount===0&&data.media.summary.totalBytes===0&&!records.rows.some(row=>row[kind]==='assets'),'zero_media_required');
    const capability=Object.freeze({format:'reader-final-release-source/1' as const,fingerprint:privateReleaseFingerprint(expected)}) as VerifiedPrivateReleaseSource;sources.set(capability,Object.freeze({packet,master:options.masterKey,review:expected,prepareOnly:false}));return capability;
  }catch(error){if(error instanceof PrivateReleaseAuthorityError)throw error;throw new PrivateReleaseAuthorityError('final_source_invalid');}
  finally{for(const part of encrypted)part.fill(0);}
}
/** A completely authenticated media source may authorize only schema preparation.
 * It never weakens the v2 zero-media restore contract. The same packet, original
 * master and final receipt stay bound; no caller can supply raw bytes as proof. */
export async function createPrepareOnlySourceFromMedia(source:import('./production-media-authority').VerifiedProductionMediaSource):Promise<VerifiedPrivateReleaseSource>{
  try{
    const {getProductionMediaSource}=await import('./production-media-authority');
    const {getPrivateReleaseMediaCandidate}=await import('./private-release-media-candidate');
    const media=getProductionMediaSource(source),candidate=media.candidate,origin=getPrivateReleaseMediaCandidate(candidate),packet=getVerifiedPrivateMigrationPacket(candidate.packet);
    const review=validatePrivateReleaseSourceReview(origin.review),fingerprint=privateReleaseFingerprint(review);
    check(source.fingerprint===fingerprint&&packet.context.id===review.artifactId&&packet.archive.plaintextSha256===review.plaintextSha256&&candidate.packet.databaseSha256===review.databaseSha256&&candidate.packet.schemaSha256===review.schemaSha256&&privateMigrationPacketAcceptsMaster(candidate.packet,origin.master),'final_source_invalid');
    const capability=Object.freeze({format:'reader-final-release-source/1' as const,fingerprint}) as VerifiedPrivateReleaseSource;
    sources.set(capability,Object.freeze({packet:candidate.packet,master:origin.master,review,prepareOnly:true}));return capability;
  }catch(error){if(error instanceof PrivateReleaseAuthorityError)throw error;throw new PrivateReleaseAuthorityError('final_source_invalid');}
}
const inode=(stat:BigIntStats)=>[stat.dev,stat.ino,stat.mode,stat.uid,stat.gid].map(String).join(':');
function owned(stat:BigIntStats,directory=false){check(!stat.isSymbolicLink()&&(directory?stat.isDirectory():stat.isFile()&&stat.nlink===1n),'media_root_invalid');if(process.platform!=='win32')check((stat.mode&0o077n)===0n&&stat.uid===BigInt(process.getuid!()),'media_root_invalid');}
async function targetRoots(fixture:PrivateReleaseFixtureReview){
  const root=await realpath(fixture.root),temporary=await realpath(tmpdir()),rootStat=await lstat(fixture.root,{bigint:true});owned(rootStat,true);check(dirname(root).toLowerCase()===temporary.toLowerCase()&&basename(root).startsWith('reader-private-release-'+fixture.nonce.slice(0,24)+'-')&&root.toLowerCase()===fixture.root.toLowerCase(),'rehearsal_target_required');
  const file=join(root,'.reader-private-release-fixture'),stat=await lstat(file,{bigint:true});owned(stat);check(stat.size===65n,'rehearsal_target_required');const marker=await open(file,constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW));
  try{check(inode(await marker.stat({bigint:true}))===inode(stat)&&(await marker.readFile('utf8'))===fixture.nonce+'\n','rehearsal_target_required');}finally{await marker.close();}
  const media=join(root,'media'),mediaStat=await lstat(media,{bigint:true});owned(mediaStat,true);check(await realpath(media)===media&&(await readdir(media)).length===0,'zero_media_required');return {root,media,rootInode:inode(rootStat),mediaInode:inode(mediaStat)};
}
export async function inspectPrivateReleaseTargetIdentity(tx:SourceSnapshotQuery):Promise<PrivateReleaseTargetIdentity&{address:string;marker:string|null}>{
  const [value]=(await tx.query("SELECT current_database() AS database_name,(SELECT oid::text FROM pg_database WHERE datname=current_database()) AS database_oid,(pg_control_system()).system_identifier::text AS system_identifier,current_setting('server_version_num') AS version,current_user AS role,host(inet_server_addr()) AS address,(SELECT shobj_description(oid,'pg_database') FROM pg_database WHERE datname=current_database()) AS marker")).rows;
  check(value,'target_identity_mismatch');return {databaseName:value.database_name as 'reader',databaseOid:String(value.database_oid),systemIdentifier:String(value.system_identifier),serverVersion:String(value.version),role:value.role as 'reader',address:String(value.address),marker:value.marker as string|null};
}
async function assertTarget(tx:SourceSnapshotQuery,target:Target){
  const roots=await targetRoots(target.fixture);check(roots.rootInode===target.rootInode&&roots.mediaInode===target.mediaInode,'media_root_invalid');const {address,marker,...actual}=await inspectPrivateReleaseTargetIdentity(tx);check(privateReleaseFingerprint(actual)===privateReleaseFingerprint(target.expected),'target_identity_mismatch');check(['127.0.0.1','::1'].includes(address)&&marker==='reader-private-release-rehearsal:'+target.fixture.nonce,'rehearsal_target_required');
}
export async function createPrivateReleaseTarget(options:{database:SourceSnapshotDatabase;expected:PrivateReleaseTargetIdentity;fixture:PrivateReleaseFixtureReview}):Promise<VerifiedPrivateReleaseTarget>{
  check(options.database&&typeof options.database.transaction==='function','target_capability_required');const expected=validatePrivateReleaseTargetIdentity(options.expected),fixture=validatePrivateReleaseFixtureReview(options.fixture),roots=await targetRoots(fixture),target:Target={database:{transaction:callback=>options.database.transaction(async tx=>{const result=await callback(tx);await target.beforeCommit?.(result);return result;})},expected,fixture,...roots};
  await options.database.transaction(async tx=>{await tx.query('SET TRANSACTION READ ONLY');await assertTarget(tx,target);});const capability=Object.freeze({format:'reader-rehearsal-release-target/1' as const,fingerprint:privateReleaseFingerprint({expected,fixture})}) as VerifiedPrivateReleaseTarget;targets.set(capability,target);return capability;
}
export function getPrivateReleaseSource(value:VerifiedPrivateReleaseSource){const source=value&&sources.get(value);check(source,'source_capability_required');return source;}
export function getPrivateReleaseTarget(value:VerifiedPrivateReleaseTarget){const target=value&&targets.get(value);check(target,'target_capability_required');return target;}
export async function withPrivateReleaseCommitObserver<T>(value:VerifiedPrivateReleaseTarget,observer:(result:unknown)=>Promise<void>,operation:()=>Promise<T>):Promise<T>{const target=getPrivateReleaseTarget(value);check(!target.beforeCommit,'core_permit_required');target.beforeCommit=observer;try{return await operation();}finally{target.beforeCommit=undefined;}}
export async function assertPrivateReleaseTarget(tx:SourceSnapshotQuery,value:VerifiedPrivateReleaseTarget){await assertTarget(tx,getPrivateReleaseTarget(value));}
export function mintPrivateReleaseCorePermit(source:VerifiedPrivateReleaseSource,target:VerifiedPrivateReleaseTarget,mode:Permit['mode']):PrivateReleaseCorePermit{
  check(['read-only','locked-plan','apply'].includes(mode),'core_permit_required');const origin=getPrivateReleaseSource(source);check(!origin.prepareOnly,'core_permit_required');const capability=Object.freeze({format:'reader-private-release-core-permit/1' as const}) as PrivateReleaseCorePermit;permits.set(capability,{source:origin,target:getPrivateReleaseTarget(target),mode});return capability;
}
export function getPrivateReleaseCorePermit(value:PrivateReleaseCorePermit,options:{packet:VerifiedPrivateMigrationPacket;target:SourceSnapshotDatabase;applicationMasterKey:string}){
  const permit=value&&permits.get(value);check(permit&&permit.source.packet===options.packet&&permit.target.database===options.target&&permit.source.master===options.applicationMasterKey&&privateMigrationPacketAcceptsMaster(options.packet,options.applicationMasterKey),'core_permit_required');return {mode:permit.mode,guard:(tx:SourceSnapshotQuery)=>assertTarget(tx,permit.target)};
}
/** For a trusted caller holding the already-open source instance; never opens a PGlite path. */
export async function preflightPrivateReleaseSourceMedia(options:{database:SourceSnapshotDatabase;mediaRoot:string}){
  const path=await realpath(options.mediaRoot),stat=await lstat(options.mediaRoot,{bigint:true});check(stat.isDirectory()&&!stat.isSymbolicLink()&&path===options.mediaRoot&&(await readdir(path)).length===0,'zero_media_required');
  await options.database.transaction(async tx=>{await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');const [row]=(await tx.query("SELECT COUNT(*)::text AS count FROM wb_records WHERE kind='assets'")).rows;check(row?.count==='0','zero_media_required');});check(inode(await lstat(path,{bigint:true}))===inode(stat)&&(await readdir(path)).length===0,'zero_media_required');return {media:'verified-empty' as const,assetRows:0,fileCount:0,bytes:0,finalPackageMustBeCheckedAgain:true};
}
