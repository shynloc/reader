/** Structural v3 input only. This module never authenticates an envelope, creates
 * a source, opens a gate, reads secrets, contacts the host, or grants execution. */
import {isProxy} from 'node:util/types';
import {inspectProductionReleaseEnvelope} from './production-release-envelope';
import {privateReleaseFingerprint} from './private-release-authority';
import {privateMediaInventorySha256,type PrivateMediaInstallPlan} from './private-migration-media-plan';
import {productionMediaReviewSigningBytes} from './production-media-authority';

const HASH=/^[a-f0-9]{64}$/,KEY=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(?:png|jpg|webp|gif)$/;
const planKeys=['format','packetId','packetPlaintextSha256','sourceMediaInventorySha256','targetIdentitySha256','beforeMedia','afterMedia','unreferencedFiles','planSha256','authorization','transaction'];
const reviewKeys=['format','scope','sourceOperationId','intentSha256','baseHostBindingFingerprint','stateStoreId','operationId','windowGeneration','runnerContainerId','sourceFingerprint','sourceMediaInventorySha256','restorePlanSha256','planReceiptSha256','databaseBeforeSha256','databaseAfterSha256','migrationTimestamp','planSha256','mediaBeforeSha256','mediaAfterSha256','stableTargetFingerprint','issuedAt','expiresAt','nonce','ownerSignature','hostSignature'];
export class ProductionMediaEnvelopeError extends Error{readonly code='invalid_media_envelope';constructor(){super('Production media envelope is invalid.');this.name='ProductionMediaEnvelopeError';}}
function check(value:unknown):asserts value{if(!value)throw new ProductionMediaEnvelopeError();}
function object(value:unknown,keys?:readonly string[]):Record<string,unknown>{
 check(value&&typeof value==='object'&&!Array.isArray(value)&&!isProxy(value)&&[Object.prototype,null].includes(Object.getPrototypeOf(value)));
 const d=Object.getOwnPropertyDescriptors(value),names=Reflect.ownKeys(d);check(names.every(name=>typeof name==='string'&&d[name].enumerable&&Object.hasOwn(d[name],'value')));
 if(keys)check(names.length===keys.length&&keys.every(key=>Object.hasOwn(d,key)));
 return Object.fromEntries((names as string[]).map(key=>[key,d[key].value]));
}
function array(value:unknown,max:number):unknown[]{check(Array.isArray(value)&&!isProxy(value)&&value.length<=max);const d=Object.getOwnPropertyDescriptors(value);check(Reflect.ownKeys(d).every(key=>key==='length'||typeof key==='string'&&/^(0|[1-9]\d*)$/.test(key)&&Object.hasOwn(d[key],'value')));return Array.from({length:value.length},(_,index)=>{check(d[String(index)]&&Object.hasOwn(d[String(index)],'value'));return d[String(index)].value;});}
function mediaInventory(value:unknown){const v=object(value,['files','sha256']),files=array(v.files,100000).map(item=>{const row=object(item,['storageKey','size','sha256']);check(typeof row.storageKey==='string'&&KEY.test(row.storageKey)&&typeof row.size==='number'&&Number.isSafeInteger(row.size)&&row.size>=0&&typeof row.sha256==='string'&&HASH.test(row.sha256));return {storageKey:row.storageKey,size:row.size,sha256:row.sha256};});check(typeof v.sha256==='string'&&HASH.test(v.sha256)&&privateMediaInventorySha256(files)===v.sha256&&files.every((item,index)=>index===0||files[index-1].storageKey<item.storageKey));return {files,sha256:v.sha256};}
function signature(value:unknown){check(typeof value==='string'&&/^[A-Za-z0-9_-]{86}$/.test(value));const bytes=Buffer.from(value,'base64url');check(bytes.length===64&&bytes.toString('base64url')===value);}
/** Parse the entire plan without preserving untrusted getters or prototypes.
 * Authenticity and reconstruction from authenticated bytes happen separately. */
