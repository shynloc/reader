/** Production-only fixed-input runner. Current native gate and authorization are
 * unconfigured, so this entry refuses before reading any input or secret.
 * It never uses the rehearsal CLI or accepts caller-selected paths, arguments,
 * credentials, authorization hooks or migration targets. */
import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {basename} from 'node:path';
import {openProductionMaintenanceGate,closeProductionMaintenanceGate,finishProductionMaintenanceGate} from '../src/lib/workbench/production-maintenance-gate';
import {getAuthorizedProductionRunnerInputs,assertAuthorizedProductionRunnerInputs,finalizeAuthorizedProductionRunnerInputs,getFinalizedProductionRunnerContext} from '../src/lib/workbench/production-runner-authorization';
import {verifyPrivateReleaseSource,validatePrivateReleaseSourceReview,createPrepareOnlySourceFromMedia} from '../src/lib/workbench/private-release-authority';
import {executeProductionReleaseEntry,inspectProductionReleaseEnvelope} from '../src/lib/workbench/production-release-envelope';
import {privateReleasePackageSource,readPrivateReleaseSecretFD} from './private-migration-release';
import {parseProductionMediaEnvelope} from '../src/lib/workbench/production-media-envelope';
import {preparePrivateReleaseMediaCandidate} from '../src/lib/workbench/private-release-media-candidate';
import {disposePrivateMigrationMediaStage} from '../src/lib/workbench/private-migration-media-stage';
import {verifyProductionMediaSource} from '../src/lib/workbench/production-media-authority';
import {executeProductionMediaEntry} from '../src/lib/workbench/private-migration-production-media-release';
import {getVerifiedPrivateMigrationPacket} from '../src/lib/workbench/private-migration-packet';
import {getVerifiedProductionHostBinding} from '../src/lib/workbench/production-host-attestation';
import {assertProductionMaintenanceGate} from '../src/lib/workbench/production-maintenance-gate';

const ROOT='/run/reader-production-input',SOURCE=ROOT+'/source.rwbfp',ENVELOPE=ROOT+'/envelope.json',MEDIA_STAGE='/run/reader-media-stage',HASH=/^[a-f0-9]{64}$/;
export class ProductionRunnerError extends Error{readonly code='production_runner_refused';constructor(){super('Production runner is unavailable or its authorized input is invalid.');this.name='ProductionRunnerError';}}
function check(value:unknown):asserts value{if(!value)throw new ProductionRunnerError();}
async function fixedEnvelope(expected:string){
  check(HASH.test(expected)&&process.platform==='linux'&&typeof process.getuid==='function'&&process.getuid()===100);
  const root=await lstat(ROOT,{bigint:true}),file=await lstat(ENVELOPE,{bigint:true});
  check(root.isDirectory()&&!root.isSymbolicLink()&&(root.mode&0o022n)===0n&&await realpath(ROOT)===ROOT);
  check(file.isFile()&&!file.isSymbolicLink()&&file.nlink===1n&&file.uid===100n&&(file.mode&0o077n)===0n&&file.size>0n&&file.size<=32n*1024n*1024n&&await realpath(ENVELOPE)===ENVELOPE);
  const handle=await open(ENVELOPE,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    const before=await handle.stat({bigint:true});check(before.dev===file.dev&&before.ino===file.ino&&before.size===file.size&&before.mtimeNs===file.mtimeNs&&before.ctimeNs===file.ctimeNs);
    const bytes=await handle.readFile(),after=await handle.stat({bigint:true}),pathAfter=await lstat(ENVELOPE,{bigint:true});
    check(after.dev===before.dev&&after.ino===before.ino&&after.size===before.size&&after.mtimeNs===before.mtimeNs&&after.ctimeNs===before.ctimeNs&&pathAfter.dev===before.dev&&pathAfter.ino===before.ino&&pathAfter.size===before.size&&pathAfter.mtimeNs===before.mtimeNs&&pathAfter.ctimeNs===before.ctimeNs&&createHash('sha256').update(bytes).digest('hex')===expected);
    return bytes;
  }finally{await handle.close();}
}
/** The downstream coordinator must consume the complete stream and authenticate
 * its package before any target write. No prefix of a mismatched stream grants
 * a source capability. */
