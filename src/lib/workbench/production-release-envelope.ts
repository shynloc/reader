/** Pure cross-checks for a proposed production release. This does not establish
 * trust, read source files or grant a production capability. No real pin exists. */
import {createHash,createPublicKey} from 'node:crypto';
import {isProxy} from 'node:util/types';
import {validatePrivateReleaseSourceReview,privateReleaseFingerprint} from './private-release-authority';
import {productionHostAttestationSigningBytes,productionHostProfileFingerprint} from './production-host-attestation';
import {productionOwnerReviewSigningBytes} from './production-owner-review';
import {productionReleaseStateProfileFingerprint,type ProductionStateProfile} from './private-release-production-state';
import {productionStateNonceConsumer} from './private-release-production-state';
import {assertProductionMaintenanceGate} from './production-maintenance-gate';
import {getPrivateReleaseSource} from './private-release-authority';
import {getVerifiedProductionHostBinding} from './production-host-attestation';
import {createProductionOwnerReviewAuthority} from './production-owner-review';
import {createProductionOwnerReplayConsumer} from './production-owner-replay-store';
import {getFinalizedProductionRunnerContext,type FinalizedProductionRunnerInputs} from './production-runner-authorization';
import {createProductionReleaseTarget,closeProductionReleaseTarget} from './private-release-production-target';
import {runProductionPrivateRelease} from './private-migration-production-release';
import {verifyOwnerReviewedReaderBaseline} from './production-reader-baseline';


type Code='unconfigured'|'invalid_envelope';
export class ProductionReleaseEnvelopeError extends Error{constructor(readonly code:Code){super('Production release entry refused ('+code+').');this.name='ProductionReleaseEnvelopeError';}toJSON(){return {code:this.code};}}
function fail(code:Code):never{throw new ProductionReleaseEnvelopeError(code);}
function check(value:unknown):asserts value{if(!value)fail('invalid_envelope');}
function object(value:unknown,keys?:readonly string[]):Record<string,unknown>{
  check(value&&typeof value==='object'&&!Array.isArray(value)&&!isProxy(value)&&[Object.prototype,null].includes(Object.getPrototypeOf(value)));
  const d=Object.getOwnPropertyDescriptors(value),own=Reflect.ownKeys(d);check(own.every(key=>typeof key==='string'&&d[key].enumerable&&Object.hasOwn(d[key],'value')));
  if(keys)check(own.length===keys.length&&keys.every(key=>Object.hasOwn(d,key)));
  return Object.fromEntries((own as string[]).map(key=>[key,d[key].value]));
}
function signature(value:unknown){check(typeof value==='string'&&/^[A-Za-z0-9_-]{86}$/.test(value));const bytes=Buffer.from(value,'base64url');check(bytes.length===64&&bytes.toString('base64url')===value);}
function hostKey(value:unknown){check(typeof value==='string'&&/^[A-Za-z0-9+/]{59}=$/.test(value));const der=Buffer.from(value,'base64');check(der.length===44&&der.toString('base64')===value);try{const key=createPublicKey({key:der,type:'spki',format:'der'});check(key.asymmetricKeyType==='ed25519'&&Buffer.from(key.export({type:'spki',format:'der'})).equals(der));}catch{fail('invalid_envelope');}return createHash('sha256').update(der).digest('hex');}

export const productionReleaseEntryPlan=Object.freeze({format:'reader-production-entry-plan/1',mode:'unconfigured',resourcesStarted:false,environmentRead:false,filesRead:false,fdRead:false,networkUsed:false,productionReleaseReady:false,executionAvailable:false,workerStarted:false,
  notProven:Object.freeze(['Independent Owner pin enrollment and revocation','Durable cross-process Owner review replay and global clock','Actual source sealing and trusted host provenance','Native fixed target and secret FD transport','Production maintenance window and rollback readiness'])});

/** Caller-supplied data receives structural and cross-field checks only. Owner and
 * host signatures are NOT verified here, and scope is NOT an authorization. */
