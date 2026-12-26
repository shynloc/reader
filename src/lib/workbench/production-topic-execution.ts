/** Versioned evidence and recovery vocabulary for a future production topic
 * executor. These are drafts only: no native journal, signature verifier,
 * target, database transaction or sequence writer is obtained here. */
import {createHash,createPublicKey,verify as verifySignature} from 'node:crypto';
import {isProxy} from 'node:util/types';
import {privateReleaseFingerprint} from './private-release-authority';
import type {PrivateMigrationRestorePlan} from './private-migration-restore';
import {READER_TOPIC_FIELDS} from './private-migration-reader';
import type {SourceSnapshotQuery,SourceSnapshotTable} from './source-snapshot';
import type {TopicTransition} from './production-topic-projection';
import {createTopicTransitionPending,classifyTopicTransition,type TopicTransitionPending} from './production-topic-transition';
import {getVerifiedProductionMediaBinding,type VerifiedProductionMediaBinding} from './production-media-authority';
import {getVerifiedProductionHostBinding} from './production-host-attestation';
import {getFinalizedProductionRunnerContext,type FinalizedProductionRunnerInputs} from './production-runner-authorization';

const HASH=/^[a-f0-9]{64}$/,UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hash=(x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
export class TopicExecutionProtocolError extends Error{readonly code='topic_execution_protocol_refused';constructor(){super('Topic execution evidence is incomplete or inconsistent.');this.name='TopicExecutionProtocolError';}}
function check(value:unknown):asserts value{if(!value)throw new TopicExecutionProtocolError();}
const validHash=(value:unknown):value is string=>typeof value==='string'&&HASH.test(value)&&!/^0+$/.test(value);
function time(value:unknown){check(typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value));const t=Date.parse(value);check(Number.isSafeInteger(t)&&t>=0&&new Date(t).toISOString()===value);return t;}
export type TopicExecutionIntentDraft=Readonly<{format:'reader-production-topic-execution-intent/1';sourceOperationId:string;executionOperationId:string;sourceFingerprint:string;stableTargetFingerprint:string;topicReviewReceiptSha256:string;topicSignedReviewSha256:string;mediaPlanSha256:string;targetSchemaSha256:string;databaseBeforeSha256:string;databaseAfterSha256:string;mediaBeforeSha256:string;mediaAfterSha256:string;migrationTimestamp:string;topic:TopicTransitionPending;sequencePhase:'after-confirmed-commit-only';authorization:'not-granted';execution:'not-started'}>;
/** The caller must separately reconstruct the exact plan from a MAC-verified
 * receipt, authenticate the proposal, and verify independent execution signatures.
 * This function deliberately does none of those things and grants no authority. */
export function createTopicExecutionIntentDraft(input:{sourceOperationId:string;executionOperationId:string;sourceFingerprint:string;stableTargetFingerprint:string;topicReviewReceiptSha256:string;topicSignedReviewSha256:string;mediaPlanSha256:string;mediaBeforeSha256:string;mediaAfterSha256:string;plan:PrivateMigrationRestorePlan}):TopicExecutionIntentDraft{
 check(input&&UUID.test(input.sourceOperationId)&&UUID.test(input.executionOperationId)&&input.sourceOperationId!==input.executionOperationId&&[input.sourceFingerprint,input.stableTargetFingerprint,input.topicReviewReceiptSha256,input.topicSignedReviewSha256,input.mediaPlanSha256,input.mediaBeforeSha256,input.mediaAfterSha256].every(validHash));const p=input.plan;
 check(p&&p.format==='reader-private-restore-plan/1'&&p.canApply===false&&p.blockingCodes.length===1&&p.blockingCodes[0]==='topic_change_not_implemented'&&p.topicTransition&&p.reader.canApply&&validHash(p.planSha256)&&validHash(p.targetSchemaSha256)&&validHash(p.targetDataSha256)&&validHash(p.predictedRestoredDataSha256)&&p.targetDataSha256!==p.predictedRestoredDataSha256&&p.transformations.readerTimestamps==='approved-fixed-time');
 const {planSha256,...unsigned}=p;check(hash(unsigned)===planSha256&&p.topicTransition.beforePublicSha256===p.protectedPublicSha256);time(p.transformations.readerFixedAt);
 const topic=createTopicTransitionPending({operationId:input.sourceOperationId,sourceFingerprint:input.sourceFingerprint,stableTargetFingerprint:input.stableTargetFingerprint,approvedRestorePlanSha256:planSha256,transition:p.topicTransition});
 return Object.freeze({format:'reader-production-topic-execution-intent/1',sourceOperationId:input.sourceOperationId,executionOperationId:input.executionOperationId,sourceFingerprint:input.sourceFingerprint,stableTargetFingerprint:input.stableTargetFingerprint,topicReviewReceiptSha256:input.topicReviewReceiptSha256,topicSignedReviewSha256:input.topicSignedReviewSha256,mediaPlanSha256:input.mediaPlanSha256,targetSchemaSha256:p.targetSchemaSha256,databaseBeforeSha256:p.targetDataSha256,databaseAfterSha256:p.predictedRestoredDataSha256,mediaBeforeSha256:input.mediaBeforeSha256,mediaAfterSha256:input.mediaAfterSha256,migrationTimestamp:p.transformations.readerFixedAt!,topic,sequencePhase:'after-confirmed-commit-only',authorization:'not-granted',execution:'not-started'});
}
/** Separate signature domain from proposal review; signing bytes alone neither
 * verify the two signatures nor create a durable replay record. */
