/** Server-internal target factory. No production trust authority or CLI configuration
 * is supplied here. JSON can never manufacture a source, host, store, target or permit. */
import {nativeProductionTargetRuntime,type ProductionConnection,type ProductionTargetRuntime} from './private-release-production-native';
import {types as nodeTypes} from 'node:util';
import {ProductionReleaseTargetError,type ProductionReleaseTargetErrorCode} from './private-release-production-target-error';
export {ProductionReleaseTargetError} from './private-release-production-target-error';
import {getVerifiedProductionHostBinding,type VerifiedProductionHostBinding} from './production-host-attestation';
import {getPrivateReleaseSource,privateReleaseFingerprint,type VerifiedPrivateReleaseSource} from './private-release-authority';
import {privateMigrationPacketAcceptsMaster,type VerifiedPrivateMigrationPacket} from './private-migration-packet';
import {assertProductionStoreBinding,getProductionReleaseLease,claimProductionReleaseLease,verifyProductionPreparedReceipt,readProductionPending,type VerifiedProductionStateStore,type ProductionReleaseLease,type ProductionBackendIdentity} from './private-release-production-state';
import {inspectProductionReleaseInventory,productionPreparePlanSha256,PRODUCTION_PUBLIC_TABLES} from './private-release-production-inventory';
import {preparePrivateReleaseSchema} from './private-release-schema';
import {openProductionMaintenanceGate,assertProductionMaintenanceGate,type VerifiedProductionMaintenanceGate} from './production-maintenance-gate';
import type {SourceSnapshotDatabase,SourceSnapshotQuery} from './source-snapshot';