export function inspectProductionReleaseEnvelope(value:unknown){
  try{
    const raw=object(value),v2=raw.format==='reader-production-release-envelope/2';const e=object(value,v2?['format','source','hostProfile','stateProfile','hostPublicKeySpkiBase64','ownerReview','hostAttestation','readerBaseline','prepareExpectedSchemaSha256']:['format','source','hostProfile','stateProfile','hostPublicKeySpkiBase64','ownerReview','hostAttestation']);check(e.format==='reader-production-release-envelope/1'||v2);if(v2)check(typeof e.prepareExpectedSchemaSha256==='string'&&(e.prepareExpectedSchemaSha256===''||/^[a-f0-9]{64}$/.test(e.prepareExpectedSchemaSha256))&&(e.readerBaseline===null||!!e.readerBaseline&&typeof e.readerBaseline==='object'&&!Array.isArray(e.readerBaseline)));
    const source=validatePrivateReleaseSourceReview(object(e.source)),sourceSha256=privateReleaseFingerprint(source),profile=object(e.hostProfile),profileSha256=productionHostProfileFingerprint(profile);
    check(profile.sourceCapabilityFingerprint===sourceSha256&&Object.entries(source).every(([key,item])=>profile[key]===item));
    const state=object(e.stateProfile),stateSha256=productionReleaseStateProfileFingerprint(state as ProductionStateProfile);check(Object.entries(state).every(([key,item])=>key==='format'||profile[key]===item));
    const owner=object(e.ownerReview,['format','profileSha256','hostPublicKeySha256','reviewId','issuedAt','expiresAt','signature']);const {signature:ownerSignature,...ownerUnsigned}=owner;signature(ownerSignature);productionOwnerReviewSigningBytes(ownerUnsigned);
    const hostKeySha256=hostKey(e.hostPublicKeySpkiBase64);check(owner.profileSha256===profileSha256&&owner.hostPublicKeySha256===hostKeySha256);
    const proof=object(e.hostAttestation),{signature:hostSignature,...hostUnsigned}=proof;signature(hostSignature);productionHostAttestationSigningBytes(hostUnsigned);
    check(proof.profileSha256===profileSha256&&Object.entries(profile).every(([key,item])=>key==='format'||proof[key]===item));
    check(Date.parse(String(proof.issuedAt))>=Date.parse(String(owner.issuedAt))&&Date.parse(String(proof.expiresAt))<=Date.parse(String(owner.expiresAt)));
    return Object.freeze({format:'reader-production-envelope-inspection/1',structuralConsistency:true,profileSha256,sourceReviewSha256:sourceSha256,stateProfileSha256:stateSha256,hostPublicKeySha256:hostKeySha256,reportedScope:profile.operationScope,
      ownerSignatureVerified:false,hostSignatureVerified:false,trustPinVerified:false,sourcePackageVerified:false,writerQuiescenceVerified:false,targetVerified:false,operationAuthorized:false,productionReleaseReady:false});
  }catch(error){if(error instanceof ProductionReleaseEnvelopeError)throw error;fail('invalid_envelope');}
}

/** The only production runner entry consumes a native finalized authorization.
 * Envelope bytes are rebound to the separately signed input before parsing. The
 * host binding was authenticated and its nonce consumed during native bootstrap;
 * Owner review is independently verified and consumed here without replaying the
 * already-consumed host nonce. An Owner-signed input is not itself a DB lease. */
