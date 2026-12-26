import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {createHash,createHmac,timingSafeEqual} from 'node:crypto';
import {join} from 'node:path';
import pg from 'pg';
import {preparePrivateReleaseSchema} from './private-release-schema';
import {restorePrivateMigrationReleaseCore,inspectPrivateMigrationReleaseTarget,type PrivateMigrationRestoreOptions,type PrivateMigrationRestoreResult} from './private-migration-restore';
import {readerContextFingerprint,CANONICAL_READER_SOURCE,type TrustedReaderBaseline} from './private-migration-reader';
import {verifyPrivateReleaseSource,createPrivateReleaseTarget,assertPrivateReleaseTarget,getPrivateReleaseSource,getPrivateReleaseTarget,mintPrivateReleaseCorePermit,withPrivateReleaseCommitObserver,privateReleaseFingerprint,validatePrivateReleaseSourceReview,validatePrivateReleaseTargetIdentity,validatePrivateReleaseFixtureReview,PrivateReleaseAuthorityError,type VerifiedPrivateReleaseSource,type VerifiedPrivateReleaseTarget,type PrivateReleaseSourceReview,type PrivateReleaseTargetIdentity,type PrivateReleaseFixtureReview} from './private-release-authority';
import type {SourceSnapshotDatabase,SourceSnapshotQuery} from './source-snapshot';

export {verifyPrivateReleaseSource,createPrivateReleaseTarget,preflightPrivateReleaseSourceMedia,privateReleaseFingerprint} from './private-release-authority';
export type {VerifiedPrivateReleaseSource,VerifiedPrivateReleaseTarget} from './private-release-authority';
type Code='invalid_review'|'review_required'|'target_changed'|'journal_invalid'|'journal_exists'|'commit_unconfirmed'|'database_failed'|'restore_failed';
export class PrivateMigrationReleaseError extends Error{constructor(readonly code:Code){super('Private migration rehearsal release failed ('+code+').');this.name='PrivateMigrationReleaseError';}toJSON(){return {code:this.code};}}
function fail(code:Code):never{throw new PrivateMigrationReleaseError(code);}
function check(value:unknown,code:Code):asserts value{if(!value)fail(code);}
const HASH=/^[a-f0-9]{64}$/,PUBLIC=['topics','digests','digest_items','generation_runs','page_views','page_dwells'],SEQUENCES=['topics_id_seq','digests_id_seq','digest_items_id_seq','generation_runs_id_seq','page_views_id_seq','page_dwells_id_seq'];
const quote=(value:string)=>'"'+value.replaceAll('"','""')+'"';
export type PrivateReleaseReview={format:'reader-private-release-review/1';source:PrivateReleaseSourceReview;target:PrivateReleaseTargetIdentity;fixture:PrivateReleaseFixtureReview;baseline:TrustedReaderBaseline;noWriters:true;sessionPolicy:'preserve'};
function keys(value:unknown,names:readonly string[]):asserts value is Record<string,unknown>{check(value&&typeof value==='object'&&!Array.isArray(value)&&[null,Object.prototype].includes(Object.getPrototypeOf(value)),'invalid_review');const properties=Object.getOwnPropertyDescriptors(value);check(Reflect.ownKeys(properties).length===names.length&&names.every(key=>properties[key]?.enumerable&&Object.hasOwn(properties[key],'value')),'invalid_review');}
export function validatePrivateReleaseReview(value:unknown):PrivateReleaseReview{
  keys(value,['format','source','target','fixture','baseline','noWriters','sessionPolicy']);check(value.format==='reader-private-release-review/1'&&value.noWriters===true&&value.sessionPolicy==='preserve','invalid_review');
  const source=validatePrivateReleaseSourceReview(value.source),target=validatePrivateReleaseTargetIdentity(value.target),fixture=validatePrivateReleaseFixtureReview(value.fixture),baseline=value.baseline as TrustedReaderBaseline;
  try{check(baseline?.verification?.verified===true&&baseline.verification.sourceId===CANONICAL_READER_SOURCE&&baseline.verification.sha256===readerContextFingerprint(baseline.context),'invalid_review');}catch{fail('invalid_review');}
  return Object.freeze({format:'reader-private-release-review/1',source,target,fixture,baseline:structuredClone(baseline),noWriters:true,sessionPolicy:'preserve'});
}
type Options={source:VerifiedPrivateReleaseSource;target:VerifiedPrivateReleaseTarget;baseline:TrustedReaderBaseline;signal?:AbortSignal};
function core(options:Options):PrivateMigrationRestoreOptions{const source=getPrivateReleaseSource(options.source),target=getPrivateReleaseTarget(options.target);return {packet:source.packet,target:target.database,applicationMasterKey:source.master,identityPolicy:'preserve',sessionPolicy:'preserve',executionPolicy:'isolated-rehearsal',reader:{baseline:options.baseline},signal:options.signal};}
const flags=Object.freeze({productionReleaseReady:false,productionContacted:false,sourceOrigin:'not-asserted',workerStarted:false,workerStartup:'forbidden-until-separate-release',platformWrites:0,mediaCoverage:'verified-empty',identityPolicy:'preserve',sessionPolicy:'preserve',launcherIdentityVerified:false,maintenanceProof:'fresh-marked-rehearsal-only'});
function summary(result:PrivateMigrationRestoreResult){return {planSha256:result.plan.planSha256,canApply:result.plan.canApply,blockingCodes:result.plan.blockingCodes,sourcePacketId:result.plan.packetId,sourcePlaintextSha256:result.plan.packetPlaintextSha256,targetSchemaSha256:result.plan.targetSchemaSha256,targetDataSha256:result.plan.targetDataSha256,protectedPublicSha256:result.plan.protectedPublicSha256,privateTables:result.plan.privateTables,readerMappings:result.plan.reader.mappings.length,readerQueue:result.plan.reader.syncRebuild.queue.length,transaction:result.transaction};}
export async function preflightPrivateMigrationRelease(options:Options){const result=await restorePrivateMigrationReleaseCore({...core(options),mode:'plan'},mintPrivateReleaseCorePermit(options.source,options.target,'read-only'));return {ok:result.plan.canApply,mode:'preflight',...flags,...summary(result)};}