function fail(code:ProductionReleaseTargetErrorCode):never{throw new ProductionReleaseTargetError(code);}
function check(value:unknown,code:ProductionReleaseTargetErrorCode):asserts value{if(!value)fail(code);}
const MEDIA='/app/var/media';
// Capture once at module initialization; later mutation of CommonJS exports has no effect.
const fixedNativeRuntime=nativeProductionTargetRuntime;
declare const targetBrand:unique symbol,permitBrand:unique symbol;
export type VerifiedProductionReleaseTarget={readonly format:'reader-production-release-target/2';readonly fingerprint:string;readonly [targetBrand]:true};
export type ProductionReleaseCorePermit={readonly format:'reader-production-release-core-permit/2';readonly [permitBrand]:true};
type HeldTarget={source:VerifiedPrivateReleaseSource;binding:VerifiedProductionHostBinding;store:VerifiedProductionStateStore;gate:VerifiedProductionMaintenanceGate;runtime:ProductionTargetRuntime;connection:ProductionConnection;database:SourceSnapshotDatabase;backend:ProductionBackendIdentity;activeLease?:ProductionReleaseLease;beforeCommit?:(result:unknown)=>Promise<void>;closed:boolean};
type HeldPermit={target:HeldTarget;mode:'read-only'|'apply';lease:ProductionReleaseLease};
const targets=new WeakMap<object,HeldTarget>(),permits=new WeakMap<object,HeldPermit>();
const facts=(binding:VerifiedProductionHostBinding)=>getVerifiedProductionHostBinding(binding).facts as unknown as Record<string,unknown>;
function heldTarget(target:VerifiedProductionReleaseTarget){const held=target&&targets.get(target);check(held&&!held.closed,'production_capability_required');return held;}
async function media(held:HeldTarget){const f=facts(held.binding),actual=await held.runtime.inspectMedia();check(actual.canonicalPath===MEDIA&&actual.mountPoint===MEDIA&&actual.directory&&!actual.symlink&&actual.device===f.mediaDevice&&actual.inode===f.mediaInode&&actual.uid===100&&actual.gid===101&&actual.mode===Number(f.mediaMode)&&actual.files===0&&actual.files===f.mediaFiles&&(f.format==='reader-production-host-attestation/4'?f.mediaStagePresent===false:f.mediaAssetRows===0&&f.mediaReferences===0)&&f.mediaBytes===0&&actual.filesystem!=='tmpfs'&&actual.filesystem!=='overlay'&&actual.readWrite,'production_media_not_empty');}
export async function inspectProductionBackend(tx:SourceSnapshotQuery):Promise<ProductionBackendIdentity>{const [row]=(await tx.query("SELECT pg_backend_pid()::text AS pid,(extract(epoch FROM backend_start)*1000000)::numeric(30,0)::text AS backend_start,(extract(epoch FROM pg_postmaster_start_time())*1000000)::numeric(30,0)::text AS postmaster_start FROM pg_stat_activity WHERE pid=pg_backend_pid()")).rows;check(row&&['pid','backend_start','postmaster_start'].every(key=>typeof row[key]==='string'&&/^[1-9]\d{0,18}$/.test(row[key] as string)),'production_target_changed');return {pid:String(row.pid),backendStartEpochMicros:String(row.backend_start),postmasterStartEpochMicros:String(row.postmaster_start)};}
async function guard(tx:SourceSnapshotQuery,held:HeldTarget){
  await assertProductionMaintenanceGate(held.gate,{source:held.source,binding:held.binding,store:held.store});const f=facts(held.binding);await assertProductionStoreBinding(held.store,held.binding);await media(held);
  const [row]=(await tx.query("SELECT current_database() AS name,(SELECT oid::text FROM pg_database WHERE datname=current_database()) AS oid,(pg_control_system()).system_identifier::text AS system_id,current_setting('server_version_num') AS version,current_user AS role")).rows;
  check(row?.name==='reader'&&row.oid===f.pgDatabaseOid&&row.system_id===f.pgSystemIdentifier&&row.version===f.pgServerVersion&&row.role==='reader'&&row.role===f.pgRole,'production_target_changed');
  const backend=await inspectProductionBackend(tx);check(privateReleaseFingerprint(backend)===privateReleaseFingerprint(held.backend)&&backend.postmasterStartEpochMicros===f.pgPostmasterStartEpochMicros,'production_target_changed');
  if(f.operationScope==='reconcile'){
    const [old]=(await tx.query("SELECT count(*)::text AS count FROM pg_stat_activity WHERE pid=$1::int AND (extract(epoch FROM backend_start)*1000000)::numeric(30,0)::text=$2",[f.priorBackendPid,f.priorBackendStartEpochMicros])).rows;
    check(f.priorRunnerStopped===true&&f.priorBackendAbsent===true&&f.activeReleaseTransactions===0&&(backend.postmasterStartEpochMicros!==f.priorPostmasterStartEpochMicros||old?.count==='0'),'production_target_changed');
  }
}
export async function createProductionReleaseTarget(options:{source:VerifiedPrivateReleaseSource;hostBinding:VerifiedProductionHostBinding;stateStore:VerifiedProductionStateStore;password:string}):Promise<VerifiedProductionReleaseTarget>{
  // No options, argument metadata or I/O are read until the production gate opens.
  const gate=await openProductionMaintenanceGate();
  check(arguments.length===1&&options!==null&&typeof options==='object'&&!nodeTypes.isProxy(options),'production_capability_required');
  const prototype=Object.getPrototypeOf(options),descriptors=Object.getOwnPropertyDescriptors(options),names=['source','hostBinding','stateStore','password'];
  check((prototype===Object.prototype||prototype===null)&&Reflect.ownKeys(descriptors).length===names.length&&names.every(name=>Object.hasOwn(descriptors,name)&&descriptors[name].enumerable&&Object.hasOwn(descriptors[name],'value')),'production_capability_required');
  const fixedOptions=Object.freeze(Object.fromEntries(names.map(name=>[name,descriptors[name].value]))) as typeof options;
  const runtime=fixedNativeRuntime;
  const source=getPrivateReleaseSource(fixedOptions.source),f=facts(fixedOptions.hostBinding);await assertProductionStoreBinding(fixedOptions.stateStore,fixedOptions.hostBinding);
  if(source.prepareOnly)check(f.operationScope==='prepare'||f.operationScope==='read-only-plan'&&f.planningKind==='prepare'||f.operationScope==='reconcile'&&f.checkpointKind==='prepare','production_scope_refused');
  check(Object.entries(source.review).every(([key,value])=>f[key]===value)&&f.sourceCapabilityFingerprint===fixedOptions.source.fingerprint&&f.pgHost==='postgres'&&f.pgPort===5432&&f.pgDatabase==='reader'&&f.pgRole==='reader'&&typeof fixedOptions.password==='string'&&fixedOptions.password.length>=16&&fixedOptions.password.length<=4096,'production_capability_required');
  await assertProductionMaintenanceGate(gate,{source:fixedOptions.source,binding:fixedOptions.hostBinding,store:fixedOptions.stateStore});
  let connection:ProductionConnection|undefined;
  try{connection=await runtime.connect({host:'postgres',port:5432,database:'reader',user:'reader',password:fixedOptions.password,ssl:false,options:' ',client_encoding:'UTF8',application_name:'reader-production-release-v2:'+String(f.operationId),connectionTimeoutMillis:5000,query_timeout:30000,statement_timeout:30000});const backend=await inspectProductionBackend(connection),held:HeldTarget={source:fixedOptions.source,binding:fixedOptions.hostBinding,store:fixedOptions.stateStore,gate,runtime,connection,backend,closed:false,database:null as unknown as SourceSnapshotDatabase};
    held.database={async transaction(callback){check(held.activeLease,'production_capability_required');await assertProductionMaintenanceGate(held.gate,{source:held.source,binding:held.binding,store:held.store});await connection!.query('BEGIN');try{await assertProductionMaintenanceGate(held.gate,{source:held.source,binding:held.binding,store:held.store});const result=await callback(connection!);await guard(connection!,held);await held.beforeCommit?.(result);await guard(connection!,held);await connection!.query('COMMIT');return result;}catch(error){try{await connection!.query('ROLLBACK');}catch{}throw error;}}};
    await connection.query('BEGIN READ ONLY');try{await guard(connection,held);await connection.query('COMMIT');}catch(error){try{await connection.query('ROLLBACK');}catch{}throw error;}
    const target=Object.freeze({format:'reader-production-release-target/2' as const,fingerprint:String(f.stableTargetFingerprint)}) as VerifiedProductionReleaseTarget;targets.set(target,held);return target;
  }catch(error){try{await connection?.end();}catch{}if(error instanceof ProductionReleaseTargetError)throw error;fail('production_connection_failed');}
}
export async function closeProductionReleaseTarget(target:VerifiedProductionReleaseTarget){const held=heldTarget(target);check(!held.activeLease,'production_scope_refused');held.closed=true;await held.connection.end();}
export function productionReleaseTargetContext(target:VerifiedProductionReleaseTarget){const held=heldTarget(target);facts(held.binding);return {source:held.source,binding:held.binding,store:held.store,database:held.database,backend:{...held.backend}};}
export async function assertProductionReleaseTarget(tx:SourceSnapshotQuery,target:VerifiedProductionReleaseTarget){await guard(tx,heldTarget(target));}
export async function assertProductionTargetInventory(tx:SourceSnapshotQuery,target:VerifiedProductionReleaseTarget){const held=heldTarget(target),f=facts(held.binding);await guard(tx,held);const inventory=await inspectProductionReleaseInventory(tx,f.schemaStage as 'reader6'|'workbench22');check(inventory.stamp.hashDomain===f.hashDomain&&inventory.stamp.schemaSha256===f.pgSchemaSha256&&inventory.stamp.dataSha256===f.pgDataSha256&&inventory.stamp.protectedPublicSha256===f.protectedPublicSha256,'production_target_changed');return inventory;}
export async function withProductionReleaseLease<T>(target:VerifiedProductionReleaseTarget,lease:ProductionReleaseLease,operation:()=>Promise<T>,beforeCommit?:(value:unknown)=>Promise<void>):Promise<T>{const held=heldTarget(target);check(!held.activeLease,'production_scope_refused');const r=claimProductionReleaseLease(lease,{store:held.store,binding:held.binding,source:held.source});held.activeLease=lease;try{await assertProductionMaintenanceGate(held.gate,{source:held.source,binding:held.binding,store:held.store});check(privateReleaseFingerprint(r.backend)===privateReleaseFingerprint(held.backend),'production_scope_refused');held.beforeCommit=beforeCommit;return await operation();}finally{held.activeLease=undefined;held.beforeCommit=undefined;}}
/** Probe only the reviewed isolated clone, inside one transaction that is always
 * rolled back. No caller can provide SQL, a connection, or a target. This gives
 * the owner the actual expected schema digest for a later separately signed
 * prepare operation; it never supplies a write or COMMIT capability. */
