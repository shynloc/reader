/** Fixed two-stage native runner authorization. A bootstrap capability permits only
 * reading the exact approved source, envelope and secret descriptors. Target access
 * requires a verified source and durable single-use Owner review in the final stage. */
import {assertProductionMaintenanceGateOpened,assertProductionMaintenanceGateBootstrap,type VerifiedProductionMaintenanceGate} from './production-maintenance-gate';
import {getPrivateReleaseSource,type VerifiedPrivateReleaseSource} from './private-release-authority';
import {getProductionMediaSource,type VerifiedProductionMediaSource} from './production-media-authority';
type ProductionRunnerSource=VerifiedPrivateReleaseSource|VerifiedProductionMediaSource;
function assertSource(source:ProductionRunnerSource){try{getProductionMediaSource(source as VerifiedProductionMediaSource);}catch{getPrivateReleaseSource(source as VerifiedPrivateReleaseSource);}}
import {createReviewedHostAttestationAuthority,productionHostProfileFingerprint,type VerifiedProductionHostBinding} from './production-host-attestation';
import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {openReviewedProductionStateStore,productionReleaseStateProfileFingerprint,productionStateNonceConsumer,assertProductionStoreBinding,type ProductionStateProfile,type VerifiedProductionStateStore} from './private-release-production-state';
import {preflightProductionRunnerInputReview,authorizeProductionRunnerInputReview,getVerifiedProductionRunnerInputReview,openNativeRunnerOwnerTrust,verifyRunnerInputSignatureBeforeHost,type NativeRunnerOwnerTrust} from './production-runner-input-review';

declare const authorizedBrand:unique symbol,finalizedBrand:unique symbol;
export type AuthorizedProductionRunnerInputs=Readonly<{sourceSha256:string;envelopeSha256:string;operation:'prepare'|'read-only-plan'|'apply'|'reconcile';readonly [authorizedBrand]:true}>;
export type FinalizedProductionRunnerInputs=Readonly<{readonly [finalizedBrand]:true}>;
export class ProductionRunnerAuthorizationError extends Error{readonly code='production_runner_unconfigured';constructor(){super('Production runner authorization is not configured.');this.name='ProductionRunnerAuthorizationError';}}
type NativeContext={binding:VerifiedProductionHostBinding;store:VerifiedProductionStateStore;review:unknown};
type Bootstrap={gate:VerifiedProductionMaintenanceGate;binding:VerifiedProductionHostBinding;store:VerifiedProductionStateStore;review:unknown;sourceFingerprint:string;expires:number;ownerTrust:NativeRunnerOwnerTrust;state:'ready'|'spent'};
type Final={gate:VerifiedProductionMaintenanceGate;source:ProductionRunnerSource;binding:VerifiedProductionHostBinding;store:VerifiedProductionStateStore;reviewed:Awaited<ReturnType<typeof authorizeProductionRunnerInputReview>>;ownerTrust:NativeRunnerOwnerTrust;envelopeSha256:string;operation:AuthorizedProductionRunnerInputs['operation']};
const bootstraps=new WeakMap<object,Bootstrap>(),finals=new WeakMap<object,Final>();
/** Bootstrap is a fixed root-owned host-control file, never the source envelope.
 * An Owner signature is verified against the image-embedded key before any host
 * profile, public key or state location is admitted. The signed profile selects
 * the exact state profile; the native store then consumes the host nonce. */
