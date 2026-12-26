/** Independent production-runner input review. This is not a launcher and does
 * not open a gate. Native Owner trust enrollment remains unconfigured. */
import {createHash,createPublicKey,verify as verifySignature} from 'node:crypto';
import {isProxy} from 'node:util/types';
import {constants} from 'node:fs';
import {lstat,open,readFile,realpath} from 'node:fs/promises';
import {assertProductionMaintenanceGate,assertProductionMaintenanceGateBootstrap,type VerifiedProductionMaintenanceGate} from './production-maintenance-gate';
import {getVerifiedProductionHostBinding,type VerifiedProductionHostBinding} from './production-host-attestation';
import {getPrivateReleaseSource,type VerifiedPrivateReleaseSource} from './private-release-authority';
import {getProductionMediaSource,type VerifiedProductionMediaSource} from './production-media-authority';
export type ProductionRunnerSource=VerifiedPrivateReleaseSource|VerifiedProductionMediaSource;
function assertAuthenticatedRunnerSource(source:ProductionRunnerSource){try{getProductionMediaSource(source as VerifiedProductionMediaSource);}catch{getPrivateReleaseSource(source as VerifiedPrivateReleaseSource);}}
import {assertProductionStateStore,type VerifiedProductionStateStore} from './private-release-production-state';
import {createProductionOwnerReplayConsumer,isNativeProductionOwnerReplayConsumer} from './production-owner-replay-store';
import type {ProductionOwnerReviewClaim} from './production-owner-review';

const FORMAT='reader-production-runner-input-review/1',DOMAIN='reader-workbench:production-runner-input-review:v1\0';
const HASH=/^[a-f0-9]{64}$/,UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const fields=['format','reviewId','profileSha256','hostPublicKeySha256','sourceFingerprint','sourceSha256','envelopeSha256','imageId','runnerContainerId','windowGeneration','operation','issuedAt','expiresAt'] as const;
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
export class ProductionRunnerInputReviewError extends Error{readonly code='production_runner_review_refused';constructor(){super('Production runner input review unavailable or invalid.');this.name='ProductionRunnerInputReviewError';}}
function check(value:unknown):asserts value{if(!value)throw new ProductionRunnerInputReviewError();}
function object(value:unknown,keys:readonly string[]):Record<string,unknown>{
  check(value&&typeof value==='object'&&!Array.isArray(value)&&!isProxy(value)&&[Object.prototype,null].includes(Object.getPrototypeOf(value)));
  const d=Object.getOwnPropertyDescriptors(value);check(Reflect.ownKeys(d).length===keys.length&&keys.every(key=>d[key]?.enumerable&&Object.hasOwn(d[key],'value')));
  return Object.fromEntries(keys.map(key=>[key,d[key].value]));
}
function timestamp(value:unknown){check(typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value));const n=Date.parse(value);check(Number.isSafeInteger(n)&&n>=0&&new Date(n).toISOString()===value);return n;}
function unsigned(value:unknown){
  const x=object(value,fields);check(x.format===FORMAT&&typeof x.reviewId==='string'&&UUID.test(x.reviewId));
  for(const name of ['profileSha256','hostPublicKeySha256','sourceFingerprint','sourceSha256','envelopeSha256','runnerContainerId'])check(typeof x[name]==='string'&&HASH.test(x[name] as string));
  check(typeof x.imageId==='string'&&/^sha256:[a-f0-9]{64}$/.test(x.imageId)&&typeof x.windowGeneration==='string'&&UUID.test(x.windowGeneration)&&['prepare','read-only-plan','apply','reconcile'].includes(String(x.operation)));
  const issued=timestamp(x.issuedAt),expires=timestamp(x.expiresAt);check(expires>issued&&expires-issued<=900000);return x;
}
/** Owner signs exact input hashes and execution identity; this pure function
 * creates no authorization and reads no external state. */
export function productionRunnerInputReviewSigningBytes(value:unknown):Buffer{
  const x=unsigned(value);return Buffer.from(DOMAIN+'{'+Object.keys(x).sort().map(key=>JSON.stringify(key)+':'+JSON.stringify(x[key])).join(',')+'}','utf8');
}
export type NativeRunnerOwnerTrust={ownerPublicKeySpkiBase64:string;ownerPublicKeySha256:string};
const TRUST_ROOT='/app/release-production/trust';
/** The only owner anchor is bundled into the immutable, read-only runner image.
 * The owner must independently approve the exact image digest before provisioning.
 * Caller, environment, envelope, runtime bind mounts and network cannot supply it. */