export function productionTopicExecutionSigningBytes(input:{intent:TopicExecutionIntentDraft;issuedAt:string;expiresAt:string;nonce:string}){
 check(input&&input.intent?.format==='reader-production-topic-execution-intent/1'&&input.intent.authorization==='not-granted'&&validHash(input.nonce));const from=time(input.issuedAt),until=time(input.expiresAt);check(until>from&&until-from<=15*60_000);const body={format:'reader-production-topic-execution-review/1',intentSha256:privateReleaseFingerprint(input.intent),issuedAt:input.issuedAt,expiresAt:input.expiresAt,nonce:input.nonce};return Buffer.from('reader-workbench:production-topic-execution-review:v1\0'+JSON.stringify(body),'utf8');
}
function key(value:string,pin:string){check(typeof value==='string'&&/^[A-Za-z0-9+/]{59}=$/.test(value)&&validHash(pin));const der=Buffer.from(value,'base64');check(der.length===44&&der.toString('base64')===value&&createHash('sha256').update(der).digest('hex')===pin);const k=createPublicKey({key:der,type:'spki',format:'der'});check(k.asymmetricKeyType==='ed25519'&&Buffer.from(k.export({type:'spki',format:'der'})).equals(der));return k;}
function signature(value:unknown,bytes:Buffer,k:ReturnType<typeof createPublicKey>){check(typeof value==='string'&&/^[A-Za-z0-9_-]{86}$/.test(value));const sig=Buffer.from(value,'base64url');check(sig.length===64&&sig.toString('base64url')===value&&verifySignature(null,bytes,k,sig));}
const WRITE_REVIEW_FIELDS=['format','operationId','bindingFingerprint','leaseSha256','executionSha256','placementIntentSha256','issuedAt','expiresAt','nonce'] as const;
function plainWriteReview(value:unknown,signatures:boolean){
 check(value&&typeof value==='object'&&!Array.isArray(value)&&!isProxy(value)&&[Object.prototype,null].includes(Object.getPrototypeOf(value)));
 const fields=signatures?[...WRITE_REVIEW_FIELDS,'ownerSignature','hostSignature']:[...WRITE_REVIEW_FIELDS],d=Object.getOwnPropertyDescriptors(value);
 check(Reflect.ownKeys(d).length===fields.length&&fields.every(field=>d[field]?.enumerable&&Object.hasOwn(d[field],'value')));
 return Object.fromEntries(fields.map(field=>[field,d[field].value]));
}
/** Independent affirmative write decision. This domain is deliberately not
 * the proposal or execution-preparation signature: those approvals explicitly
 * do not grant write authority. Persist/replay-check it before any capability. */
