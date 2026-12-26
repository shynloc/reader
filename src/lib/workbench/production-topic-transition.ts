/** Read-only evidence format for a proposed three-way topic transition. It does
 * not grant permission, write the state volume, or release the physical fence.
 * PG sequence updates are non-transactional: row and sequence outcomes must be
 * recorded separately before an executor can safely be introduced. */
import {privateReleaseFingerprint} from './private-release-authority';
import {createHash,createPublicKey,verify as verifySignature} from 'node:crypto';
import {isProxy} from 'node:util/types';
import {getVerifiedProductionMediaBinding,type VerifiedProductionMediaBinding} from './production-media-authority';
import {getVerifiedProductionHostBinding} from './production-host-attestation';
import {getFinalizedProductionRunnerContext,type FinalizedProductionRunnerInputs} from './production-runner-authorization';
import type {PrivateMigrationRestorePlan} from './private-migration-restore';
import type {TopicTransition} from './production-topic-projection';
const HASH=/^[a-f0-9]{64}$/,UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export class ProductionTopicTransitionError extends Error{readonly code='production_topic_transition_invalid';constructor(){super('Reader topic transition evidence is invalid.');this.name='ProductionTopicTransitionError';}}
function check(value:unknown):asserts value{if(!value)throw new ProductionTopicTransitionError();}
type Seq={lastValue:string;isCalled:boolean};
function sequence(value:Seq){check(value&&typeof value.lastValue==='string'&&/^[1-9]\d*$/.test(value.lastValue)&&BigInt(value.lastValue)<=2147483647n&&typeof value.isCalled==='boolean');return {lastValue:value.lastValue,isCalled:value.isCalled};}
function equal(a:Seq,b:Seq){return a.lastValue===b.lastValue&&a.isCalled===b.isCalled;}
export type TopicTransitionPending=Readonly<{format:'reader-production-topic-pending/1';operationId:string;sourceFingerprint:string;stableTargetFingerprint:string;approvedRestorePlanSha256:string;topicTransitionSha256:string;beforePublicSha256:string;afterPublicSha256:string;beforePublicRowsSha256:string;afterPublicRowsSha256:string;otherPublicTablesSha256:string;otherSequencesSha256:string;sequenceBefore:Seq;sequenceAfter:Seq;sequenceChangeNonTransactional:boolean;authorization:'not-granted'}>;
/** Callers must persist and authenticate this exact body under an independently
 * signed plan and native lease before any DML or sequence transition. */
export function createTopicTransitionPending(input:{operationId:string;sourceFingerprint:string;stableTargetFingerprint:string;approvedRestorePlanSha256:string;transition:TopicTransition}):TopicTransitionPending{
 check(input&&UUID.test(input.operationId)&&HASH.test(input.sourceFingerprint)&&HASH.test(input.stableTargetFingerprint)&&HASH.test(input.approvedRestorePlanSha256));const t=input.transition;
 check(t&&t.format==='reader-topic-transition/1'&&[t.sourcePlanSha256,t.beforePublicSha256,t.afterPublicSha256,t.beforePublicRowsSha256,t.afterPublicRowsSha256,t.otherPublicTablesSha256,t.otherSequencesSha256,t.beforeTopicsSha256,t.afterTopicsSha256].every(v=>typeof v==='string'&&HASH.test(v))&&Array.isArray(t.mutations));
 const before=sequence(t.sequenceBefore),after=sequence(t.sequenceAfter),changed=!equal(before,after);check(changed===t.sequenceChangeNonTransactional);
 return Object.freeze({format:'reader-production-topic-pending/1',operationId:input.operationId,sourceFingerprint:input.sourceFingerprint,stableTargetFingerprint:input.stableTargetFingerprint,approvedRestorePlanSha256:input.approvedRestorePlanSha256,topicTransitionSha256:privateReleaseFingerprint(t),beforePublicSha256:t.beforePublicSha256,afterPublicSha256:t.afterPublicSha256,beforePublicRowsSha256:t.beforePublicRowsSha256,afterPublicRowsSha256:t.afterPublicRowsSha256,otherPublicTablesSha256:t.otherPublicTablesSha256,otherSequencesSha256:t.otherSequencesSha256,sequenceBefore:Object.freeze(before),sequenceAfter:Object.freeze(after),sequenceChangeNonTransactional:changed,authorization:'not-granted'});
}
/** Caller data is not proof. Native read-only observation must authenticate the
 * row digest and sequence against the held target separately. Never retry, move
 * the sequence backwards, finish the lease or release the fence here. */