async function openNativeProductionRunnerContext(gate:VerifiedProductionMaintenanceGate):Promise<NativeContext>{
 await assertProductionMaintenanceGateOpened(gate);
 try{
  const dir='/run/reader-release-control',path=dir+'/bootstrap.json';
  if(process.platform!=='linux'||typeof process.getuid!=='function'||typeof process.getgid!=='function'||process.getuid()!==100||process.getgid()!==101)throw new Error();
  const directory=await lstat(dir,{bigint:true}),before=await lstat(path,{bigint:true});
  if(!directory.isDirectory()||directory.isSymbolicLink()||directory.uid!==0n||directory.gid!==101n||(directory.mode&0o777n)!==0o750n||await realpath(dir)!==dir||!before.isFile()||before.isSymbolicLink()||before.nlink!==1n||before.uid!==0n||before.gid!==101n||(before.mode&0o777n)!==0o640n||before.size<1n||before.size>1048576n||await realpath(path)!==path)throw new Error();
  const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);let bytes:Buffer;
  try{const opened=await handle.stat({bigint:true});if(opened.dev!==before.dev||opened.ino!==before.ino||opened.size!==before.size||opened.mtimeNs!==before.mtimeNs||opened.ctimeNs!==before.ctimeNs)throw new Error();bytes=await handle.readFile();const after=await handle.stat({bigint:true}),atPath=await lstat(path,{bigint:true}),dirAfter=await lstat(dir,{bigint:true});if(after.dev!==opened.dev||after.ino!==opened.ino||after.size!==opened.size||after.mtimeNs!==opened.mtimeNs||after.ctimeNs!==opened.ctimeNs||atPath.dev!==opened.dev||atPath.ino!==opened.ino||atPath.size!==opened.size||atPath.mtimeNs!==opened.mtimeNs||atPath.ctimeNs!==opened.ctimeNs||dirAfter.dev!==directory.dev||dirAfter.ino!==directory.ino)throw new Error();}finally{await handle.close();}
  let raw:unknown;try{raw=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}finally{bytes.fill(0);}
  if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).sort().join(',')!=='format,hostAttestation,hostProfile,hostPublicKeySpkiBase64,runnerInputReview,stateProfile')throw new Error();
  const x=raw as Record<string,unknown>;if(x.format!=='reader-production-runner-bootstrap/1'||typeof x.hostPublicKeySpkiBase64!=='string')throw new Error();
  const trust=await openNativeRunnerOwnerTrust(),review=verifyRunnerInputSignatureBeforeHost(x.runnerInputReview,trust);
  const hostProfile=x.hostProfile as Record<string,unknown>,stateProfile=x.stateProfile as ProductionStateProfile;
  if(productionHostProfileFingerprint(hostProfile)!==review.profileSha256||!stateProfile||Object.entries(stateProfile).some(([key,value])=>key!=='format'&&hostProfile[key]!==value))throw new Error();
  const store=await openReviewedProductionStateStore({reviewedStateProfile:stateProfile,expectedStateProfileSha256:productionReleaseStateProfileFingerprint(stateProfile)});
  const host=createReviewedHostAttestationAuthority({reviewedProfile:hostProfile,expectedProfileSha256:review.profileSha256 as string,publicKeySpkiBase64:x.hostPublicKeySpkiBase64,expectedPublicKeySha256:review.hostPublicKeySha256 as string,now:()=>Date.now(),consumeNonce:productionStateNonceConsumer(store)});
  const binding=await host.verify(x.hostAttestation);await assertProductionStoreBinding(store,binding);
  await assertProductionMaintenanceGateBootstrap(gate,{binding,store});
  return {binding,store,review};
 }catch{throw new ProductionRunnerAuthorizationError();}
}
export async function getAuthorizedProductionRunnerInputs(gate:VerifiedProductionMaintenanceGate):Promise<AuthorizedProductionRunnerInputs>{
 const context=await openNativeProductionRunnerContext(gate),p=await preflightProductionRunnerInputReview({gate,...context});
 const capability=Object.freeze({sourceSha256:p.sourceSha256,envelopeSha256:p.envelopeSha256,operation:p.operation}) as AuthorizedProductionRunnerInputs;
 bootstraps.set(capability,{gate,binding:context.binding,store:context.store,review:p.review,sourceFingerprint:p.sourceFingerprint,expires:p.expires,ownerTrust:p.ownerTrust,state:'ready'});return capability;
}
/** Recheck before reading package bytes, secret FDs, or private media staging.
 * This preflight is not a target, lease or permission to write production. */