export function productionTopicWriteSigningBytes(value:unknown){
 const r=plainWriteReview(value,false);check(r.format==='reader-production-topic-write-review/1'&&typeof r.operationId==='string'&&UUID.test(r.operationId)&&['bindingFingerprint','leaseSha256','executionSha256','placementIntentSha256','nonce'].every(k=>validHash(r[k])));
 const from=time(r.issuedAt),until=time(r.expiresAt);check(until>from&&until-from<=15*60_000);
 return Buffer.from('reader-workbench:production-topic-write-review:v1\0'+JSON.stringify(Object.fromEntries(WRITE_REVIEW_FIELDS.map(k=>[k,r[k]]))),'utf8');
}
/** Verify a fresh Owner+host write decision against actual native runner
 * authority and exact persisted records. Signature verification alone grants
 * no capability and does not consume a nonce. */
export async function inspectSignedTopicWriteReview(input:{authorization:FinalizedProductionRunnerInputs;binding:VerifiedProductionMediaBinding;hostPublicKeySpkiBase64:string;leaseSha256:string;executionSha256:string;placementIntentSha256:string;review:unknown}){
 const context=await getFinalizedProductionRunnerContext(input.authorization),binding=getVerifiedProductionMediaBinding(input.binding),host=getVerifiedProductionHostBinding(binding.base);
 check(context.operation==='apply'&&binding.claim.scope==='apply'&&context.source===binding.source&&context.binding===binding.base&&[input.leaseSha256,input.executionSha256,input.placementIntentSha256].every(validHash));
 const r=plainWriteReview(input.review,true),{ownerSignature,hostSignature,...unsigned}=r,bytes=productionTopicWriteSigningBytes(unsigned);
 check(r.operationId===binding.claim.operationId&&r.bindingFingerprint===input.binding.fingerprint&&r.leaseSha256===input.leaseSha256&&r.executionSha256===input.executionSha256&&r.placementIntentSha256===input.placementIntentSha256&&context.ownerTrust.ownerPublicKeySha256!==host.publicKeySha256);
 signature(ownerSignature,bytes,key(context.ownerTrust.ownerPublicKeySpkiBase64,context.ownerTrust.ownerPublicKeySha256));signature(hostSignature,bytes,key(input.hostPublicKeySpkiBase64,host.publicKeySha256));
 const now=Date.now();check(now>=time(r.issuedAt)&&now<time(r.expiresAt)&&time(r.issuedAt)>=time(binding.claim.issuedAt)&&time(r.expiresAt)<=time(binding.claim.expiresAt));
 await getFinalizedProductionRunnerContext(input.authorization);getVerifiedProductionMediaBinding(input.binding);
 return Object.freeze({reviewSha256:createHash('sha256').update(bytes).digest('hex'),nonce:r.nonce as string,issuedAt:r.issuedAt as string,expiresAt:r.expiresAt as string,signaturesVerified:true as const,replayConsumed:false as const,writeCapabilityGranted:false as const});
}
/** Independent execution signatures are verified only against the native runner's
 * Owner pin and the existing verified host pin. This is still evidence, not a
 * write capability or durable nonce consumption. */