type PublicProjection={columns:Record<string,string[]>;tables:unknown[];sequences:unknown[]};
async function publicProjection(tx:SourceSnapshotQuery,columns?:Record<string,string[]>):Promise<PublicProjection>{
  const selected=columns||{};if(!columns)for(const table of PUBLIC){const rows=(await tx.query("SELECT attname FROM pg_attribute WHERE attrelid=$1::regclass AND attnum>0 AND NOT attisdropped ORDER BY attnum",['public.'+table])).rows;check(rows.length>0&&rows.every(row=>typeof row.attname==='string'),'target_changed');selected[table]=rows.map(row=>String(row.attname));}
  const tables=[];for(const table of PUBLIC){const fields=selected[table].map(name=>quote(name)+'::text').join(',');tables.push({table,columns:selected[table],rows:(await tx.query('SELECT '+fields+' FROM public.'+quote(table)+' ORDER BY id')).rows});}
  const sequences=[];for(const name of SEQUENCES)sequences.push({name,rows:(await tx.query('SELECT last_value::text,is_called FROM public.'+quote(name))).rows});return {columns:selected,tables,sequences};
}
export async function preparePrivateMigrationRelease(options:{target:VerifiedPrivateReleaseTarget}){
  const target=getPrivateReleaseTarget(options.target);return target.database.transaction(async tx=>{
    await tx.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE READ WRITE');await tx.query("SET LOCAL lock_timeout='5000ms'");await tx.query('LOCK TABLE '+PUBLIC.map(name=>'public.'+quote(name)).join(',')+' IN ACCESS EXCLUSIVE MODE');await assertPrivateReleaseTarget(tx,options.target);
    const before=await publicProjection(tx);await preparePrivateReleaseSchema(tx);const after=await publicProjection(tx,before.columns);check(privateReleaseFingerprint(before)===privateReleaseFingerprint(after),'target_changed');return {ok:true,mode:'prepare-rehearsal',...flags,protectedPublicExistingColumnsAndSequencesSha256:privateReleaseFingerprint(before)};
  });
}
type Journal={format:'reader-private-release-checkpoint/1';source:string;target:string;planSha256:string;beforeDataSha256:string;afterDataSha256:string;protectedPublicSha256:string;targetSchemaSha256:string;phase:'commit-pending'|'committed';mac:string};
function journalMac(master:string,value:Omit<Journal,'mac'>){const key=createHash('sha256').update(master).digest();try{return createHmac('sha256',key).update('reader-private-release-checkpoint:v1\0'+privateReleaseFingerprint(value)).digest('hex');}finally{key.fill(0);}}
const journalName=(phase:Journal['phase'])=>phase==='committed'?'release-committed.json':'release-commit-pending.json';
async function journalExists(options:Options){const target=getPrivateReleaseTarget(options.target);for(const phase of ['commit-pending','committed'] as const)try{await lstat(join(target.root,journalName(phase)));return true;}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')fail('journal_invalid');}return false;}
async function writeJournal(options:Options,value:Omit<Journal,'mac'>){
  const target=getPrivateReleaseTarget(options.target),source=getPrivateReleaseSource(options.source),path=join(target.root,journalName(value.phase));check(await realpath(target.root)===target.root,'journal_invalid');const handle=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|(process.platform==='win32'?0:constants.O_NOFOLLOW),0o600);
  try{await handle.writeFile(JSON.stringify({...value,mac:journalMac(source.master,value)})+'\n');await handle.sync();}finally{await handle.close();}
  if(process.platform!=='win32'){const directory=await open(target.root,constants.O_RDONLY|constants.O_DIRECTORY);try{await directory.sync();}finally{await directory.close();}}
}
async function readJournal(options:Options):Promise<Journal>{
  const target=getPrivateReleaseTarget(options.target),source=getPrivateReleaseSource(options.source),path=join(target.root,journalName('commit-pending')),stat=await lstat(path,{bigint:true});check(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1n&&stat.size>0n&&stat.size<8192n&&(process.platform==='win32'||((stat.mode&0o077n)===0n&&stat.uid===BigInt(process.getuid!()))),'journal_invalid');
  const handle=await open(path,constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW));try{const opened=await handle.stat({bigint:true});check(opened.dev===stat.dev&&opened.ino===stat.ino&&opened.size===stat.size,'journal_invalid');const value=JSON.parse(await handle.readFile('utf8')) as Journal;keys(value,['format','source','target','planSha256','beforeDataSha256','afterDataSha256','protectedPublicSha256','targetSchemaSha256','phase','mac']);const {mac,...unsigned}=value;
    check(value.format==='reader-private-release-checkpoint/1'&&value.source===options.source.fingerprint&&value.target===options.target.fingerprint&&value.phase==='commit-pending'&&['planSha256','beforeDataSha256','afterDataSha256','protectedPublicSha256','targetSchemaSha256','mac'].every(key=>HASH.test(value[key as keyof Journal]))&&timingSafeEqual(Buffer.from(mac,'hex'),Buffer.from(journalMac(source.master,unsigned),'hex')),'journal_invalid');return value;
  }catch{fail('journal_invalid');}finally{await handle.close();}
}
export async function releasePrivateMigration(options:Options&{expectedPlanSha256:string}){
  check(HASH.test(options.expectedPlanSha256),'review_required');check(!await journalExists(options),'journal_exists');const input=core(options),locked=await restorePrivateMigrationReleaseCore({...input,mode:'plan'},mintPrivateReleaseCorePermit(options.source,options.target,'locked-plan'));check(locked.plan.planSha256===options.expectedPlanSha256,'review_required');
  let pending:Journal|undefined;
  try{
    const result=await withPrivateReleaseCommitObserver(options.target,async(value)=>{
      const applied=value as PrivateMigrationRestoreResult;if(applied?.applied!==true)return;check(typeof applied.restoredDataSha256==='string'&&HASH.test(applied.restoredDataSha256),'restore_failed');const checkpoint:Omit<Journal,'mac'>={format:'reader-private-release-checkpoint/1',source:options.source.fingerprint,target:options.target.fingerprint,planSha256:options.expectedPlanSha256,beforeDataSha256:locked.plan.targetDataSha256,afterDataSha256:applied.restoredDataSha256,protectedPublicSha256:applied.protectedPublicSha256,targetSchemaSha256:applied.plan.targetSchemaSha256,phase:'commit-pending'};await writeJournal(options,checkpoint);pending={...checkpoint,mac:''};
    },()=>restorePrivateMigrationReleaseCore({...input,mode:'fixture-only',expectedPlanSha256:options.expectedPlanSha256},mintPrivateReleaseCorePermit(options.source,options.target,'apply')));
    check(pending,'restore_failed');const {mac:_,...checkpoint}=pending;await writeJournal(options,{...checkpoint,phase:'committed'});return {ok:true,mode:'rehearsal-release',status:'applied' as const,applied:true,...flags,...summary(result),restoredTables:result.restoredTables,restoredDataSha256:result.restoredDataSha256,automaticRetry:false,checkpointPreserved:true};
  }catch(error){if(pending)return {ok:false,mode:'rehearsal-release',status:'unconfirmed' as const,applied:'unknown',...flags,planSha256:options.expectedPlanSha256,automaticRetry:false,checkpointPreserved:true,reconcileRequired:true};throw error;}
}
export async function reconcilePrivateMigrationRelease(options:Options&{expectedPlanSha256:string}){
  const checkpoint=await readJournal(options);check(checkpoint.planSha256===options.expectedPlanSha256,'review_required');const observed=await inspectPrivateMigrationReleaseTarget({...core(options),mode:'plan'},mintPrivateReleaseCorePermit(options.source,options.target,'read-only'));
  const sameBoundary=observed.protectedPublicSha256===checkpoint.protectedPublicSha256&&observed.targetSchemaSha256===checkpoint.targetSchemaSha256,status=!sameBoundary?'diverged':observed.dataSha256===checkpoint.afterDataSha256?'applied-verified':observed.dataSha256===checkpoint.beforeDataSha256?'not-applied-verified':'diverged';return {ok:status!=='diverged',mode:'reconcile',status,...flags,planSha256:checkpoint.planSha256,observed,automaticRetry:false,checkpointPreserved:true,databaseReadOnly:true};
}
export async function runPrivateMigrationReleaseCommand(options:{mode:'prepare-rehearsal'|'preflight'|'rehearsal-release'|'reconcile';source:AsyncIterable<Uint8Array>;review:unknown;masterKey:string;databasePassword:string;expectedPlanSha256?:string}){
  let client:pg.Client|undefined;try{
    const review=validatePrivateReleaseReview(options.review);check(['prepare-rehearsal','preflight','rehearsal-release','reconcile'].includes(options.mode)&&typeof options.databasePassword==='string'&&options.databasePassword.length>0&&options.databasePassword.length<=1000&&!/[\r\n\0]/.test(options.databasePassword),'invalid_review');
    const source=await verifyPrivateReleaseSource({source:options.source,masterKey:options.masterKey,expected:review.source});client=new pg.Client({host:'127.0.0.1',port:review.fixture.port,user:'reader',database:'reader',password:options.databasePassword,application_name:'reader-private-release-rehearsal',ssl:false,options:' ',client_encoding:'UTF8',connectionTimeoutMillis:5000,query_timeout:30000,statement_timeout:30000});await client.connect();const connected=client;
    const database:SourceSnapshotDatabase={async transaction(callback){await connected.query('BEGIN');try{const result=await callback({query:async(sql,params)=>({rows:(await connected.query(sql,params)).rows})});await connected.query('COMMIT');return result;}catch(error){try{await connected.query('ROLLBACK');}catch{}throw error;}}};
    const target=await createPrivateReleaseTarget({database,expected:review.target,fixture:review.fixture}),input={source,target,baseline:review.baseline};
    if(options.mode==='prepare-rehearsal')return await preparePrivateMigrationRelease({target});if(options.mode==='preflight')return await preflightPrivateMigrationRelease(input);check(typeof options.expectedPlanSha256==='string'&&HASH.test(options.expectedPlanSha256),'review_required');return options.mode==='reconcile'?await reconcilePrivateMigrationRelease({...input,expectedPlanSha256:options.expectedPlanSha256}):await releasePrivateMigration({...input,expectedPlanSha256:options.expectedPlanSha256});
  }catch(error){if(error instanceof PrivateMigrationReleaseError)throw error;if(error instanceof PrivateReleaseAuthorityError)throw new PrivateMigrationReleaseError(error.code==='zero_media_required'?'invalid_review':'review_required');throw new PrivateMigrationReleaseError('database_failed');}
  finally{await client?.end().catch(()=>{});}
}