export async function assertAuthorizedProductionRunnerInputs(authorization:AuthorizedProductionRunnerInputs,gate:VerifiedProductionMaintenanceGate){
 const b=authorization&&bootstraps.get(authorization);if(!b||b.gate!==gate||b.state!=='ready'||Date.now()>=b.expires)throw new ProductionRunnerAuthorizationError();
 await assertProductionMaintenanceGateBootstrap(gate,{binding:b.binding,store:b.store});const trust=await openNativeRunnerOwnerTrust();if(trust.ownerPublicKeySha256!==b.ownerTrust.ownerPublicKeySha256||trust.ownerPublicKeySpkiBase64!==b.ownerTrust.ownerPublicKeySpkiBase64||Date.now()>=b.expires)throw new ProductionRunnerAuthorizationError();
 return Object.freeze({sourceSha256:authorization.sourceSha256,envelopeSha256:authorization.envelopeSha256,operation:authorization.operation});
}
/** Consumes the existing native persistent Owner replay record after the source
 * is fully authenticated. A failed/uncertain attempt stays spent in this process. */
export async function finalizeAuthorizedProductionRunnerInputs(authorization:AuthorizedProductionRunnerInputs,source:ProductionRunnerSource):Promise<FinalizedProductionRunnerInputs>{
 const b=authorization&&bootstraps.get(authorization);if(!b||b.state!=='ready'||Date.now()>=b.expires)throw new ProductionRunnerAuthorizationError();b.state='spent';
 assertSource(source);if(source.fingerprint!==b.sourceFingerprint)throw new ProductionRunnerAuthorizationError();
 const currentTrust=await openNativeRunnerOwnerTrust();if(currentTrust.ownerPublicKeySha256!==b.ownerTrust.ownerPublicKeySha256||currentTrust.ownerPublicKeySpkiBase64!==b.ownerTrust.ownerPublicKeySpkiBase64)throw new ProductionRunnerAuthorizationError();
 const reviewed=await authorizeProductionRunnerInputReview({gate:b.gate,source,binding:b.binding,store:b.store,review:b.review});
 const result=await getVerifiedProductionRunnerInputReview(reviewed,{gate:b.gate,source,binding:b.binding,store:b.store});
 if(result.sourceSha256!==authorization.sourceSha256||result.envelopeSha256!==authorization.envelopeSha256||result.operation!==authorization.operation)throw new ProductionRunnerAuthorizationError();
 const capability=Object.freeze({}) as FinalizedProductionRunnerInputs;finals.set(capability,{gate:b.gate,source,binding:b.binding,store:b.store,reviewed,ownerTrust:currentTrust,envelopeSha256:result.envelopeSha256,operation:result.operation});return capability;
}
/** Provides only the exact source/host/store enrolled at finalization, never
 * caller-supplied trust or a synthetic I/O adapter. Rechecks the full gate. */
export async function getFinalizedProductionRunnerContext(capability:FinalizedProductionRunnerInputs){
 const f=capability&&finals.get(capability);if(!f)throw new ProductionRunnerAuthorizationError();
 await getVerifiedProductionRunnerInputReview(f.reviewed,{gate:f.gate,source:f.source,binding:f.binding,store:f.store});
 const trust=await openNativeRunnerOwnerTrust();if(trust.ownerPublicKeySha256!==f.ownerTrust.ownerPublicKeySha256||trust.ownerPublicKeySpkiBase64!==f.ownerTrust.ownerPublicKeySpkiBase64)throw new ProductionRunnerAuthorizationError();
 return Object.freeze({gate:f.gate,source:f.source,binding:f.binding,store:f.store,ownerTrust:trust,envelopeSha256:f.envelopeSha256,operation:f.operation});
}