export async function probeProductionPreparedSchema(target:VerifiedProductionReleaseTarget,lease:ProductionReleaseLease){
 const held=heldTarget(target),f=facts(held.binding),r=getProductionReleaseLease(lease,{store:held.store,binding:held.binding,source:held.source});
 check(held.activeLease===lease&&r.operationScope==='read-only-plan'&&f.format==='reader-production-host-attestation/4'&&f.operationScope==='read-only-plan'&&f.planningKind==='prepare'&&f.schemaStage==='reader6'&&f.readerSourceContainerId!==f.pgContainerId&&f.readerSourceSystemIdentifier!==f.pgSystemIdentifier,'production_scope_refused');
 const tx=held.connection;let began=false;
 const setup=async()=>{await tx.query("SET LOCAL TIME ZONE 'UTC'");await tx.query("SET LOCAL DateStyle='ISO,YMD'");await tx.query('SET LOCAL extra_float_digits=3');await tx.query("SET LOCAL search_path='pg_catalog','public'");await tx.query("SET LOCAL lock_timeout='5000ms'");await tx.query("SET LOCAL statement_timeout='30000ms'");};
 const namespace=async(expected:'public'|'pg_catalog')=>{const [row]=(await tx.query("SELECT current_schema() AS creation_schema,to_json(current_schemas(true)) AS lookup_schemas,to_regprocedure('now()')::oid='pg_catalog.now()'::regprocedure::oid AS builtin_now")).rows;check(row?.creation_schema===expected&&JSON.stringify(row.lookup_schemas)===JSON.stringify(['pg_catalog','public'])&&row.builtin_now===true,'production_target_changed');};
 try{
  await guard(tx,held);await tx.query('BEGIN ISOLATION LEVEL SERIALIZABLE');began=true;await setup();
  await tx.query('LOCK TABLE '+PRODUCTION_PUBLIC_TABLES.map(name=>'public."'+name+'"').join(',')+' IN ACCESS EXCLUSIVE MODE');
  const before=await assertProductionTargetInventory(tx,target);check(before.stamp.schemaStage==='reader6','production_target_changed');
  await namespace('pg_catalog');await tx.query("SET LOCAL search_path='public'");await namespace('public');
  await preparePrivateReleaseSchema({query:async(sql,parameters)=>{await guard(tx,held);const result=await tx.query(sql,parameters);await guard(tx,held);return result;}});
  await namespace('public');await tx.query("SET LOCAL search_path='pg_catalog','public'");await namespace('pg_catalog');
  const after=await inspectProductionReleaseInventory(tx,'workbench22',before.tables);
  check(after.publicProjectionSha256===before.publicProjectionSha256&&after.sequenceStateSha256===before.sequenceStateSha256&&after.receipts.filter(item=>!PRODUCTION_PUBLIC_TABLES.includes(item.name as typeof PRODUCTION_PUBLIC_TABLES[number])).every(item=>item.rowCount===0),'production_target_changed');
  await guard(tx,held);await tx.query('ROLLBACK');began=false;
  await tx.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');began=true;await setup();
  const observed=await assertProductionTargetInventory(tx,target);check(privateReleaseFingerprint(observed.stamp)===privateReleaseFingerprint(before.stamp)&&observed.publicProjectionSha256===before.publicProjectionSha256&&observed.sequenceStateSha256===before.sequenceStateSha256,'production_target_changed');
  await guard(tx,held);await tx.query('ROLLBACK');began=false;
  return {planSha256:productionPreparePlanSha256(before,after.stamp.schemaSha256),expectedPreparedSchemaSha256:after.stamp.schemaSha256,canApply:false as const,transaction:'rolled-back' as const,persistentSchemaChanges:false as const};
 }catch(error){if(began){try{await tx.query('ROLLBACK');}catch{}}throw error;}
}
/** Mode is derived from the verified scope; the caller cannot request a stronger mode. */
export async function mintProductionReleaseCorePermit(target:VerifiedProductionReleaseTarget,lease:ProductionReleaseLease):Promise<ProductionReleaseCorePermit>{const held=heldTarget(target),f=facts(held.binding);check(held.activeLease===lease,'production_scope_refused');getProductionReleaseLease(lease,{store:held.store,binding:held.binding,source:held.source});let mode:HeldPermit['mode'];if(f.operationScope==='apply'){const prepared=await verifyProductionPreparedReceipt({store:held.store,source:held.source,receiptSha256:String(f.preparedCheckpointSha256)});check(prepared.after.schemaSha256===f.pgSchemaSha256&&prepared.after.dataSha256===f.pgDataSha256&&prepared.after.protectedPublicSha256===f.protectedPublicSha256,'production_scope_refused');mode='apply';}else{check(f.operationScope==='reconcile'||f.operationScope==='read-only-plan'&&f.planningKind==='restore','production_scope_refused');if(f.operationScope==='reconcile'){const checkpoint=await readProductionPending({store:held.store,source:held.source,operationId:String(f.checkpointOperationId)});check(checkpoint.sha256===f.checkpointSha256&&checkpoint.record.kind===f.checkpointKind,'production_scope_refused');}mode='read-only';}facts(held.binding);check(held.activeLease===lease,'production_scope_refused');const value=Object.freeze({format:'reader-production-release-core-permit/2' as const}) as ProductionReleaseCorePermit;permits.set(value,{target:held,mode,lease});return value;}
export function isProductionReleaseCorePermit(value:unknown):value is ProductionReleaseCorePermit{return !!value&&typeof value==='object'&&permits.has(value);}
export function getProductionReleaseCorePermit(value:ProductionReleaseCorePermit,options:{packet:VerifiedPrivateMigrationPacket;target:SourceSnapshotDatabase;applicationMasterKey:string}){const held=value&&permits.get(value);check(held&&held.target.activeLease===held.lease&&!held.target.closed,'production_capability_required');const source=getPrivateReleaseSource(held.target.source),f=facts(held.target.binding);check(source.packet===options.packet&&source.master===options.applicationMasterKey&&privateMigrationPacketAcceptsMaster(options.packet,options.applicationMasterKey)&&held.target.database===options.target,'production_capability_required');return {mode:held.mode,guard:async(tx:SourceSnapshotQuery)=>{await guard(tx,held.target);const inventory=await inspectProductionReleaseInventory(tx,'workbench22');check(f.schemaStage==='workbench22'&&inventory.stamp.schemaSha256===f.pgSchemaSha256&&inventory.stamp.dataSha256===f.pgDataSha256&&inventory.stamp.protectedPublicSha256===f.protectedPublicSha256,'production_target_changed');}};}