export async function inspectSignedTopicExecution(input:{authorization:FinalizedProductionRunnerInputs;binding:VerifiedProductionMediaBinding;intent:TopicExecutionIntentDraft;hostPublicKeySpkiBase64:string;review:unknown}){
 const context=await getFinalizedProductionRunnerContext(input.authorization),binding=getVerifiedProductionMediaBinding(input.binding),host=getVerifiedProductionHostBinding(binding.base),intent=input.intent;
 check(context.operation==='apply'&&binding.claim.scope==='apply'&&context.source===binding.source&&context.binding===binding.base&&intent&&intent.format==='reader-production-topic-execution-intent/1'&&intent.authorization==='not-granted'&&intent.execution==='not-started'&&intent.executionOperationId===binding.claim.operationId&&intent.sourceFingerprint===binding.claim.sourceFingerprint&&intent.stableTargetFingerprint===binding.claim.stableTargetFingerprint&&intent.mediaPlanSha256===binding.claim.planSha256&&intent.topic.approvedRestorePlanSha256===binding.claim.restorePlanSha256&&intent.databaseBeforeSha256===binding.claim.databaseBeforeSha256&&intent.databaseAfterSha256===binding.claim.databaseAfterSha256&&intent.mediaBeforeSha256===binding.claim.mediaBeforeSha256&&intent.mediaAfterSha256===binding.claim.mediaAfterSha256&&intent.migrationTimestamp===binding.claim.migrationTimestamp);
 const v=input.review;check(v&&typeof v==='object'&&!Array.isArray(v)&&!isProxy(v)&&[Object.prototype,null].includes(Object.getPrototypeOf(v)));const d=Object.getOwnPropertyDescriptors(v),keys=['format','intentSha256','issuedAt','expiresAt','nonce','ownerSignature','hostSignature'];check(Reflect.ownKeys(d).length===keys.length&&keys.every(k=>d[k]?.enumerable&&Object.hasOwn(d[k],'value')));const r=Object.fromEntries(keys.map(k=>[k,d[k].value]));
 check(r.format==='reader-production-topic-execution-review/1'&&r.intentSha256===privateReleaseFingerprint(intent)&&typeof r.issuedAt==='string'&&typeof r.expiresAt==='string'&&typeof r.nonce==='string'&&context.ownerTrust.ownerPublicKeySha256!==host.publicKeySha256);const bytes=productionTopicExecutionSigningBytes({intent,issuedAt:r.issuedAt,expiresAt:r.expiresAt,nonce:r.nonce});signature(r.ownerSignature,bytes,key(context.ownerTrust.ownerPublicKeySpkiBase64,context.ownerTrust.ownerPublicKeySha256));signature(r.hostSignature,bytes,key(input.hostPublicKeySpkiBase64,host.publicKeySha256));const now=Date.now();check(now>=time(r.issuedAt)&&now<time(r.expiresAt)&&time(r.issuedAt)>=time(binding.claim.issuedAt)&&time(r.expiresAt)<=time(binding.claim.expiresAt));await getFinalizedProductionRunnerContext(input.authorization);getVerifiedProductionMediaBinding(input.binding);return Object.freeze({reviewSha256:createHash('sha256').update(bytes).digest('hex'),nonce:r.nonce,issuedAt:r.issuedAt,expiresAt:r.expiresAt,signaturesVerified:true as const,replayConsumed:false as const,authorization:'not-granted' as const});
}
export type TopicCommitPendingDraft=Readonly<{format:'reader-production-topic-commit-pending/1';executionIntentSha256:string;databaseBeforeSha256:string;databaseAfterSha256:string;publicBeforeSha256:string;publicAfterSha256:string;mediaBeforeSha256:string;mediaAfterSha256:string;sequenceBefore:TopicTransitionPending['sequenceBefore'];sequenceAfter:TopicTransitionPending['sequenceAfter'];sequencePhase:'after-confirmed-commit-only';authorization:'not-granted';commitStatus:'not-attempted'}>;
/** A draft is not a native durable pending, a commit marker or a capability. */
export function createTopicCommitPendingDraft(intent:TopicExecutionIntentDraft):TopicCommitPendingDraft{
 check(intent&&intent.format==='reader-production-topic-execution-intent/1'&&intent.authorization==='not-granted'&&intent.execution==='not-started'&&intent.sequencePhase==='after-confirmed-commit-only');return Object.freeze({format:'reader-production-topic-commit-pending/1',executionIntentSha256:privateReleaseFingerprint(intent),databaseBeforeSha256:intent.databaseBeforeSha256,databaseAfterSha256:intent.databaseAfterSha256,publicBeforeSha256:intent.topic.beforePublicSha256,publicAfterSha256:intent.topic.afterPublicSha256,mediaBeforeSha256:intent.mediaBeforeSha256,mediaAfterSha256:intent.mediaAfterSha256,sequenceBefore:intent.topic.sequenceBefore,sequenceAfter:intent.topic.sequenceAfter,sequencePhase:'after-confirmed-commit-only',authorization:'not-granted',commitStatus:'not-attempted'});
}
/** Comparison only. The native target must independently supply all observations
 * under an uninterrupted fence. No outcome retries, advances a sequence, decides
 * an ambiguous COMMIT, or permits fence release. */
