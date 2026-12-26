/** Explicit v2 operations. This is not a configured launcher, maintenance controller,
 * worker bootstrap or deployment approval. The rehearsal coordinator remains separate. */
import {getVerifiedProductionHostBinding} from './production-host-attestation';
import {getPrivateReleaseSource,privateReleaseFingerprint} from './private-release-authority';
import {restorePrivateMigrationReleaseCore,PrivateMigrationRestoreError,type PrivateMigrationRestoreOptions,type PrivateMigrationRestoreResult} from './private-migration-restore';
import {preparePrivateReleaseSchema} from './private-release-schema';
import {PRODUCTION_PUBLIC_TABLES,inspectProductionReleaseInventory,productionPreparePlanSha256,ProductionInventoryError,type ProductionInventory} from './private-release-production-inventory';
import {acquireProductionReleaseLease,persistProductionPending,readProductionPending,finishProductionReleaseLease,verifyProductionPreparedReceipt,sameProductionInventoryStamp,ProductionReleaseStateError,type ProductionInventoryStamp} from './private-release-production-state';
import {productionReleaseTargetContext,assertProductionTargetInventory,mintProductionReleaseCorePermit,withProductionReleaseLease,probeProductionPreparedSchema,ProductionReleaseTargetError,type VerifiedProductionReleaseTarget} from './private-release-production-target';
import type {TrustedReaderBaseline} from './private-migration-reader';
import type {SourceSnapshotQuery} from './source-snapshot';

type Code='production_review_required'|'production_scope_refused'|'production_target_changed'|'production_operation_failed';
export class ProductionReleaseError extends Error{constructor(readonly code:Code){super('Production release operation refused ('+code+').');this.name='ProductionReleaseError';}toJSON(){return {code:this.code};}}
function fail(code:Code):never{throw new ProductionReleaseError(code);}
function check(value:unknown,code:Code):asserts value{if(!value)fail(code);}
const HASH=/^[a-f0-9]{64}$/;
const flags={productionReleaseReady:false as const,launcherIdentityVerified:false as const,workerStarted:false as const,mediaCoverage:'verified-empty' as const,sourceOrigin:'not-asserted' as const,automaticRetry:false as const,stateHistoryPreserved:true as const};
type Options={target:VerifiedProductionReleaseTarget;baseline?:TrustedReaderBaseline;prepare?:{expectedPreparedSchemaSha256:string}};
const same=(a:unknown,b:unknown)=>privateReleaseFingerprint(a)===privateReleaseFingerprint(b);
async function settings(tx:SourceSnapshotQuery,readOnly:boolean){await tx.query(readOnly?'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY':'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE READ WRITE');await tx.query("SET LOCAL TIME ZONE 'UTC'");await tx.query("SET LOCAL DateStyle='ISO,YMD'");await tx.query('SET LOCAL extra_float_digits=3');await tx.query("SET LOCAL search_path='pg_catalog','public'");await tx.query("SET LOCAL lock_timeout='5000ms'");await tx.query("SET LOCAL statement_timeout='30000ms'");}
async function ddlNamespace(tx:SourceSnapshotQuery,expected:'public'|'pg_catalog'){const [row]=(await tx.query("SELECT current_schema() AS creation_schema,to_json(current_schemas(true)) AS lookup_schemas,to_regprocedure('now()')::oid='pg_catalog.now()'::regprocedure::oid AS builtin_now")).rows;check(row?.creation_schema===expected&&JSON.stringify(row.lookup_schemas)===JSON.stringify(['pg_catalog','public'])&&row.builtin_now===true,'production_target_changed');}
export function productionPlanningInputSha256(value:{kind:'prepare';expectedPreparedSchemaSha256:string}|{kind:'restore';baseline:TrustedReaderBaseline}){return privateReleaseFingerprint({...value,sessionPolicy:'preserve',topicPolicy:'retain-target'});}
function stampFromFacts(f:Record<string,unknown>):ProductionInventoryStamp{return {schemaStage:f.schemaStage as 'reader6'|'workbench22',hashDomain:f.hashDomain as ProductionInventoryStamp['hashDomain'],algorithm:'sha256-json-typed-pk/1',schemaSha256:String(f.pgSchemaSha256),dataSha256:String(f.pgDataSha256),protectedPublicSha256:String(f.protectedPublicSha256)};}

/** The caller selects no scope or core mode. Both are obtained from the live opaque
 * host binding. A plan never upgrades into prepare/apply, even with an approved hash. */