export async function openNativeRunnerOwnerTrust():Promise<NativeRunnerOwnerTrust>{
 try{
  check(process.platform==='linux'&&typeof process.getuid==='function'&&typeof process.getgid==='function'&&process.getuid()===100&&process.getgid()===101);
  const mounts=(await readFile('/proc/self/mountinfo','utf8')).split('\n').filter(Boolean).map(line=>line.split(' '));
  const root=mounts.find(parts=>parts[4]==='/');check(root&&root[5].split(',').includes('ro'));
  // A bind mount at any ancestor can replace the image's anchor independently.
  check(!mounts.some(parts=>['/app','/app/release-production',TRUST_ROOT,TRUST_ROOT+'/owner.spki',TRUST_ROOT+'/owner.sha256'].includes(parts[4])));
  for(const path of ['/app','/app/release-production',TRUST_ROOT]){const d=await lstat(path,{bigint:true});check(d.isDirectory()&&!d.isSymbolicLink()&&d.uid===0n&&(d.mode&0o022n)===0n&&await realpath(path)===path);}
  async function fixed(name:string,max:number){const path=TRUST_ROOT+'/'+name,before=await lstat(path,{bigint:true});check(before.isFile()&&!before.isSymbolicLink()&&before.nlink===1n&&before.uid===0n&&(before.mode&0o022n)===0n&&before.size>0n&&before.size<=BigInt(max)&&await realpath(path)===path);const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{const held=await handle.stat({bigint:true});check(held.dev===before.dev&&held.ino===before.ino&&held.size===before.size&&held.mtimeNs===before.mtimeNs&&held.ctimeNs===before.ctimeNs);const bytes=await handle.readFile(),after=await handle.stat({bigint:true}),atPath=await lstat(path,{bigint:true});check(after.dev===held.dev&&after.ino===held.ino&&after.size===held.size&&after.mtimeNs===held.mtimeNs&&after.ctimeNs===held.ctimeNs&&atPath.dev===held.dev&&atPath.ino===held.ino&&atPath.size===held.size&&atPath.mtimeNs===held.mtimeNs&&atPath.ctimeNs===held.ctimeNs);return bytes;}finally{await handle.close();}}
  const der=await fixed('owner.spki',44),pinText=(await fixed('owner.sha256',65)).toString('ascii');check(der.length===44&&/^[a-f0-9]{64}\n$/.test(pinText)&&sha(der)===pinText.trim());const key=createPublicKey({key:der,type:'spki',format:'der'});check(key.asymmetricKeyType==='ed25519'&&Buffer.from(key.export({type:'spki',format:'der'})).equals(der));
  return Object.freeze({ownerPublicKeySpkiBase64:der.toString('base64'),ownerPublicKeySha256:pinText.trim()});
 }catch{throw new ProductionRunnerInputReviewError();}
}
/** Verifies an Owner-signed, fixed review before the host nonce consumer exists.
 * The caller must independently enroll trust; this does not grant input access. */
export function verifyRunnerInputSignatureBeforeHost(value:unknown,trust:NativeRunnerOwnerTrust):Readonly<Record<string,unknown>&{profileSha256:string;hostPublicKeySha256:string;signature:string}>{
 try{
  const d=object(value,[...fields,'signature']),{signature,...values}=d,x=unsigned(values);
  check(typeof trust.ownerPublicKeySpkiBase64==='string'&&/^[A-Za-z0-9+/]{59}=$/.test(trust.ownerPublicKeySpkiBase64)&&HASH.test(trust.ownerPublicKeySha256)&&x.hostPublicKeySha256!==trust.ownerPublicKeySha256);
  const der=Buffer.from(trust.ownerPublicKeySpkiBase64,'base64');check(der.length===44&&der.toString('base64')===trust.ownerPublicKeySpkiBase64&&sha(der)===trust.ownerPublicKeySha256);const key=createPublicKey({key:der,type:'spki',format:'der'});check(key.asymmetricKeyType==='ed25519'&&Buffer.from(key.export({type:'spki',format:'der'})).equals(der));
  check(typeof signature==='string'&&/^[A-Za-z0-9_-]{86}$/.test(signature));const bytes=Buffer.from(signature,'base64url');check(bytes.length===64&&bytes.toString('base64url')===signature&&verifySignature(null,productionRunnerInputReviewSigningBytes(x),key,bytes));
  const now=Date.now();check(Number.isSafeInteger(now)&&now>=timestamp(x.issuedAt)&&now<timestamp(x.expiresAt));return Object.freeze({...x,signature}) as Readonly<Record<string,unknown>&{profileSha256:string;hostPublicKeySha256:string;signature:string}>;
 }catch(error){if(error instanceof ProductionRunnerInputReviewError)throw error;throw new ProductionRunnerInputReviewError();}
}
/** Stage one checks an independent Owner signature and host binding without a
 * source object. It grants only permission to read the exact approved package
 * and secret FDs; it does not consume the final nonce or authorize a target.
 * The native bootstrap still fails closed until a continuous gate exists. */