export function classifyTopicTransition(pending:TopicTransitionPending,observed:{publicRowsSha256:string;otherPublicTablesSha256:string;otherSequencesSha256:string;sequence:Seq}){
 check(pending&&pending.format==='reader-production-topic-pending/1'&&pending.authorization==='not-granted'&&observed&&[observed.publicRowsSha256,observed.otherPublicTablesSha256,observed.otherSequencesSha256].every(value=>typeof value==='string'&&HASH.test(value)));const before=sequence(pending.sequenceBefore),after=sequence(pending.sequenceAfter),actual=sequence(observed.sequence);
 const rowBefore=observed.publicRowsSha256===pending.beforePublicRowsSha256,rowAfter=observed.publicRowsSha256===pending.afterPublicRowsSha256,seqBefore=equal(actual,before),seqAfter=equal(actual,after);
 const othersUnchanged=observed.otherPublicTablesSha256===pending.otherPublicTablesSha256&&observed.otherSequencesSha256===pending.otherSequencesSha256;
 const status=!othersUnchanged?'diverged':rowBefore&&rowAfter&&seqBefore&&seqAfter?'indistinguishable':rowBefore&&seqBefore?'not-applied':rowAfter&&seqAfter?'applied':rowAfter&&seqBefore?'database-only':rowBefore&&seqAfter?'sequence-only':'diverged';
 return {status,observationAuthority:'caller-asserted-not-verified' as const,holdFence:true as const,automaticRetry:false as const,automaticRelease:false as const};
}

const REVIEW_DOMAIN='reader-workbench:production-topic-review:v1\0';
const REVIEW_KEYS=['format','mediaBindingFingerprint','topicReviewReceiptSha256','pendingSha256','issuedAt','expiresAt','nonce'] as const;
function plain(value:unknown,keys:readonly string[]):Record<string,unknown>{
 check(value&&typeof value==='object'&&!Array.isArray(value)&&!isProxy(value)&&[Object.prototype,null].includes(Object.getPrototypeOf(value)));
 const descriptors=Object.getOwnPropertyDescriptors(value),names=Reflect.ownKeys(descriptors);check(names.length===keys.length&&keys.every(key=>descriptors[key]?.enumerable&&Object.hasOwn(descriptors[key],'value')));
 return Object.fromEntries(keys.map(key=>[key,descriptors[key].value]));
}
function time(value:unknown){check(typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value));const ms=Date.parse(value);check(Number.isSafeInteger(ms)&&ms>=0&&new Date(ms).toISOString()===value);return ms;}
function unsignedReview(value:unknown){
 const c=plain(value,REVIEW_KEYS);check(c.format==='reader-production-topic-review/1'&&['mediaBindingFingerprint','topicReviewReceiptSha256','pendingSha256','nonce'].every(key=>typeof c[key]==='string'&&HASH.test(c[key] as string)));
 const from=time(c.issuedAt),until=time(c.expiresAt);check(until>from&&until-from<=15*60_000);return c;
}
/** A domain-separated review of the exact pending body; it conveys no authority
 * without separately verifying signatures and binding to the real runner. */