export function classifyTopicExecutionDraft(intent:TopicExecutionIntentDraft,observed:{schemaSha256:string;databaseSha256:string;publicSha256:string;publicRowsSha256:string;otherPublicTablesSha256:string;otherSequencesSha256:string;sequence:{lastValue:string;isCalled:boolean};mediaSha256:string;stagePresent:boolean}){
 check(intent&&intent.format==='reader-production-topic-execution-intent/1'&&intent.authorization==='not-granted'&&observed&&[observed.schemaSha256,observed.databaseSha256,observed.publicSha256,observed.publicRowsSha256,observed.otherPublicTablesSha256,observed.otherSequencesSha256,observed.mediaSha256].every(validHash)&&typeof observed.stagePresent==='boolean');
 const topic=classifyTopicTransition(intent.topic,observed),before=observed.databaseSha256===intent.databaseBeforeSha256,after=observed.databaseSha256===intent.databaseAfterSha256,media=[intent.mediaBeforeSha256,intent.mediaAfterSha256].includes(observed.mediaSha256),consistentBefore=topic.status==='not-applied'&&observed.publicSha256===intent.topic.beforePublicSha256,consistentAfter=topic.status==='applied'&&observed.publicSha256===intent.topic.afterPublicSha256;
 let status:'before'|'commit-observed'|'committed-sequence-pending'|'sequence-only'|'diverged'='diverged';
 if(observed.schemaSha256===intent.targetSchemaSha256&&media&&!observed.stagePresent){if(before&&consistentBefore)status='before';else if(after&&consistentAfter)status='commit-observed';else if(after&&topic.status==='database-only')status='committed-sequence-pending';else if(before&&topic.status==='sequence-only')status='sequence-only';}
 return Object.freeze({status,observationAuthority:'caller-asserted-not-verified' as const,holdFence:true as const,automaticRetry:false as const,automaticSequenceChange:false as const,automaticRelease:false as const});
}

/** Reconciliation can complete only when both the independently observed
 * topic state and the second inventory equal the signed after-state. A sequence
 * intent without its durable done record is never treated as completion. */
export function requireTopicReconciledAfter(intent:TopicExecutionIntentDraft,review:{status:string;topicCommitPendingSha256:string;sequenceEvidence:{status:string;doneSha256:string|null}},inventory:{stagePresent:boolean;databaseSha256:string;schemaSha256:string;protectedPublicSha256:string;sequenceStateSha256:string;mediaSha256:string},pendingSha256:string){
 check(intent&&intent.format==='reader-production-topic-execution-intent/1'&&validHash(pendingSha256)&&review&&review.status==='observed-after'&&review.topicCommitPendingSha256===pendingSha256&&review.sequenceEvidence&&inventory&&inventory.stagePresent===false);
 check(inventory.databaseSha256===intent.databaseAfterSha256&&inventory.schemaSha256===intent.targetSchemaSha256&&inventory.protectedPublicSha256===intent.topic.afterPublicSha256&&inventory.mediaSha256===intent.mediaAfterSha256&&validHash(inventory.sequenceStateSha256));
 if(intent.topic.sequenceChangeNonTransactional)check(review.sequenceEvidence.status==='after-observed'&&validHash(review.sequenceEvidence.doneSha256));
 else check(review.sequenceEvidence.status==='not-recorded'&&review.sequenceEvidence.doneSha256===null);
 return true;
}

/** Transaction-local DML kernel for a future, independently authorized executor.
 * It does not create a connection, establish a fence, validate signatures,
 * journal COMMIT, change a sequence, or grant a production capability. Its
 * caller MUST already own a locked serializable transaction, authenticate the
 * exact transition and catalog, and roll back the entire transaction on error.
 * The production restore path intentionally does not call this function. */