export async function preflightProductionRunnerInputReview(options:{gate:VerifiedProductionMaintenanceGate;binding:VerifiedProductionHostBinding;store:VerifiedProductionStateStore;review:unknown}){
  await assertProductionMaintenanceGateBootstrap(options.gate,{binding:options.binding,store:options.store});
  const trust=await openNativeRunnerOwnerTrust();
  try{
    const d=object(options.review,[...fields,'signature']),{signature,...values}=d,x=unsigned(values),binding=getVerifiedProductionHostBinding(options.binding),facts=binding.facts;
    await assertProductionStateStore(options.store);
    check(x.profileSha256===binding.profileSha256&&x.hostPublicKeySha256===binding.publicKeySha256&&x.sourceFingerprint===facts.sourceCapabilityFingerprint&&x.imageId===facts.imageId&&x.runnerContainerId===facts.runnerContainerId&&x.windowGeneration===facts.windowGeneration&&x.operation===facts.operationScope);
    check(typeof trust.ownerPublicKeySpkiBase64==='string'&&/^[A-Za-z0-9+/]{59}=$/.test(trust.ownerPublicKeySpkiBase64)&&HASH.test(trust.ownerPublicKeySha256)&&trust.ownerPublicKeySha256!==binding.publicKeySha256);
    const der=Buffer.from(trust.ownerPublicKeySpkiBase64,'base64');check(der.length===44&&der.toString('base64')===trust.ownerPublicKeySpkiBase64&&sha(der)===trust.ownerPublicKeySha256);
    const key=createPublicKey({key:der,type:'spki',format:'der'});check(key.asymmetricKeyType==='ed25519'&&Buffer.from(key.export({type:'spki',format:'der'})).equals(der));
    check(typeof signature==='string'&&/^[A-Za-z0-9_-]{86}$/.test(signature));const bytes=Buffer.from(signature,'base64url');check(bytes.length===64&&bytes.toString('base64url')===signature);
    const signed=productionRunnerInputReviewSigningBytes(x),issued=timestamp(x.issuedAt),expires=timestamp(x.expiresAt),now=Date.now();check(verifySignature(null,signed,key,bytes)&&Number.isSafeInteger(now)&&now>=issued&&now<expires);
    await assertProductionMaintenanceGateBootstrap(options.gate,{binding:options.binding,store:options.store});getVerifiedProductionHostBinding(options.binding);check(Date.now()>=now&&Date.now()<expires);
    return Object.freeze({sourceSha256:x.sourceSha256 as string,envelopeSha256:x.envelopeSha256 as string,sourceFingerprint:x.sourceFingerprint as string,operation:x.operation as 'prepare'|'read-only-plan'|'apply'|'reconcile',review:Object.freeze({...x,signature}),ownerTrust:trust,expires});
  }catch(error){if(error instanceof ProductionRunnerInputReviewError)throw error;throw new ProductionRunnerInputReviewError();}
}
declare const brand:unique symbol;
export type VerifiedProductionRunnerInputReview={readonly format:'reader-verified-production-runner-input/1';readonly [brand]:true};
type Held={gate:VerifiedProductionMaintenanceGate;source:ProductionRunnerSource;binding:VerifiedProductionHostBinding;store:VerifiedProductionStateStore;sourceSha256:string;envelopeSha256:string;operation:'prepare'|'read-only-plan'|'apply'|'reconcile';expires:number;reviewSha256:string};
const held=new WeakMap<object,Held>();
export async function authorizeProductionRunnerInputReview(options:{gate:VerifiedProductionMaintenanceGate;source:ProductionRunnerSource;binding:VerifiedProductionHostBinding;store:VerifiedProductionStateStore;review:unknown}):Promise<VerifiedProductionRunnerInputReview>{
  // No review fields or caller-supplied trust anchors are read until native gate.
  await assertProductionMaintenanceGate(options.gate,{source:options.source,binding:options.binding,store:options.store});
  const trust=await openNativeRunnerOwnerTrust();
  try{
    const d=object(options.review,[...fields,'signature']),{signature,...values}=d,x=unsigned(values),binding=getVerifiedProductionHostBinding(options.binding),facts=binding.facts;
    assertAuthenticatedRunnerSource(options.source);await assertProductionStateStore(options.store);
    check(x.profileSha256===binding.profileSha256&&x.hostPublicKeySha256===binding.publicKeySha256&&x.sourceFingerprint===options.source.fingerprint&&x.sourceFingerprint===facts.sourceCapabilityFingerprint&&x.imageId===facts.imageId&&x.runnerContainerId===facts.runnerContainerId&&x.windowGeneration===facts.windowGeneration&&x.operation===facts.operationScope);
    check(typeof trust.ownerPublicKeySpkiBase64==='string'&&/^[A-Za-z0-9+/]{59}=$/.test(trust.ownerPublicKeySpkiBase64)&&HASH.test(trust.ownerPublicKeySha256)&&trust.ownerPublicKeySha256!==binding.publicKeySha256);
    const der=Buffer.from(trust.ownerPublicKeySpkiBase64,'base64');check(der.length===44&&der.toString('base64')===trust.ownerPublicKeySpkiBase64&&sha(der)===trust.ownerPublicKeySha256);
    const key=createPublicKey({key:der,type:'spki',format:'der'});check(key.asymmetricKeyType==='ed25519'&&Buffer.from(key.export({type:'spki',format:'der'})).equals(der));
    check(typeof signature==='string'&&/^[A-Za-z0-9_-]{86}$/.test(signature));const signatureBytes=Buffer.from(signature,'base64url');check(signatureBytes.length===64&&signatureBytes.toString('base64url')===signature);
    const signed=productionRunnerInputReviewSigningBytes(x);check(verifySignature(null,signed,key,signatureBytes));const issued=timestamp(x.issuedAt),expires=timestamp(x.expiresAt),now=Date.now();check(Number.isSafeInteger(now)&&now>=issued&&now<expires);
    // Existing native journal gives cross-process nonce consumption and durable
    // fsync. The distinct signing-domain digest is stored in its profile field.
    const consumer=await createProductionOwnerReplayConsumer({store:options.store,source:options.source,expectedOwnerPublicKeySha256:trust.ownerPublicKeySha256});check(isNativeProductionOwnerReplayConsumer(consumer));
    const reviewSha256=sha(signed),claim:ProductionOwnerReviewClaim={format:'reader-production-owner-review-claim/1',reviewId:x.reviewId as string,profileSha256:reviewSha256,ownerPublicKeySha256:trust.ownerPublicKeySha256,hostPublicKeySha256:binding.publicKeySha256,issuedAt:x.issuedAt as string,expiresAt:x.expiresAt as string,observedAtEpochMs:now};
    check(await consumer(claim)===true);check(Date.now()>=now&&Date.now()<expires);
    await assertProductionMaintenanceGate(options.gate,{source:options.source,binding:options.binding,store:options.store});getVerifiedProductionHostBinding(options.binding);
    const capability=Object.freeze({format:'reader-verified-production-runner-input/1' as const}) as VerifiedProductionRunnerInputReview;
    held.set(capability,{gate:options.gate,source:options.source,binding:options.binding,store:options.store,sourceSha256:x.sourceSha256 as string,envelopeSha256:x.envelopeSha256 as string,operation:x.operation as Held['operation'],expires,reviewSha256});return capability;
  }catch(error){if(error instanceof ProductionRunnerInputReviewError)throw error;throw new ProductionRunnerInputReviewError();}
}
export async function getVerifiedProductionRunnerInputReview(capability:VerifiedProductionRunnerInputReview,options:{gate:VerifiedProductionMaintenanceGate;source:ProductionRunnerSource;binding:VerifiedProductionHostBinding;store:VerifiedProductionStateStore}){
  const item=capability&&held.get(capability);check(item&&item.gate===options.gate&&item.source===options.source&&item.binding===options.binding&&item.store===options.store&&Date.now()<item.expires);
  await assertProductionMaintenanceGate(item.gate,{source:item.source,binding:item.binding,store:item.store});getVerifiedProductionHostBinding(item.binding);
  check(Date.now()<item.expires);return {sourceSha256:item.sourceSha256,envelopeSha256:item.envelopeSha256,operation:item.operation,reviewSha256:item.reviewSha256};
}
