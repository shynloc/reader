/** Offline two-step Owner review. No files, keys, network or production state
 * are accessed here. A matching report is evidence of the reviewed bytes, not
 * proof of where they came from or authorization to release. */
import {createHash, type KeyObject} from 'node:crypto';
import {isProxy} from 'node:util/types';
import {CANONICAL_READER_SOURCE, readerContextFingerprint, type MigrationReaderContext} from './private-migration-reader';
import {ProductionReaderBaselineError, signOwnerReviewedReaderBaseline} from './production-reader-baseline';

const HASH=/^[a-f0-9]{64}$/;
const LIMIT=128*1024*1024;
export type ReaderBaselineReviewSummary={
  format:'reader-production-baseline-review-summary/1';
  sourceId:typeof CANONICAL_READER_SOURCE;
  contextSha256:string;
  artifactSha256:string;
  artifactBytes:number;
  counts:{topics:number;digests:number;items:number};
};

function fail():never{throw new ProductionReaderBaselineError();}
function snapshot(context:MigrationReaderContext,artifact:Uint8Array){
  if(!(artifact instanceof Uint8Array)||isProxy(artifact)||artifact.byteLength===0||artifact.byteLength>LIMIT)fail();
  const bytes=Buffer.from(artifact),copy=structuredClone(context);
  const contextSha256=readerContextFingerprint(copy);
  const summary:ReaderBaselineReviewSummary={format:'reader-production-baseline-review-summary/1',sourceId:CANONICAL_READER_SOURCE,
    contextSha256,artifactSha256:createHash('sha256').update(bytes).digest('hex'),artifactBytes:bytes.length,
    counts:{topics:copy.topics.length,digests:copy.digests.length,items:copy.items.length}};
  return {copy,bytes,summary};
}

/** The caller must also inspect the actual context and export provenance;
 * the compact summary deliberately contains no article bodies. */
export function prepareOwnerReaderBaselineReview(context:MigrationReaderContext,artifact:Uint8Array):ReaderBaselineReviewSummary{
  try{return snapshot(context,artifact).summary;}catch{throw new ProductionReaderBaselineError();}
}

/** Requires the exact independently reviewed context and artifact digests.
 * The two inputs are copied once and the copied values are both compared and
 * signed, preventing a caller from changing the reviewed inputs between those
 * steps. Comparing hashes does not establish their provenance or equivalence. */
export function signPreparedOwnerReaderBaseline(context:MigrationReaderContext,artifact:Uint8Array,
  reviewed:{contextSha256:string;artifactSha256:string},privateKey:KeyObject){
  try{
    if(!reviewed||isProxy(reviewed)||Object.getPrototypeOf(reviewed)!==Object.prototype)fail();
    const descriptors=Object.getOwnPropertyDescriptors(reviewed),keys=Reflect.ownKeys(descriptors);
    if(keys.length!==2||!['contextSha256','artifactSha256'].every(key=>descriptors[key]?.enumerable&&Object.hasOwn(descriptors[key],'value')))fail();
    const expectedContext=descriptors.contextSha256.value,expectedArtifact=descriptors.artifactSha256.value;
    if(typeof expectedContext!=='string'||!HASH.test(expectedContext)||typeof expectedArtifact!=='string'||!HASH.test(expectedArtifact))fail();
    const prepared=snapshot(context,artifact);
    if(prepared.summary.contextSha256!==expectedContext||prepared.summary.artifactSha256!==expectedArtifact)fail();
    return signOwnerReviewedReaderBaseline(prepared.copy,prepared.bytes,privateKey);
  }catch{throw new ProductionReaderBaselineError();}
}
