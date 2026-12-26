import {verifyFinalSourcePackage} from './final-source-package';
import {privateReleaseFingerprint,validatePrivateReleaseSourceReview,type PrivateReleaseSourceReview} from './private-release-authority';
import {privateReleaseSourceProfiles} from './private-release-schema';
import {verifyPrivateMigrationPacket,getAuthenticatedPacketMedia,type VerifiedPrivateMigrationPacket} from './private-migration-packet';
import {createPrivateMigrationMediaStage,disposePrivateMigrationMediaStage,type AuthenticatedPrivateMigrationMedia,type PrivateMigrationMediaStage} from './private-migration-media-stage';

/** This creates an authenticated private staging candidate only. It is not a release
 * source, target authorization, filesystem install, or production maintenance gate. */
export type PrivateReleaseMediaCandidate={packet:VerifiedPrivateMigrationPacket;media:AuthenticatedPrivateMigrationMedia;stage:PrivateMigrationMediaStage};
const candidates=new WeakMap<object,{review:PrivateReleaseSourceReview;master:string}>();
/** Internal source receipt and key binding; never serialize this data. */
export function getPrivateReleaseMediaCandidate(value:PrivateReleaseMediaCandidate){const held=value&&candidates.get(value);if(!held)throw new PrivateReleaseMediaCandidateError();return held;}
export class PrivateReleaseMediaCandidateError extends Error{constructor(){super('Private release media candidate could not be prepared.');this.name='PrivateReleaseMediaCandidateError';}}
/** One-slot handoff bounds ciphertext memory independently of archive size. The
 * consumer cannot observe EOF until the outer receipt, length and SHA complete. */
function ciphertextHandoff(){
 let pending:{bytes:Uint8Array;accept:()=>void;reject:(error:Error)=>void}|undefined,finished=false,failure:Error|undefined,wake:(()=>void)|undefined;
 const notify=()=>{const callback=wake;wake=undefined;callback?.();};
 const stop=(reason:Error)=>{if(!failure)failure=reason;if(pending){const value=pending;pending=undefined;value.reject(reason);}notify();};
 return {
  async write(bytes:Uint8Array){if(failure||finished||pending)throw failure||new PrivateReleaseMediaCandidateError();await new Promise<void>((accept,reject)=>{pending={bytes,accept,reject};notify();});},
  async complete(){if(failure||pending)throw failure||new PrivateReleaseMediaCandidateError();finished=true;notify();},
  async abort(){stop(new PrivateReleaseMediaCandidateError());},
  stop,
  async *read():AsyncGenerator<Uint8Array>{try{for(;;){while(!pending&&!finished&&!failure)await new Promise<void>(resolve=>{wake=resolve;});if(failure)throw failure;if(!pending){if(finished)return;throw new PrivateReleaseMediaCandidateError();}const value=pending;pending=undefined;value.accept();yield value.bytes;}}finally{if(!finished)stop(new PrivateReleaseMediaCandidateError());}},
 };
}
export async function preparePrivateReleaseMediaCandidate(options:{source:AsyncIterable<Uint8Array>;masterKey:string;expected:PrivateReleaseSourceReview;approvedStageParent:string;signal?:AbortSignal}):Promise<PrivateReleaseMediaCandidate>{
 const expected=validatePrivateReleaseSourceReview(options.expected);let stage:PrivateMigrationMediaStage|undefined,success=false;
 try{
  // This private stage is provisional: neither its existence nor its contents
  // authorize a target before both nested archive verifiers complete.
  stage=await createPrivateMigrationMediaStage(options.approvedStageParent);
  const pipe=ciphertextHandoff();
  const outer=verifyFinalSourcePackage({source:options.source,masterKey:options.masterKey,expectedSourceId:expected.sourceId,signal:options.signal,sink:pipe});
  // Attach the failure handler before the consumer can stop, preventing an
  // abandoned producer or unhandled rejection when either side fails.
  const observed=outer.then(result=>({result,error:null}),error=>{pipe.stop(new PrivateReleaseMediaCandidateError());return {result:null,error};});
  let packet:VerifiedPrivateMigrationPacket,result:Awaited<typeof outer>;
  try{packet=await verifyPrivateMigrationPacket({source:pipe.read(),masterKey:options.masterKey,trustedSourceSchemas:privateReleaseSourceProfiles,signal:options.signal,mediaStage:stage});const outcome=await observed;if(!outcome.result)throw outcome.error;result=outcome.result;}
  catch(error){pipe.stop(new PrivateReleaseMediaCandidateError());await observed;throw error;}
  const receipt=result.receipt;if(privateReleaseFingerprint(receipt)!==expected.receiptSha256||receipt.bootId!==expected.bootId||receipt.instanceId!==expected.instanceId||receipt.jobId!==expected.jobId||receipt.snapshot.artifactId!==expected.artifactId||!(['cipherSha256','plaintextSha256','databaseSha256','schemaSha256'] as const).every(key=>receipt.snapshot[key]===expected[key]))throw new PrivateReleaseMediaCandidateError();
  if(packet.id!==expected.artifactId||packet.plaintextSha256!==expected.plaintextSha256||packet.databaseSha256!==expected.databaseSha256||packet.schemaSha256!==expected.schemaSha256)throw new PrivateReleaseMediaCandidateError();
  const media=getAuthenticatedPacketMedia(packet);if(!media)throw new PrivateReleaseMediaCandidateError();const candidate=Object.freeze({packet,media,stage});candidates.set(candidate,{review:expected,master:options.masterKey});success=true;return candidate;
 }catch{throw new PrivateReleaseMediaCandidateError();}
 finally{if(stage&&!success)await disposePrivateMigrationMediaStage(stage).catch(()=>{});}
}