export async function executeProductionReleaseEntry(value:{authorization:FinalizedProductionRunnerInputs;envelopeBytes:Uint8Array;databasePassword:string}){
  try{
    const input=object(value,['authorization','envelopeBytes','databasePassword']);
    const context=await getFinalizedProductionRunnerContext(input.authorization as FinalizedProductionRunnerInputs);
    const {gate,source,binding,store,ownerTrust}=context;
    check(source.format==='reader-final-release-source/1');
    await assertProductionMaintenanceGate(gate,{source,binding,store});
    const bytes=input.envelopeBytes;
    check(bytes instanceof Uint8Array&&!isProxy(bytes)&&bytes.byteLength>0&&bytes.byteLength<=32*1024*1024);
    check(typeof input.databasePassword==='string'&&input.databasePassword.length>=16&&input.databasePassword.length<=4096);
    const hash=createHash('sha256').update(bytes).digest('hex');
    check(hash===context.envelopeSha256);
    const envelope=object(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
    const profile=object(envelope.hostProfile);check(profile.format==='reader-production-host-profile/2'||profile.format==='reader-production-host-profile/4'&&(profile.operationScope==='prepare'||profile.operationScope==='read-only-plan'&&profile.planningKind==='prepare'||profile.operationScope==='reconcile'&&profile.checkpointKind==='prepare'));
    const inspection=inspectProductionReleaseEnvelope(envelope),host=getVerifiedProductionHostBinding(binding),sourceRecord=getPrivateReleaseSource(source);
    check(inspection.profileSha256===host.profileSha256&&inspection.hostPublicKeySha256===host.publicKeySha256&&inspection.sourceReviewSha256===source.fingerprint&&inspection.sourceReviewSha256===privateReleaseFingerprint(sourceRecord.review)&&inspection.stateProfileSha256===store.fingerprint&&inspection.reportedScope===context.operation);
    const proof=object(envelope.hostAttestation),{signature:_,...unsignedProof}=proof;
    check(createHash('sha256').update(productionHostAttestationSigningBytes(unsignedProof)).digest('hex')===host.attestationSha256);
    const replay=await createProductionOwnerReplayConsumer({store,source,expectedOwnerPublicKeySha256:ownerTrust.ownerPublicKeySha256});
    const owner=createProductionOwnerReviewAuthority({ownerPublicKeySpkiBase64:ownerTrust.ownerPublicKeySpkiBase64,expectedOwnerPublicKeySha256:ownerTrust.ownerPublicKeySha256,now:()=>Date.now(),consumeReview:replay});
    await owner.authorize({profile:envelope.hostProfile,hostPublicKeySpkiBase64:envelope.hostPublicKeySpkiBase64 as string,review:envelope.ownerReview,consumeHostNonce:productionStateNonceConsumer(store)});
    const facts=host.facts;
    // v2 carries an independently Owner-signed baseline review inside the
    // byte-for-byte authorized envelope. This attests what the Owner reviewed;
    // it does not claim that the Reader website signed the original artifact.
    const restoring=facts.operationScope==='apply'||facts.operationScope==='read-only-plan'&&facts.planningKind==='restore';
    const baseline=restoring&&envelope.readerBaseline?verifyOwnerReviewedReaderBaseline(envelope.readerBaseline,ownerTrust,{sourceFingerprint:String(facts.sourceCapabilityFingerprint),stableTargetFingerprint:String(facts.stableTargetFingerprint),targetDataSha256:String(facts.pgDataSha256)}):undefined;
    if(restoring&&!baseline)fail('unconfigured');
    const expectedPrepare=facts.operationScope==='prepare'?facts.expectedPreparedSchemaSha256:facts.operationScope==='read-only-plan'&&facts.planningKind==='prepare'?envelope.prepareExpectedSchemaSha256:'';
    if(facts.operationScope==='read-only-plan'&&facts.planningKind==='prepare'&&(typeof expectedPrepare!=='string'||!/^[a-f0-9]{64}$/.test(expectedPrepare)))fail('unconfigured');
    const target=await createProductionReleaseTarget({source,hostBinding:binding,stateStore:store,password:input.databasePassword});
    try{return await runProductionPrivateRelease({target,...(baseline?{baseline}:{}),...(typeof expectedPrepare==='string'&&expectedPrepare?{prepare:{expectedPreparedSchemaSha256:expectedPrepare}}:{})});}
    finally{await closeProductionReleaseTarget(target);}
  }catch(error){if(error instanceof ProductionReleaseEnvelopeError)throw error;fail('unconfigured');}
}