export function productionTopicReviewSigningBytes(value:unknown){const c=unsignedReview(value);return Buffer.from(REVIEW_DOMAIN+'{'+Object.keys(c).sort().map(k=>JSON.stringify(k)+':'+JSON.stringify(c[k])).join(',')+'}','utf8');}
function key(spki:string,pin:string){check(typeof spki==='string'&&/^[A-Za-z0-9+/]{59}=$/.test(spki)&&HASH.test(pin));const der=Buffer.from(spki,'base64');check(der.length===44&&der.toString('base64')===spki&&createHash('sha256').update(der).digest('hex')===pin);const k=createPublicKey({key:der,type:'spki',format:'der'});check(k.asymmetricKeyType==='ed25519'&&Buffer.from(k.export({type:'spki',format:'der'})).equals(der));return k;}
function signature(value:unknown,bytes:Buffer,k:ReturnType<typeof createPublicKey>){check(typeof value==='string'&&/^[A-Za-z0-9_-]{86}$/.test(value));const sig=Buffer.from(value,'base64url');check(sig.length===64&&sig.toString('base64url')===value&&verifySignature(null,bytes,k,sig));}
/** Signature-only evidence, not a consumed nonce, native pending record, write
 * capability, or authorization to release a fence. A signed plan still cannot
 * be applied while the restore core's topic-change blocker is present. */
export async function inspectSignedTopicTransition(input:{authorization:FinalizedProductionRunnerInputs;binding:VerifiedProductionMediaBinding;plan:PrivateMigrationRestorePlan;sourceOperationId:string;topicReviewReceiptSha256:string;hostPublicKeySpkiBase64:string;review:unknown}){
 const context=await getFinalizedProductionRunnerContext(input.authorization),binding=getVerifiedProductionMediaBinding(input.binding),host=getVerifiedProductionHostBinding(binding.base),plan=input.plan;
 check(context.source===binding.source&&context.binding===binding.base&&(context.operation==='read-only-plan'&&binding.claim.scope==='plan'||context.operation==='apply'&&binding.claim.scope==='apply')&&plan&&plan.topicTransition&&plan.canApply===false&&plan.blockingCodes.includes('topic_change_not_implemented'));
 const {planSha256,...withoutHash}=plan;check(HASH.test(planSha256)&&createHash('sha256').update(JSON.stringify(withoutHash)).digest('hex')===planSha256&&(binding.claim.scope==='plan'&&binding.claim.restorePlanSha256==='0'.repeat(64)||binding.claim.scope==='apply'&&binding.claim.restorePlanSha256===planSha256)&&plan.targetDataSha256===binding.claim.databaseBeforeSha256&&plan.protectedPublicSha256===plan.topicTransition.beforePublicSha256);
 check(UUID.test(input.sourceOperationId));const pending=createTopicTransitionPending({operationId:input.sourceOperationId,sourceFingerprint:binding.claim.sourceFingerprint,stableTargetFingerprint:binding.claim.stableTargetFingerprint,approvedRestorePlanSha256:planSha256,transition:plan.topicTransition});
 const review=plain(input.review,[...REVIEW_KEYS,'ownerSignature','hostSignature']),{ownerSignature,hostSignature,...unsigned}=review,c=unsignedReview(unsigned),bytes=productionTopicReviewSigningBytes(c);
 check(c.mediaBindingFingerprint===input.binding.fingerprint&&HASH.test(input.topicReviewReceiptSha256)&&c.topicReviewReceiptSha256===input.topicReviewReceiptSha256&&c.pendingSha256===privateReleaseFingerprint(pending)&&context.ownerTrust.ownerPublicKeySha256!==host.publicKeySha256);
 signature(ownerSignature,bytes,key(context.ownerTrust.ownerPublicKeySpkiBase64,context.ownerTrust.ownerPublicKeySha256));signature(hostSignature,bytes,key(input.hostPublicKeySpkiBase64,host.publicKeySha256));
 const now=Date.now();check(now>=time(c.issuedAt)&&now<time(c.expiresAt)&&time(c.issuedAt)>=time(binding.claim.issuedAt)&&time(c.expiresAt)<=time(binding.claim.expiresAt));
 await getFinalizedProductionRunnerContext(input.authorization);getVerifiedProductionMediaBinding(input.binding);
 return Object.freeze({pending,reviewSha256:createHash('sha256').update(bytes).digest('hex'),nonce:c.nonce as string,issuedAt:c.issuedAt as string,expiresAt:c.expiresAt as string,signaturesVerified:true as const,replayConsumed:false as const,durablePending:false as const,authorization:'not-granted' as const,holdFence:true as const});
}
