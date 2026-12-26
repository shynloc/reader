/** Generate a reviewed, evidence-referencing clone workflow. No credentials,
 * source/target digests, operation IDs or migration timestamps are invented. */
import {readFileSync,writeFileSync,lstatSync,realpathSync} from 'node:fs';
import {resolve,join,dirname,basename} from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
const fail=()=>{throw Error('workflow_configuration_refused');};
const ref=(...keys)=>({$ref:keys}),uuid=()=>({$uuid:true}),zero='0'.repeat(64),when=(v)=>({ref:['restore','outcome','runnerResult','scope'],equals:v});
export function makeWorkflow(input){
 const fields=['sshAlias','releaseDirectory','ownerKeyPath','ownerPublicKeyPath','hostPublicKeyPath','expectedOwnerSha256','expectedHostSha256','writerPolicyPath','runnerPolicyPath','mediaObservationPath','sourcePackagePath','qaDirectory'];
 if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).length!==fields.length||!fields.every(k=>typeof input[k]==='string'&&input[k]))fail();
 if(!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(input.sshAlias)||!['expectedOwnerSha256','expectedHostSha256'].every(k=>/^[a-f0-9]{64}$/.test(input[k])&&!/^0+$/.test(input[k]))||input.expectedOwnerSha256===input.expectedHostSha256)fail();
 const qa=realpathSync(input.qaDirectory);if(!lstatSync(qa).isDirectory())fail();
 const nonce=randomUUID(),mediaDir=join(qa,'cutover-media-'+nonce),baselineDir=join(qa,'cutover-baseline-'+nonce);
 const base={sshAlias:input.sshAlias,releaseDirectory:resolve(input.releaseDirectory),ownerKeyPath:resolve(input.ownerKeyPath),ownerPublicKeyPath:resolve(input.ownerPublicKeyPath),hostPublicKeyPath:resolve(input.hostPublicKeyPath),expectedOwnerSha256:input.expectedOwnerSha256,expectedHostSha256:input.expectedHostSha256,writerPolicyPath:resolve(input.writerPolicyPath),runnerPolicyPath:resolve(input.runnerPolicyPath),mediaObservationPath:resolve(input.mediaObservationPath),sourcePackagePath:resolve(input.sourcePackagePath),profileRequestPath:null};
 const cfg=(mode,options={})=>({...base,readerBaselinePath:options.baseline??null,mode,prepareExpectedSchemaSha256:options.prepareSchema??'',mediaPlanPath:options.mediaPlan??null,mediaInputs:options.mediaInputs??null,archiveAfterSuccess:options.archive??true,topic:options.topic??null});
 const profile=(scope,stage,additional)=>({format:'reader-clone-profile-candidate-request/1',sourceId:ref('source','sourceId'),operationId:uuid(),operationScope:scope,schemaStage:stage,hashDomain:stage==='reader6'?'reader-public6-inventory/1':'reader-workbench22-inventory/1',...additional});
 const prepareRef=ref('probe','outcome','runnerResult','expectedPreparedSchemaSha256');
 const planResult=ref('preparePlan','outcome','runnerResult','planSha256');
 const baselinePath=ref('baseline','baselinePath'),planning=ref('baseline','planningInputSha256');
 const planPath=ref('mediaPlan','planPath'),stamp=ref('restore','migrationTimestamp');
 const restorePlan=ref('restore','outcome','runnerResult','restorePlanSha256'),after=ref('restore','outcome','runnerResult','predictedDatabaseSha256');
 const finalBaseline=ref('restore','readerBaselinePath'),finalPlanning=ref('restore','planningInputSha256');
 const prepReceipt=ref('prepare','outcome','runnerResult','receiptSha256');
 const media=(timestamp,receipt=zero,restore=zero,database=zero,intent='',before='')=>({migrationTimestamp:timestamp,planReceiptSha256:receipt,restorePlanSha256:restore,databaseAfterSha256:database,intentSha256:intent,databaseBeforeSha256:before});
 const reconcile=(name,applyName,isTopic)=>{
  const obs=name+'Observed';const k=['checkpointKind','checkpointOperationId','checkpointSha256','priorRunnerContainerId','priorRunnerHostPid','priorRunnerStartTicks','priorBackendPid','priorBackendStartEpochMicros','priorPostmasterStartEpochMicros','priorRunnerStopped','priorBackendAbsent','activeReleaseTransactions'];
  const observation={name:obs,observeReconcile:{operationId:ref(applyName,'operationId'),sourceId:ref('source','sourceId'),checkpointSha256:ref(applyName,'outcome','runnerResult','pendingSha256')},when:when(isTopic?'topic-review':'plan')};
  const details=Object.fromEntries(k.map(field=>[field,ref(obs,field)]));
  const receipt=ref('restore','outcome','runnerResult',isTopic?'topicReviewReceiptSha256':'planReceiptSha256');
  const intent=ref(applyName,'outcome','runnerResult',isTopic?'pendingSha256':'mediaIntentSha256');
  return [observation,{name,when:when(isTopic?'topic-review':'plan'),profileRequest:profile('reconcile','workbench22',details),config:cfg('media',{mediaPlan:planPath,mediaInputs:media(stamp,receipt,restorePlan,after,intent,ref('restore','databaseBeforeSha256')),archive:false,...(isTopic?{topic:{action:'commit-reconcile',sourceOperationId:ref(applyName,'operationId')}}:{})})}];
 };
 const stages=[
  {name:'probe',profileRequest:profile('read-only-plan','reader6',{planningKind:'prepare',planningInputSha256:{$planningPrepare:zero}}),config:cfg('prepare',{prepareSchema:zero})},
  {name:'preparePlan',profileRequest:profile('read-only-plan','reader6',{planningKind:'prepare',planningInputSha256:{$planningPrepare:prepareRef}}),config:cfg('prepare',{prepareSchema:prepareRef})},
  {name:'prepare',profileRequest:profile('prepare','reader6',{approvedPreparePlanSha256:planResult,expectedPreparedSchemaSha256:prepareRef}),config:cfg('prepare',{prepareSchema:prepareRef})},
  {name:'preparedInventory',observePreparedInventory:true},
  {name:'baseline',signUnknownBaseline:{fromStage:'prepare',inventoryStage:'preparedInventory',outputDirectory:baselineDir}},
  {name:'mediaPlan',prepareMediaPlan:{fromStage:'probe',outputDirectory:mediaDir}},
  {name:'restore',profileRequest:profile('read-only-plan','workbench22',{planningKind:'restore',planningInputSha256:planning}),config:cfg('media',{baseline:baselinePath,mediaPlan:planPath,mediaInputs:media({$now:true})})},
  {name:'apply',when:when('plan'),profileRequest:profile('apply','workbench22',{approvedRestorePlanSha256:restorePlan,preparedCheckpointSha256:prepReceipt}),config:cfg('media',{baseline:finalBaseline,mediaPlan:planPath,mediaInputs:media(stamp,ref('restore','outcome','runnerResult','planReceiptSha256'),restorePlan,after)})},
  ...reconcile('reconcile','apply',false),
  {name:'topicSign',when:when('topic-review'),profileRequest:profile('read-only-plan','workbench22',{planningKind:'restore',planningInputSha256:finalPlanning}),config:cfg('media',{baseline:finalBaseline,mediaPlan:planPath,mediaInputs:media(stamp),topic:{action:'sign',sourceOperationId:ref('restore','operationId')}})},
  {name:'topicApply',when:when('topic-review'),profileRequest:profile('apply','workbench22',{approvedRestorePlanSha256:restorePlan,preparedCheckpointSha256:prepReceipt}),config:cfg('media',{baseline:finalBaseline,mediaPlan:planPath,mediaInputs:media(stamp,ref('restore','outcome','runnerResult','topicReviewReceiptSha256'),restorePlan,after),topic:{action:'execute-joint',sourceOperationId:ref('restore','operationId')}})},
  ...reconcile('topicReconcile','topicApply',true)
 ];
 return {format:'reader-clone-automatic-workflow/1',sourcePackagePath:base.sourcePackagePath,stages,finish:'release-clone'};
}
if(process.argv[1]&&resolve(process.argv[1])===resolve(fileURLToPath(import.meta.url))){
 try{if(process.argv.length!==4)fail();const input=JSON.parse(readFileSync(process.argv[2],'utf8')),out=resolve(process.argv[3]);if(realpathSync(dirname(out))!==realpathSync(input.qaDirectory)||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\.json$/.test(basename(out)))fail();const workflow=makeWorkflow(input);writeFileSync(out,JSON.stringify(workflow,null,2)+'\n',{flag:'wx',mode:0o600});process.stdout.write(JSON.stringify({format:'reader-generated-workflow/1',path:out,stages:workflow.stages.length,authorizationGranted:false})+'\n');}
 catch{process.stderr.write('{"ok":false,"code":"workflow_configuration_refused"}\n');process.exitCode=1;}
}