async function* checkedSource(expected:string):AsyncGenerator<Uint8Array>{
  check(HASH.test(expected));const digest=createHash('sha256');
  for await(const chunk of privateReleasePackageSource(SOURCE)){digest.update(chunk);yield chunk;}
  check(digest.digest('hex')===expected);
}
/** Persist only a review candidate. Owner disposition and a later signed plan remain required. */
async function persistMediaReviewCandidate(candidate:Awaited<ReturnType<typeof preparePrivateReleaseMediaCandidate>>,finalized:Awaited<ReturnType<typeof finalizeAuthorizedProductionRunnerInputs>>){
 const context=await getFinalizedProductionRunnerContext(finalized);await assertProductionMaintenanceGate(context.gate,{source:context.source,binding:context.binding,store:context.store});
 const f=getVerifiedProductionHostBinding(context.binding).facts as unknown as Record<string,unknown>,data=getVerifiedPrivateMigrationPacket(candidate.packet);
 check(f.format==='reader-production-host-attestation/4'&&f.operationScope==='read-only-plan'&&f.planningKind==='prepare'&&f.mediaFiles===0&&f.mediaBytes===0&&f.mediaStagePresent===false&&typeof f.operationId==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(f.operationId)&&typeof f.stableTargetFingerprint==='string'&&HASH.test(f.stableTargetFingerprint));
 const document={format:'reader-production-media-review-candidate/1',operationId:f.operationId,packetId:candidate.packet.id,packetPlaintextSha256:candidate.packet.plaintextSha256,sourceMediaInventorySha256:data.media.summary.inventorySha256,targetIdentitySha256:f.stableTargetFingerprint,targetFiles:[],sourceFiles:data.media.files.map(file=>({storageKey:file.storageKey,size:file.size,sha256:file.sha256,requiresReview:file.requiresReview})),authorization:'not-granted'};
 const bytes=Buffer.from(JSON.stringify(document)+'\n','utf8');check(bytes.length>0&&bytes.length<=32*1024*1024);
 const parent=await lstat(MEDIA_STAGE,{bigint:true});check(parent.isDirectory()&&!parent.isSymbolicLink()&&parent.uid===100n&&(parent.mode&0o077n)===0n&&await realpath(MEDIA_STAGE)===MEDIA_STAGE);
 const path=MEDIA_STAGE+'/media-review-'+f.operationId+'.json',handle=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
 try{const stat=await handle.stat({bigint:true});check(stat.isFile()&&stat.uid===100n&&stat.nlink===1n&&(stat.mode&0o077n)===0n);await handle.writeFile(bytes);await handle.sync();const after=await handle.stat({bigint:true}),now=await lstat(MEDIA_STAGE,{bigint:true});check(after.size===BigInt(bytes.length)&&now.dev===parent.dev&&now.ino===parent.ino);await assertProductionMaintenanceGate(context.gate,{source:context.source,binding:context.binding,store:context.store});const dir=await open(MEDIA_STAGE,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{await dir.sync();}finally{await dir.close();}return {mediaCandidateSha256:createHash('sha256').update(bytes).digest('hex'),mediaCandidateBytes:bytes.length,mediaCandidateOperationId:f.operationId,mediaCandidateUnreferencedCount:document.sourceFiles.filter(file=>file.requiresReview).length};}finally{await handle.close();bytes.fill(0);}
}
export async function runFixedProductionRunner(){
  check(process.argv.length===2);
  // This native opener currently refuses before inspecting any other input.
  const gate=await openProductionMaintenanceGate();
  let finished=false;
  try{
  // A future independently bound, durable authorization must name exact inputs.
  const authorization=await getAuthorizedProductionRunnerInputs(gate);
  await assertAuthorizedProductionRunnerInputs(authorization,gate);
  const envelopeBytes=await fixedEnvelope(authorization.envelopeSha256);
  try{
    const envelope=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(envelopeBytes)) as Record<string,unknown>;
    if(envelope?.format==='reader-production-media-envelope/3'||envelope?.format==='reader-production-topic-envelope/1'){
      const parsed=parseProductionMediaEnvelope(envelope.format==='reader-production-topic-envelope/1'?envelope.mediaEnvelope:envelope),scope=parsed.inspection.scope==='plan'?'read-only-plan':parsed.inspection.scope;
      check(scope===authorization.operation);
      await assertAuthorizedProductionRunnerInputs(authorization,gate);
      const masterKey=readPrivateReleaseSecretFD(3,'master'),databasePassword=readPrivateReleaseSecretFD(4,'database');
      // Source bytes and the encrypted archive must authenticate completely before
      // the staged media is promoted into a source capability or reaches a target.
      const candidate=await preparePrivateReleaseMediaCandidate({source:checkedSource(authorization.sourceSha256),masterKey,expected:validatePrivateReleaseSourceReview(parsed.releaseEnvelope.source),approvedStageParent:MEDIA_STAGE});
      const source=verifyProductionMediaSource(candidate),finalized=await finalizeAuthorizedProductionRunnerInputs(authorization,source);
      const result=await executeProductionMediaEntry({authorization:finalized,envelopeBytes,databasePassword});
      // A successful read-only plan can re-authenticate the immutable package on
      // the next run. Apply/reconcile and any failure retain the stage for review.
      let stageCleanup:'review-required'|undefined;
      if(authorization.operation==='read-only-plan'&&result&&typeof result==='object'&&(result as {ok?:unknown}).ok===true){try{await disposePrivateMigrationMediaStage(candidate.stage);}catch{stageCleanup='review-required';}}
      finished=true;return stageCleanup?{...result,stageCleanup}:result;
    }
    const inspection=inspectProductionReleaseEnvelope(envelope);check(inspection.reportedScope===authorization.operation);
    await assertAuthorizedProductionRunnerInputs(authorization,gate);
    const masterKey=readPrivateReleaseSecretFD(3,'master'),databasePassword=readPrivateReleaseSecretFD(4,'database');
    const hostProfile=envelope.hostProfile as Record<string,unknown>;
    const schemaOnly=authorization.operation==='prepare'||authorization.operation==='read-only-plan'&&hostProfile.planningKind==='prepare'||authorization.operation==='reconcile'&&hostProfile.checkpointKind==='prepare';
    // Legacy v2 runners may have no stage volume; their original empty-media
    // source verifier remains available. A present stage is validated by the
    // media staging implementation and never silently bypassed if malformed.
    let hasStage=false;
    if(schemaOnly){try{await lstat(MEDIA_STAGE);hasStage=true;}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}}
    if(schemaOnly&&hasStage){
      // Nonempty media is fully authenticated and privately staged, but this
      // capability can only prepare the target schema; it cannot restore data.
      const candidate=await preparePrivateReleaseMediaCandidate({source:checkedSource(authorization.sourceSha256),masterKey,expected:validatePrivateReleaseSourceReview(envelope.source),approvedStageParent:MEDIA_STAGE});
      const source=await createPrepareOnlySourceFromMedia(verifyProductionMediaSource(candidate));
      const finalized=await finalizeAuthorizedProductionRunnerInputs(authorization,source);
      const result=await executeProductionReleaseEntry({authorization:finalized,envelopeBytes,databasePassword});
      const mediaReview=authorization.operation==='read-only-plan'&&hostProfile.format==='reader-production-host-profile/4'&&hostProfile.planningKind==='prepare'&&envelope.prepareExpectedSchemaSha256==='0'.repeat(64)&&result.ok?await persistMediaReviewCandidate(candidate,finalized):undefined;
      let stageCleanup:'review-required'|undefined;
      if((authorization.operation==='prepare'||authorization.operation==='read-only-plan')&&result&&typeof result==='object'&&(result as {ok?:unknown}).ok===true){try{await disposePrivateMigrationMediaStage(candidate.stage);}catch{stageCleanup='review-required';}}
      finished=true;return {...result,...(mediaReview||{}),...(stageCleanup?{stageCleanup}:{})};
    }
    // Source is authenticated fully before Owner replay consumption, target or DB writes.
    const source=await verifyPrivateReleaseSource({source:checkedSource(authorization.sourceSha256),masterKey,expected:validatePrivateReleaseSourceReview(envelope.source)});
    const finalized=await finalizeAuthorizedProductionRunnerInputs(authorization,source);
    const result=await executeProductionReleaseEntry({authorization:finalized,envelopeBytes,databasePassword});finished=true;return result;
  }finally{envelopeBytes.fill(0);}
  }finally{if(finished)await finishProductionMaintenanceGate(gate);else closeProductionMaintenanceGate(gate);}
}
/** Give the operator the signed-plan and durable receipt identifiers needed for
 * the next run. This exposes no keys, archive bytes or arbitrary error text. */