export async function runProductionPrivateRelease(options:Options){
  const target=productionReleaseTargetContext(options.target),f=getVerifiedProductionHostBinding(target.binding).facts as unknown as Record<string,unknown>,source=getPrivateReleaseSource(target.source),scope=f.operationScope;
  check(['prepare','read-only-plan','apply','reconcile'].includes(String(scope)),'production_scope_refused');
  if(source.prepareOnly)check(scope==='prepare'||scope==='read-only-plan'&&f.planningKind==='prepare'||scope==='reconcile'&&f.checkpointKind==='prepare','production_scope_refused');
  const operationFlags={...flags,mediaCoverage:source.prepareOnly?'source-authenticated-target-empty' as const:flags.mediaCoverage};
  const input=():PrivateMigrationRestoreOptions=>{check(options.baseline,'production_review_required');return {packet:source.packet,target:target.database,applicationMasterKey:source.master,identityPolicy:'preserve',sessionPolicy:'preserve',executionPolicy:'isolated-rehearsal',reader:{baseline:options.baseline}};};
  let reconciliation:Awaited<ReturnType<typeof readProductionPending>>|undefined;
  if(scope==='reconcile'){
    reconciliation=await readProductionPending({store:target.store,source:target.source,operationId:String(f.checkpointOperationId)});const r=reconciliation.record;
    check(!sameProductionInventoryStamp(r.before,r.after)&&reconciliation.sha256===f.checkpointSha256&&r.kind===f.checkpointKind&&r.runnerContainerId===f.priorRunnerContainerId&&r.backend.pid===f.priorBackendPid&&r.backend.backendStartEpochMicros===f.priorBackendStartEpochMicros&&r.backend.postmasterStartEpochMicros===f.priorPostmasterStartEpochMicros,'production_review_required');
  }
  if(scope==='apply'){const prepared=await verifyProductionPreparedReceipt({store:target.store,source:target.source,receiptSha256:String(f.preparedCheckpointSha256)});check(same(prepared.after,stampFromFacts(f)),'production_target_changed');}
  if(scope==='read-only-plan'){
    const planning=f.planningKind==='prepare'?{kind:'prepare' as const,expectedPreparedSchemaSha256:options.prepare?.expectedPreparedSchemaSha256||''}:{kind:'restore' as const,baseline:options.baseline!};check(planning.kind==='prepare'?HASH.test(planning.expectedPreparedSchemaSha256):!!planning.baseline,'production_review_required');check(productionPlanningInputSha256(planning)===f.planningInputSha256,'production_review_required');
  }
  const lease=await acquireProductionReleaseLease({store:target.store,binding:target.binding,source:target.source,backend:target.backend});let pending:Awaited<ReturnType<typeof persistProductionPending>>|undefined,commitAcknowledged=false,phase='operation';
  try{
    return await withProductionReleaseLease(options.target,lease,async()=>{
      if(scope==='read-only-plan'){
        const probing=f.planningKind==='prepare'&&options.prepare!.expectedPreparedSchemaSha256==='0'.repeat(64);
        const result=probing?await probeProductionPreparedSchema(options.target,lease):f.planningKind==='prepare'?await target.database.transaction(async tx=>{await settings(tx,true);const before=await assertProductionTargetInventory(tx,options.target);return {planSha256:productionPreparePlanSha256(before,options.prepare!.expectedPreparedSchemaSha256),canApply:true,inventory:before.stamp};}):await restorePrivateMigrationReleaseCore({...input(),mode:'plan'},await mintProductionReleaseCorePermit(options.target,lease));
        const receiptSha256=await finishProductionReleaseLease(lease,{status:'completed',checkpointSha256:null});return {ok:true,scope,...operationFlags,databaseReadOnly:!probing,filesystemWrites:'nonce-lease-receipt' as const,result,receiptSha256};
      }
      if(scope==='reconcile'){
        const observed=await target.database.transaction(async tx=>{await settings(tx,true);return (await assertProductionTargetInventory(tx,options.target)).stamp;}),r=reconciliation!.record,status=same(observed,r.after)?'applied-verified' as const:same(observed,r.before)?'not-applied-verified' as const:'diverged' as const;
        if(status==='diverged')return {ok:false,scope,status,...operationFlags,checkpointPreserved:true,databaseReadOnly:true,filesystemWrites:'nonce-lease' as const,observed,reconcileRequired:true,leaseRetained:true};
        const receiptSha256=await finishProductionReleaseLease(lease,{status,checkpointSha256:reconciliation!.sha256});return {ok:true,scope,status,...operationFlags,checkpointPreserved:true,databaseReadOnly:true,filesystemWrites:'nonce-lease-receipt' as const,observed,receiptSha256};
      }
      let result:unknown;
      if(scope==='prepare'){
        result=await target.database.transaction(async tx=>{
          await settings(tx,false);await tx.query('LOCK TABLE '+PRODUCTION_PUBLIC_TABLES.map(name=>'public."'+name+'"').join(',')+' IN ACCESS EXCLUSIVE MODE');
          phase='prepare-before-inventory';const before=await assertProductionTargetInventory(tx,options.target);check(before.stamp.schemaStage==='reader6'&&before.publicProjectionSha256===f.preparePublicProjectionSha256&&before.sequenceStateSha256===f.prepareSequenceStateSha256,'production_target_changed');const planSha256=productionPreparePlanSha256(before,String(f.expectedPreparedSchemaSha256));check(planSha256===f.approvedPreparePlanSha256,'production_review_required');
          // Omitting pg_catalog preserves its implicit first lookup position while
          // making public the creation namespace. Never put public before an explicitly
          // listed pg_catalog: fixed DDL defaults such as NOW must resolve to builtins.
          phase='prepare-ddl';await ddlNamespace(tx,'pg_catalog');await tx.query("SET LOCAL search_path='public'");await ddlNamespace(tx,'public');await preparePrivateReleaseSchema(tx);await ddlNamespace(tx,'public');await tx.query("SET LOCAL search_path='pg_catalog','public'");await ddlNamespace(tx,'pg_catalog');phase='prepare-after-inventory';const after=await inspectProductionReleaseInventory(tx,'workbench22',before.tables);phase='prepare-public-guard';check(after.stamp.schemaSha256===f.expectedPreparedSchemaSha256&&after.publicProjectionSha256===before.publicProjectionSha256&&after.sequenceStateSha256===before.sequenceStateSha256&&after.receipts.filter(receipt=>!PRODUCTION_PUBLIC_TABLES.includes(receipt.name as typeof PRODUCTION_PUBLIC_TABLES[number])).every(receipt=>receipt.rowCount===0),'production_target_changed');return {prepared:true,planSha256,before,after};
        });
      }else result=await restorePrivateMigrationReleaseCore({...input(),mode:'fixture-only',expectedPlanSha256:String(f.approvedRestorePlanSha256)},await mintProductionReleaseCorePermit(options.target,lease));
      commitAcknowledged=true;check(pending,'production_operation_failed');const receiptSha256=await finishProductionReleaseLease(lease,{status:'completed',checkpointSha256:pending.sha256});return {ok:true,scope,status:'completed' as const,...operationFlags,checkpointPreserved:true,databaseReadOnly:false,commitAcknowledged:true,pendingCheckpointSha256:pending.sha256,receiptSha256,result:scope==='prepare'?{prepared:true,before:pending.record.before,after:pending.record.after}:{applied:true,planSha256:(result as PrivateMigrationRestoreResult).plan.planSha256,restoredTables:(result as PrivateMigrationRestoreResult).restoredTables}};
    },async value=>{
      if(scope==='prepare'&&(value as {prepared?:boolean})?.prepared){const prepared=value as {planSha256:string;before:ProductionInventory;after:ProductionInventory};pending=await persistProductionPending(lease,{kind:'prepare',approvedPlanSha256:prepared.planSha256,before:prepared.before.stamp,after:prepared.after.stamp});}
      if(scope==='apply'&&(value as PrivateMigrationRestoreResult)?.applied){const applied=value as PrivateMigrationRestoreResult;check(applied.restoredDataSha256&&HASH.test(applied.restoredDataSha256),'production_operation_failed');pending=await persistProductionPending(lease,{kind:'apply',approvedPlanSha256:String(f.approvedRestorePlanSha256),before:stampFromFacts(f),after:{...stampFromFacts(f),dataSha256:applied.restoredDataSha256,protectedPublicSha256:applied.protectedPublicSha256}});}
    });
  }catch(error){
    // The durable lease is never automatically cleared, including when failure occurs
    // before a complete pending record. A missing checkpoint requires explicit review;
    // it cannot be interpreted as permission to repeat the operation.
    const failureCode=error instanceof ProductionReleaseError||error instanceof ProductionReleaseStateError||error instanceof ProductionReleaseTargetError||error instanceof ProductionInventoryError||error instanceof PrivateMigrationRestoreError?error.code:'production_operation_failed';
    return {ok:false,scope,status:pending||commitAcknowledged?'unconfirmed' as const:scope==='read-only-plan'||scope==='reconcile'?'read-only-failed' as const:'failed-before-commit' as const,...operationFlags,commitAcknowledged,checkpointPreserved:!!pending||!!reconciliation,pendingCheckpointSha256:pending?.sha256||null,reconcileRequired:!!pending||!!reconciliation,leaseRetained:true,databaseReadOnly:scope==='read-only-plan'||scope==='reconcile',manualReviewRequired:!pending&&scope!=='reconcile',phase,failureCode};
  }
}
