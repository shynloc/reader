/** An Owner-reviewed baseline is an explicit attestation, not proof issued by
 * the source website. Only independently pinned Owner keys can authorize it. */
import {createHash,createPublicKey,sign as createSignature,verify as verifySignature,type KeyObject} from 'node:crypto';
import {isProxy} from 'node:util/types';
import {CANONICAL_READER_SOURCE,readerContextFingerprint,type MigrationReaderContext,type TrustedReaderBaseline} from './private-migration-reader';
import {privateReleaseFingerprint} from './private-release-authority';

const DOMAIN='reader-workbench:production-reader-baseline:v1\0',HASH=/^[a-f0-9]{64}$/;
export class ProductionReaderBaselineError extends Error{readonly code='production_reader_baseline_invalid';constructor(){super('Reader baseline review is missing or invalid.');this.name='ProductionReaderBaselineError';}}
function check(value:unknown):asserts value{if(!value)throw new ProductionReaderBaselineError();}
function object(value:unknown,keys:readonly string[]):Record<string,unknown>{check(value&&typeof value==='object'&&!Array.isArray(value)&&!isProxy(value)&&[Object.prototype,null].includes(Object.getPrototypeOf(value)));const desc=Object.getOwnPropertyDescriptors(value);check(Reflect.ownKeys(desc).length===keys.length&&keys.every(key=>desc[key]?.enumerable&&Object.hasOwn(desc[key],'value')));return Object.fromEntries(keys.map(key=>[key,desc[key].value]));}
/** Sign only the canonical context fingerprint and supplied export artifact hash;
 * the Owner explicitly attests provenance and can inspect the complete context. */
export function productionReaderBaselineSigningBytes(value:unknown){const item=object(value,['format','sourceId','contextSha256','artifactSha256']);check(item.format==='reader-production-baseline-review/1'&&item.sourceId===CANONICAL_READER_SOURCE&&typeof item.contextSha256==='string'&&HASH.test(item.contextSha256)&&typeof item.artifactSha256==='string'&&HASH.test(item.artifactSha256)&&item.artifactSha256!=='0'.repeat(64));return Buffer.from(DOMAIN+'{'+Object.keys(item).sort().map(key=>JSON.stringify(key)+':'+JSON.stringify(item[key])).join(',')+'}','utf8');}
/** Explicit offline Owner action: sign a specific reviewed context and the
 * exact bytes of the source export. No key is read from disk, logged or stored
 * here; the caller supplies a private key object from its own secure channel.
 * The signature means the Owner attests provenance, not that Reader signed it. */
export function signOwnerReviewedReaderBaseline(context:MigrationReaderContext,artifact:Uint8Array,privateKey:KeyObject){
 try{
  check(artifact instanceof Uint8Array&&!isProxy(artifact)&&artifact.byteLength>0&&artifact.byteLength<=128*1024*1024);
  check(privateKey&&privateKey.type==='private'&&privateKey.asymmetricKeyType==='ed25519');
  const snapshot=structuredClone(context),review={format:'reader-production-baseline-review/1',sourceId:CANONICAL_READER_SOURCE,contextSha256:readerContextFingerprint(snapshot),artifactSha256:createHash('sha256').update(artifact).digest('hex')};
  const signature=createSignature(null,productionReaderBaselineSigningBytes(review),privateKey).toString('base64url');
  return Object.freeze({...review,context:snapshot,signature});
 }catch(error){if(error instanceof ProductionReaderBaselineError)throw error;throw new ProductionReaderBaselineError();}
}
export function productionUnknownBaselineSigningBytes(value:unknown){
 const item=object(value,['format','sourceFingerprint','stableTargetFingerprint','targetDataSha256','resolutions']);
 check(item.format==='reader-production-unknown-baseline-review/1'&&['sourceFingerprint','stableTargetFingerprint','targetDataSha256'].every(k=>typeof item[k]==='string'&&HASH.test(item[k] as string)&&!/^0+$/.test(item[k] as string)));
 check(item.resolutions&&typeof item.resolutions==='object'&&!Array.isArray(item.resolutions)&&!isProxy(item.resolutions)&&Object.keys(item.resolutions).length<=10000);
 return Buffer.from('reader-workbench:production-unknown-baseline:v1\0'+privateReleaseFingerprint(item),'utf8');
}
export function signOwnerUnknownReaderBaseline(value:unknown,privateKey:KeyObject){
 check(privateKey&&privateKey.type==='private'&&privateKey.asymmetricKeyType==='ed25519');const review=object(value,['format','sourceFingerprint','stableTargetFingerprint','targetDataSha256','resolutions']);
 return {...review,signature:createSignature(null,productionUnknownBaselineSigningBytes(review),privateKey).toString('base64url')};
}
export function verifyOwnerReviewedReaderBaseline(value:unknown,owner:{ownerPublicKeySpkiBase64:string;ownerPublicKeySha256:string},expected?:{sourceFingerprint:string;stableTargetFingerprint:string;targetDataSha256:string}):TrustedReaderBaseline{
 try{
  const candidate=object(value,Reflect.ownKeys(value as object) as string[]),unknown=candidate.format==='reader-production-unknown-baseline-review/1';
  const review=object(value,unknown?['format','sourceFingerprint','stableTargetFingerprint','targetDataSha256','resolutions','signature']:['format','sourceId','contextSha256','artifactSha256','context','signature']);
  const {context,signature,...signed}=review,bytes=unknown?productionUnknownBaselineSigningBytes(signed):productionReaderBaselineSigningBytes(signed);
  check(typeof owner.ownerPublicKeySpkiBase64==='string'&&/^[A-Za-z0-9+/]{59}=$/.test(owner.ownerPublicKeySpkiBase64)&&HASH.test(owner.ownerPublicKeySha256));
  const der=Buffer.from(owner.ownerPublicKeySpkiBase64,'base64');check(der.length===44&&der.toString('base64')===owner.ownerPublicKeySpkiBase64&&createHash('sha256').update(der).digest('hex')===owner.ownerPublicKeySha256);
  const key=createPublicKey({key:der,type:'spki',format:'der'});check(key.asymmetricKeyType==='ed25519'&&Buffer.from(key.export({type:'spki',format:'der'})).equals(der));
  check(typeof signature==='string'&&/^[A-Za-z0-9_-]{86}$/.test(signature));const sig=Buffer.from(signature,'base64url');check(sig.length===64&&sig.toString('base64url')===signature&&verifySignature(null,bytes,key,sig));
  if(unknown){check(expected&&signed.sourceFingerprint===expected.sourceFingerprint&&signed.stableTargetFingerprint===expected.stableTargetFingerprint&&signed.targetDataSha256===expected.targetDataSha256);const empty:MigrationReaderContext={topics:[],digests:[],items:[]};return {verification:{verified:true,sourceId:CANONICAL_READER_SOURCE,sha256:readerContextFingerprint(empty),mode:'unknown',sourceFingerprint:expected.sourceFingerprint,stableTargetFingerprint:expected.stableTargetFingerprint,targetDataSha256:expected.targetDataSha256,resolutions:structuredClone(signed.resolutions) as NonNullable<TrustedReaderBaseline['verification']['resolutions']>},context:empty};}
  const snapshot=structuredClone(context) as MigrationReaderContext;check(readerContextFingerprint(snapshot)===signed.contextSha256);
  return {verification:{verified:true,sourceId:CANONICAL_READER_SOURCE,sha256:signed.contextSha256 as string,artifactSha256:signed.artifactSha256 as string},context:snapshot};
 }catch(error){if(error instanceof ProductionReaderBaselineError)throw error;throw new ProductionReaderBaselineError();}
}