export function parseProductionMediaEnvelope(value:unknown){
 try{
  const input=object(value,['format','releaseEnvelope','mediaPlan','mediaReview','readerBaseline']);check(input.format==='reader-production-media-envelope/3');
  const base=object(input.releaseEnvelope),summary=inspectProductionReleaseEnvelope(base),profile=object(base.hostProfile),source=object(base.source),raw=object(input.mediaPlan,planKeys);
  check(raw.format==='reader-private-media-install-plan/1'&&raw.authorization==='not-granted'&&raw.transaction==='not-started');
  const beforeMedia=mediaInventory(raw.beforeMedia),afterMedia=mediaInventory(raw.afterMedia),unreferencedFiles=array(raw.unreferencedFiles,100000).map(value=>{check(typeof value==='string'&&KEY.test(value));return value;});
  check(unreferencedFiles.every((value,index)=>index===0||unreferencedFiles[index-1]<value));
  check(typeof raw.packetId==='string'&&raw.packetId===source.artifactId&&raw.packetPlaintextSha256===source.plaintextSha256&&typeof raw.sourceMediaInventorySha256==='string'&&HASH.test(raw.sourceMediaInventorySha256)&&raw.targetIdentitySha256===profile.stableTargetFingerprint&&(profile.format==='reader-production-host-profile/3'||profile.format==='reader-production-host-profile/4'||beforeMedia.files.length===0));
  const core={format:'reader-private-media-install-plan/1' as const,packetId:raw.packetId as string,packetPlaintextSha256:raw.packetPlaintextSha256 as string,sourceMediaInventorySha256:raw.sourceMediaInventorySha256 as string,targetIdentitySha256:raw.targetIdentitySha256 as string,beforeMedia,afterMedia,unreferencedFiles};
  check(typeof raw.planSha256==='string'&&HASH.test(raw.planSha256)&&privateReleaseFingerprint(core)===raw.planSha256);
  const plan:PrivateMediaInstallPlan={...core,planSha256:raw.planSha256,authorization:'not-granted',transaction:'not-started'};
  const review=object(input.mediaReview,reviewKeys),{ownerSignature,hostSignature,...unsigned}=review;signature(ownerSignature);signature(hostSignature);productionMediaReviewSigningBytes(unsigned);
  check(review.planSha256===plan.planSha256&&review.sourceFingerprint===summary.sourceReviewSha256&&review.sourceMediaInventorySha256===plan.sourceMediaInventorySha256&&review.mediaBeforeSha256===beforeMedia.sha256&&review.mediaAfterSha256===afterMedia.sha256&&review.stableTargetFingerprint===profile.stableTargetFingerprint&&review.operationId===profile.operationId&&review.windowGeneration===profile.windowGeneration&&review.runnerContainerId===profile.runnerContainerId&&review.stateStoreId===profile.stateStoreId);
  check(review.scope==='plan'&&profile.operationScope==='read-only-plan'&&profile.planningKind==='restore'||review.scope==='apply'&&profile.operationScope==='apply'||review.scope==='reconcile'&&profile.operationScope==='reconcile');
  if(review.scope==='reconcile')check(input.readerBaseline===null);else {const b=object(input.readerBaseline);object(b,b.format==='reader-production-unknown-baseline-review/1'?['format','sourceFingerprint','stableTargetFingerprint','targetDataSha256','resolutions','signature']:['format','sourceId','contextSha256','artifactSha256','context','signature']);}
  return {releaseEnvelope:base,readerBaseline:input.readerBaseline,plan,review:Object.freeze({...unsigned,ownerSignature,hostSignature}),inspection:Object.freeze({format:'reader-production-media-envelope-inspection/3' as const,scope:review.scope,sourceFingerprint:summary.sourceReviewSha256,planSha256:plan.planSha256,profileSha256:summary.profileSha256,structuralConsistency:true as const,signaturesVerified:false as const,sourceAuthenticated:false as const,gateGranted:false as const,productionReleaseReady:false as const})};
 }catch(error){if(error instanceof ProductionMediaEnvelopeError)throw error;throw new ProductionMediaEnvelopeError();}
}