export function summarizeProductionRunnerResult(result:unknown){
 const value=result&&typeof result==='object'?result as Record<string,unknown>:{},ok=value.ok===true;
 const scope=typeof value.scope==='string'&&['prepare','read-only-plan','plan','apply','reconcile','topic-review','topic-execution-reconcile'].includes(value.scope)?value.scope:undefined;
 const status=typeof value.status==='string'&&/^[a-z][a-z0-9-]{0,63}$/.test(value.status)?value.status:undefined;
 const output:Record<string,unknown>={ok,...(scope?{scope}:{}),...(status?{status}:{}),...(!ok?{code:'production_release_incomplete'}:{})};
 if(typeof value.operationId==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.operationId))output.operationId=value.operationId;
 for(const key of ['receiptSha256','pendingCheckpointSha256','planReceiptSha256','restorePlanSha256','predictedDatabaseSha256','mediaIntentSha256','pendingSha256','topicReviewReceiptSha256','topicMediaJointSha256','topicMediaPlacementIntentSha256','topicWriteAuthorizationSha256','sequenceIntentSha256','sequenceDoneSha256','mediaReconciliationSha256','topicReconciliationSha256'])if(typeof value[key]==='string'&&HASH.test(value[key] as string))output[key]=value[key];
 const nested=value.result&&typeof value.result==='object'?value.result as Record<string,unknown>:undefined;
 if(scope==='read-only-plan'&&nested&&typeof nested.planSha256==='string'&&HASH.test(nested.planSha256))output.planSha256=nested.planSha256;
 if(scope==='read-only-plan'&&nested&&typeof nested.expectedPreparedSchemaSha256==='string'&&HASH.test(nested.expectedPreparedSchemaSha256)&&nested.transaction==='rolled-back'&&nested.persistentSchemaChanges===false){output.expectedPreparedSchemaSha256=nested.expectedPreparedSchemaSha256;output.transaction='rolled-back';}
 if(typeof value.phase==='string'&&/^[a-z][a-z0-9-]{0,63}$/.test(value.phase))output.phase=value.phase;
 if(typeof value.commitAcknowledged==='boolean')output.commitAcknowledged=value.commitAcknowledged;
 if(scope==='read-only-plan'&&ok&&typeof value.mediaCandidateSha256==='string'&&HASH.test(value.mediaCandidateSha256)&&typeof value.mediaCandidateBytes==='number'&&Number.isSafeInteger(value.mediaCandidateBytes)&&value.mediaCandidateBytes>0&&value.mediaCandidateBytes<=32*1024*1024&&typeof value.mediaCandidateOperationId==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.mediaCandidateOperationId)&&typeof value.mediaCandidateUnreferencedCount==='number'&&Number.isSafeInteger(value.mediaCandidateUnreferencedCount)&&value.mediaCandidateUnreferencedCount>=0&&value.mediaCandidateUnreferencedCount<=100000)Object.assign(output,{mediaCandidateSha256:value.mediaCandidateSha256,mediaCandidateBytes:value.mediaCandidateBytes,mediaCandidateOperationId:value.mediaCandidateOperationId,mediaCandidateUnreferencedCount:value.mediaCandidateUnreferencedCount});
 if(value.stageCleanup==='review-required')output.stageCleanup=value.stageCleanup;
 if((scope==='topic-review'||scope==='topic-execution-reconcile')&&value.topicTransition&&typeof value.topicTransition==='object')output.topicTransition=value.topicTransition;
 if(scope==='plan'&&status==='review-required'&&value.readerReview&&typeof value.readerReview==='object'){
  const review=value.readerReview as {issues?:Array<{id:string;code:string;subject:{type:string;slug?:string;field?:string};allowedResolutions:string[];status:string}>;topics?:Array<{slug:string;fields:Array<{field:string;source:unknown;target:unknown;baseline:unknown;decision:string}>}>};
  const blocked=(review.issues||[]).filter(issue=>issue.status==='blocked');output.readerIssueCount=blocked.length;output.readerIssues=blocked.slice(0,6).map(({id,code,subject,allowedResolutions})=>{const topic=subject.type==='topic'&&subject.field?review.topics?.find(t=>t.slug===subject.slug):undefined,field=topic?.fields.find(f=>f.field===subject.field);const evidence=field?{source:field.source,target:field.target,baseline:field.baseline}:undefined;return {id,code,subject,allowedResolutions,...(subject.field==='created_at'&&topic?{otherBusinessFieldsAgreed:topic.fields.filter(f=>f.field!=='created_at').every(f=>f.decision==='agreed')}:{}),...(evidence&&Buffer.byteLength(JSON.stringify(evidence))<=700?{evidence}:{evidenceOmitted:!!field})};});output.readerIssuesTruncated=blocked.length>6;
 }
 return output;
}
if(process.argv[1]&&/^private-production-runner\.(?:ts|js|cjs)$/.test(basename(process.argv[1]))){
  runFixedProductionRunner().then(result=>{const summary=summarizeProductionRunnerResult(result);process.stdout.write(JSON.stringify(summary)+'\n');process.exitCode=summary.ok===true?0:1;}).catch(()=>{process.stderr.write('{"ok":false,"code":"production_runner_refused"}\n');process.exitCode=1;});
}