export async function applyProjectedTopicRowsInTransaction(input:{
 tx:SourceSnapshotQuery;table:SourceSnapshotTable;transition:TopicTransition;
 expectedTransitionSha256:string;guard:(tx:SourceSnapshotQuery)=>Promise<void>;signal?:AbortSignal;
}):Promise<{rows:number;sequenceChanged:false;commitAttempted:false}>{
 const {tx,table,transition,guard,signal}=input;
 check(tx&&typeof tx.query==='function'&&typeof guard==='function'&&validHash(input.expectedTransitionSha256));
 check(transition&&transition.format==='reader-topic-transition/1'&&privateReleaseFingerprint(transition)===input.expectedTransitionSha256&&Array.isArray(transition.mutations)&&transition.mutations.length<=1_000_000);
 const columns=[['id','int4'],['name','text'],['slug','text'],['description','text'],['query_hints','text'],['enabled','bool'],['sort_order','int4'],['created_at','timestamptz'],['deleted_at','timestamptz'],['collection_interval_days','int4']] as const;
 check(table&&table.name==='topics'&&table.primaryKey.length===1&&table.primaryKey[0]==='id'&&table.columns.length===columns.length&&table.columns.every((column,index)=>column.name===columns[index][0]&&column.type===columns[index][1]&&column.nullable===(column.name==='deleted_at')));
 const casts={int4:'pg_catalog.int4',text:'pg_catalog.text',bool:'pg_catalog.bool',timestamptz:'pg_catalog.timestamptz'} as const;
 const quoted=columns.map(([name])=>'"'+name+'"'),values=columns.map(([,type],index)=>'$'+(index+1)+'::'+casts[type]),projection=quoted.map((name,index)=>name+'::text AS "c'+index+'"').join(',');
 const updateIndexes=columns.map(([name],index)=>READER_TOPIC_FIELDS.some(field=>field===name)?index:-1).filter(index=>index>=0);
 const insert='INSERT INTO "public"."topics" ('+quoted.join(',')+') VALUES ('+values.join(',')+') RETURNING '+projection;
 const seenIds=new Set<string>(),seenSlugs=new Set<string>();
 // Construct all statements before the first DML so malformed later entries do
 // not leave a partially processed transaction if a caller mishandles errors.
 const statements=transition.mutations.map(mutation=>{
  check(mutation&&['insert','update'].includes(mutation.action)&&typeof mutation.id==='string'&&/^[1-9]\d*$/.test(mutation.id)&&BigInt(mutation.id)<=2147483647n&&typeof mutation.slug==='string'&&mutation.slug.length>0&&!seenIds.has(mutation.id)&&!seenSlugs.has(mutation.slug));
  seenIds.add(mutation.id);seenSlugs.add(mutation.slug);
  const row=(value:unknown):value is (string|null)[]=>Array.isArray(value)&&value.length===columns.length&&value.every((cell,index)=>typeof cell==='string'||cell===null&&table.columns[index].nullable);
  check(row(mutation.after)&&mutation.after[0]===mutation.id&&mutation.after[2]===mutation.slug);
  if(mutation.action==='insert'){check(mutation.before===null);return {sql:insert,parameters:[...mutation.after],after:[...mutation.after]};}
  check(row(mutation.before)&&mutation.before[0]===mutation.id&&mutation.before[2]===mutation.slug);for(let index=0;index<columns.length;index++)if(!updateIndexes.includes(index))check(mutation.before[index]===mutation.after[index]);
  const changed=updateIndexes.filter(index=>mutation.before![index]!==mutation.after[index]);check(changed.length>0);
  const set=changed.map((index,position)=>quoted[index]+'=$'+(position+1)+'::'+casts[columns[index][1]]).join(',');
  const where=columns.map(([,type],index)=>quoted[index]+' IS NOT DISTINCT FROM $'+(changed.length+index+1)+'::'+casts[type]).join(' AND ');
  return {sql:'UPDATE "public"."topics" SET '+set+' WHERE '+where+' RETURNING '+projection,parameters:[...changed.map(index=>mutation.after[index]),...mutation.before],after:[...mutation.after]};
 });
 const ensure=async()=>{check(!signal?.aborted);await guard(tx);check(!signal?.aborted);};
 await ensure();const [settings]=(await tx.query("SELECT pg_catalog.current_setting('transaction_isolation') AS isolation,pg_catalog.current_setting('transaction_read_only') AS read_only,pg_catalog.current_setting('TimeZone') AS timezone,pg_catalog.current_setting('DateStyle') AS datestyle,pg_catalog.current_setting('extra_float_digits') AS float_digits")).rows;
 check(settings?.isolation==='serializable'&&settings.read_only==='off'&&settings.timezone==='UTC'&&settings.datestyle==='ISO, YMD'&&settings.float_digits==='3');
 for(const statement of statements){await ensure();const result=await tx.query(statement.sql,statement.parameters);check(result&&Array.isArray(result.rows)&&result.rows.length===1&&statement.after.every((cell,index)=>result.rows[0]['c'+index]===cell));await ensure();}
 return {rows:statements.length,sequenceChanged:false,commitAttempted:false};
}
