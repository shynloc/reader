import {createDecipheriv,createHash} from 'node:crypto';
import {inspectKnownWorkbenchCatalog,SourceSnapshotError,type KnownWorkbenchCatalog,type SourceSnapshotColumn,type SourceSnapshotQuery,type SourceSnapshotDatabase,type SourceSnapshotTable,type SourceSnapshotTableReceipt} from './source-snapshot';
import {getVerifiedPrivateMigrationPacket,privateMigrationPacketAcceptsMaster,type PrivateMigrationPacketData,type PrivateMigrationPacketTable,type VerifiedPrivateMigrationPacket} from './private-migration-packet';
import {planPrivateReaderMigration,CANONICAL_READER_SOURCE,readerContextFingerprint,READER_TOPIC_FIELDS,READER_DIGEST_FIELDS,READER_ITEM_FIELDS,type MigrationReaderContext,type MigrationReaderMap,type ReaderMigrationPlan,type ReaderResolution,type TrustedReaderBaseline} from './private-migration-reader';
import {getPrivateReleaseCorePermit,privateReleaseFingerprint,type PrivateReleaseCorePermit} from './private-release-authority';
import {getProductionReleaseCorePermit,isProductionReleaseCorePermit,type ProductionReleaseCorePermit} from './private-release-production-target';
import {getProductionMediaCorePermit,isProductionMediaCorePermit,type ProductionMediaCorePermit} from './production-media-target';
import {projectReaderTopicTransition,type TopicTransition} from './production-topic-projection';
import {applyProjectedTopicRowsInTransaction} from './production-topic-execution';
import {preparePrivateReleaseSchema} from './private-release-schema';

/** FK order is fixed in trusted code. No identifiers, types or DDL from an archive execute. */
export const PRIVATE_MIGRATION_TABLES=['wb_users','wb_sessions','wb_agents','wb_records','wb_article_ingest_keys','wb_record_versions','wb_record_secrets','wb_idempotency','wb_audit','wb_execution_policy','wb_execution_usage','wb_execution_notifications','wb_publication_draft_state'] as const;
const PUBLIC_TABLES=['topics','digests','digest_items','generation_runs','page_views','page_dwells'] as const;
const READER_TABLES=['wb_reader_item_map','wb_reader_sync_state','wb_reader_sync_queue'] as const;
const ALL_TABLES=[...PUBLIC_TABLES,...PRIVATE_MIGRATION_TABLES,...READER_TABLES];
const CASTS={text:'pg_catalog.text',int4:'pg_catalog.int4',int8:'pg_catalog.int8',bool:'pg_catalog.bool',jsonb:'pg_catalog.jsonb',date:'pg_catalog.date',timestamptz:'pg_catalog.timestamptz',float4:'pg_catalog.float4'} as const;
type Code='invalid_options'|'packet_not_verified'|'source_identity_invalid'|'master_key_invalid'|'target_schema_unavailable'|'target_not_empty'|'reader_plan_blocked'|'topic_change_not_implemented'|'plan_review_required'|'fixture_guard_refused'|'target_changed'|'restored_hash_mismatch'|'cancelled'|'database_failed';
const CODES=new Set<Code>(['invalid_options','packet_not_verified','source_identity_invalid','master_key_invalid','target_schema_unavailable','target_not_empty','reader_plan_blocked','topic_change_not_implemented','plan_review_required','fixture_guard_refused','target_changed','restored_hash_mismatch','cancelled','database_failed']);
export class PrivateMigrationRestoreError extends Error {constructor(readonly code:Code){super('Private migration restore did not complete ('+code+').');this.name='PrivateMigrationRestoreError';}toJSON(){return {code:this.code};}}
function fail(code:Code):never{throw new PrivateMigrationRestoreError(code);}
function check(value:unknown,code:Code):asserts value {if(!value)fail(code);}
const sha=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const quote=(value:string)=>'"'+value.replaceAll('"','""')+'"';
const relation=(value:string)=>'"public".'+quote(value);
type InventoryTable={schema:SourceSnapshotTable;rows:(string|null)[][];receipt:SourceSnapshotTableReceipt};
type Inventory=Map<string,InventoryTable>;
export type PrivateMigrationFixtureProof={databaseName:string;nonce:string};
export type PrivateMigrationRestoreOptions={
  packet:VerifiedPrivateMigrationPacket;target:SourceSnapshotDatabase;applicationMasterKey:string;
  identityPolicy:'preserve';sessionPolicy:'preserve'|'drop-development';executionPolicy:'isolated-rehearsal';
  reader:{baseline:TrustedReaderBaseline;resolutions?:Readonly<Record<string,ReaderResolution>>};
  mode?:'plan'|'fixture-only';expectedPlanSha256?:string;fixture?:PrivateMigrationFixtureProof;signal?:AbortSignal;
};
export type PrivateMigrationRestorePlan={
  format:'reader-private-restore-plan/1';planSha256:string;canApply:boolean;blockingCodes:('reader_plan_blocked'|'topic_change_not_implemented')[];
  packetId:string;packetPlaintextSha256:string;targetSchemaSha256:string;targetDataSha256:string;protectedPublicSha256:string;
  reader:ReaderMigrationPlan;topicTransition?:TopicTransition;identityPolicy:'preserve';sessionPolicy:'preserve'|'drop-development';executionPolicy:'isolated-rehearsal';
  privateTables:{name:string;sourceRows:number;sourceSha256:string;expectedTargetRows:number;preservation:'verbatim'|'drop-development-sessions'}[];
  absentSourceTables:string[];sourcePublicTables:'archive-only-do-not-merge';media:'verified-not-restored';predictedRestoredDataSha256?:string;
  transformations:{readerMapping:'planned-local-coordinate-only-original-private-json-unchanged';readerState:'reset-not-started-revision1-bootstrap0-false-no-lease';readerQueue:'target-digests-version1-processed0-cursor0';readerTimestamps:'target-transaction-time'|'approved-fixed-time';readerFixedAt?:string;sessionsDropped:number};
};
export type PrivateMigrationRestoreResult={
  mode:'plan'|'fixture-only';applied:boolean;releaseReady:false;mediaCoverage:'verified-not-restored';plan:PrivateMigrationRestorePlan;
  transaction:{isolation:'serializable'|'repeatable-read';readOnly:boolean;catalog:'known-app-catalog-after-table-locks'|'known-app-catalog-read-only-snapshot'};
  restoredTables?:{name:string;rowCount:number;sourceSha256:string;targetSha256:string;preservation:'verbatim'|'drop-development-sessions'}[];
  protectedPublicSha256:string;readerMapsRebuilt?:number;readerQueueRebuilt?:number;
  workerStartup:'forbidden-until-separate-release';
  restoredDataSha256?:string;
};
/** Explicit offline-clone identity. The database comment is created only on a
 * new target, and the still-live source freeze backend is independently checked
 * both before and during the target transaction. A different database on the
 * same PostgreSQL cluster is deliberately not sufficient. */
export type OfflineCloneIdentity={sourceSystemIdentifier:string;targetSystemIdentifier:string;targetDatabaseOid:string;targetDatabaseName:string;targetNonce:string;sourceFreezeBackendPid:number};
type OfflineCloneAuthority={mode:'read-only'|'apply';guard:(tx:SourceSnapshotQuery)=>Promise<void>;offline:{identity:OfflineCloneIdentity;resolutions:Readonly<Record<string,ReaderResolution>>}};
function offlineIdentityValid(value:OfflineCloneIdentity){
 return !!value&&/^[1-9][0-9]{0,19}$/.test(value.sourceSystemIdentifier)&&/^[1-9][0-9]{0,19}$/.test(value.targetSystemIdentifier)&&value.sourceSystemIdentifier!==value.targetSystemIdentifier&&/^[1-9][0-9]{0,10}$/.test(value.targetDatabaseOid)&&/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,62}$/.test(value.targetDatabaseName)&&/^[a-f0-9]{64}$/.test(value.targetNonce)&&Number.isSafeInteger(value.sourceFreezeBackendPid)&&value.sourceFreezeBackendPid>1;
}
async function checkOfflineSourceFreeze(tx:SourceSnapshotQuery,identity:OfflineCloneIdentity){
  const [actual]=(await tx.query("SELECT system_identifier::text AS system_id FROM pg_control_system()")).rows;
  const [locks]=(await tx.query("SELECT count(DISTINCT c.relname)::text AS locked FROM pg_locks l JOIN pg_class c ON c.oid=l.relation JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_stat_activity a ON a.pid=l.pid WHERE l.pid=$1 AND l.granted AND l.mode='ShareLock' AND n.nspname='public' AND c.relname=ANY($2::text[]) AND a.datname=current_database()",[identity.sourceFreezeBackendPid,PUBLIC_TABLES])).rows;
  check(actual?.system_id===identity.sourceSystemIdentifier&&locks?.locked===String(PUBLIC_TABLES.length),'fixture_guard_refused');
}
async function requireOfflineSourceFreeze(source:SourceSnapshotDatabase,identity:OfflineCloneIdentity){
 await source.transaction(async tx=>{await tx.query('SET TRANSACTION READ ONLY');await checkOfflineSourceFreeze(tx,identity);});
}
/** Verify the clone really contains the current locked Reader snapshot. The
 * source column projection permits the fixed schema preparation to add known
 * app columns without changing the original Reader values. */
async function requireOfflinePublicSnapshot(source:SourceSnapshotDatabase,targetTx:SourceSnapshotQuery,identity:OfflineCloneIdentity){
 await source.transaction(async original=>{
  await original.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');await original.query("SET LOCAL TIME ZONE 'UTC'");await original.query("SET LOCAL DateStyle='ISO,YMD'");await original.query('SET LOCAL extra_float_digits=3');await checkOfflineSourceFreeze(original,identity);
  await targetTx.query("SET LOCAL TIME ZONE 'UTC'");await targetTx.query("SET LOCAL DateStyle='ISO,YMD'");await targetTx.query('SET LOCAL extra_float_digits=3');
  const columnsSql="SELECT a.attname AS name,format_type(a.atttypid,a.atttypmod) AS type FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=$1 AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum";
  for(const name of PUBLIC_TABLES){
   const sourceColumns=(await original.query(columnsSql,[name])).rows,targetColumns=(await targetTx.query(columnsSql,[name])).rows;
   check(sourceColumns.length>0&&sourceColumns.length<=128&&sourceColumns.every(column=>typeof column.name==='string'&&/^[a-z_][a-z0-9_]*$/.test(column.name)&&typeof column.type==='string'&&targetColumns.some(other=>other.name===column.name&&other.type===column.type)),'target_changed');
   const projection=sourceColumns.map((column,index)=>quote(column.name as string)+'::text AS '+quote('c'+index)).join(',');
   const digests=[createHash('sha256'),createHash('sha256')];let count=0;
   for(let offset=0;;offset+=256){
    const sql='SELECT '+projection+' FROM '+relation(name)+' ORDER BY id LIMIT $1 OFFSET $2';
    const pages=[(await original.query(sql,[256,offset])).rows,(await targetTx.query(sql,[256,offset])).rows];
    check(pages[0].length===pages[1].length&&pages[0].length<=256,'target_changed');
    for(let side=0;side<2;side++)for(const row of pages[side]){const values=sourceColumns.map((_,index)=>row['c'+index]);check(values.every(value=>value===null||typeof value==='string'),'target_changed');digests[side].update(JSON.stringify(values)+'\n');}
    count+=pages[0].length;check(count<=1_000_000,'target_changed');if(pages[0].length<256)break;
   }
   check(digests[0].digest('hex')===digests[1].digest('hex'),'target_changed');
  }
  for(const name of ['topics_id_seq','digests_id_seq','digest_items_id_seq','generation_runs_id_seq','page_views_id_seq','page_dwells_id_seq']){
   const sql='SELECT last_value::text AS last_value,is_called FROM '+relation(name),left=(await original.query(sql)).rows,right=(await targetTx.query(sql)).rows;
   check(left.length===1&&right.length===1&&left[0].last_value===right[0].last_value&&left[0].is_called===right[0].is_called,'target_changed');
  }
  await checkOfflineSourceFreeze(original,identity);
 });
}
async function requireOfflineClone(tx:SourceSnapshotQuery,identity:OfflineCloneIdentity){
 const [actual]=(await tx.query("SELECT current_database() AS name,(SELECT oid::text FROM pg_database WHERE datname=current_database()) AS oid,(SELECT shobj_description(oid,'pg_database') FROM pg_database WHERE datname=current_database()) AS marker,(SELECT system_identifier::text FROM pg_control_system()) AS system_id,(SELECT count(*)::text FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND backend_type='client backend') AS other_clients")).rows;
 check(actual?.name===identity.targetDatabaseName&&actual.oid===identity.targetDatabaseOid&&actual.system_id===identity.targetSystemIdentifier&&actual.marker==='reader-offline-clone:'+identity.targetNonce&&actual.other_clients==='0','fixture_guard_refused');
}
/** Mark only an initially Reader-only clone, never the original cluster. */
export async function markOfflineClone(source:SourceSnapshotDatabase,target:SourceSnapshotDatabase,identity:OfflineCloneIdentity):Promise<void>{
 check(offlineIdentityValid(identity)&&source!==target,'invalid_options');await requireOfflineSourceFreeze(source,identity);
 await target.transaction(async tx=>{
  const [actual]=(await tx.query("SELECT current_database() AS name,(SELECT oid::text FROM pg_database WHERE datname=current_database()) AS oid,(SELECT shobj_description(oid,'pg_database') FROM pg_database WHERE datname=current_database()) AS marker,(SELECT system_identifier::text FROM pg_control_system()) AS system_id,(SELECT count(*)::text FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND backend_type='client backend') AS other_clients,(SELECT count(*)::text FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p') AND c.relname LIKE 'wb\\_%' ESCAPE '\\') AS workbench_tables")).rows;
  check(actual?.name===identity.targetDatabaseName&&actual.oid===identity.targetDatabaseOid&&actual.system_id===identity.targetSystemIdentifier&&actual.marker===null&&actual.other_clients==='0'&&actual.workbench_tables==='0','fixture_guard_refused');
  await requireOfflinePublicSnapshot(source,tx,identity);
  await tx.query('COMMENT ON DATABASE '+quote(identity.targetDatabaseName)+" IS 'reader-offline-clone:"+identity.targetNonce+"'");
  await requireOfflineSourceFreeze(source,identity);await requireOfflineClone(tx,identity);
 });
}
/** Fixed application DDL only; this runs exclusively on the marked clone. */
export async function prepareOfflineClone(source:SourceSnapshotDatabase,target:SourceSnapshotDatabase,identity:OfflineCloneIdentity):Promise<void>{
 check(offlineIdentityValid(identity)&&source!==target,'invalid_options');await requireOfflineSourceFreeze(source,identity);
 await target.transaction(async tx=>{await requireOfflineClone(tx,identity);await requireOfflinePublicSnapshot(source,tx,identity);await preparePrivateReleaseSchema(tx);await requireOfflinePublicSnapshot(source,tx,identity);await requireOfflineClone(tx,identity);});
}
/** Automatically retain a target topic creation timestamp only when every
 * other topic field agrees; all other differences remain explicit blockers. */
export function offlineCreatedAtResolutions(plan:PrivateMigrationRestorePlan):Record<string,ReaderResolution>{
 const blocked=plan.reader.issues.filter(issue=>issue.status==='blocked'),out:Record<string,ReaderResolution>={};
 for(const issue of blocked){
  if(issue.code!=='topic_base_field_unknown'||issue.subject.type!=='topic'||issue.subject.field!=='created_at'||issue.allowedResolutions.length!==1||issue.allowedResolutions[0]!=='keep-target')return {};
  const slug=issue.subject.slug,topic=plan.reader.topics.find(item=>item.slug===slug);
  if(!topic||!topic.sourceId||!topic.targetId||topic.fields.some(field=>field.field!=='created_at'&&JSON.stringify(field.source)!==JSON.stringify(field.target)))return {};
  out[issue.id]={kind:'keep-target',reason:'Existing online topic creation time retained; other topic fields agree.'};
 }
 return out;
}
function rowObject(table:{columns:readonly SourceSnapshotColumn[]},row:readonly (string|null)[]){return Object.fromEntries(table.columns.map((column,index)=>[column.name,row[index]]));}
function sourceTable(data:PrivateMigrationPacketData,name:string){return data.tables.find(table=>table.name===name);}
function contextFrom(tables:readonly {name:string;columns:readonly SourceSnapshotColumn[];rows:readonly (readonly (string|null)[])[]}[]):MigrationReaderContext {
  const rows=(name:string)=>{const table=tables.find(table=>table.name===name);check(table,'target_schema_unavailable');return table.rows.map(row=>rowObject(table,row));};
  const fields=(row:Record<string,string|null>,names:readonly string[])=>Object.fromEntries(names.map(name=>[name,row[name]]));
  return {topics:rows('topics').map(row=>({id:row.id!,slug:row.slug!,fields:fields(row,READER_TOPIC_FIELDS)})),digests:rows('digests').map(row=>({id:row.id!,topic_id:row.topic_id!,digest_date:row.digest_date!,fields:fields(row,READER_DIGEST_FIELDS)})),items:rows('digest_items').map(row=>({id:row.id!,digest_id:row.digest_id!,fields:fields(row,READER_ITEM_FIELDS)}))};
}
/** A small typed Reader projection only. It never parses or changes private data/history JSON. */
export function privateMigrationReaderSource(packet:VerifiedPrivateMigrationPacket){
  let data:PrivateMigrationPacketData;try{data=getVerifiedPrivateMigrationPacket(packet);}catch{fail('packet_not_verified');}
  const mapTable=sourceTable(data,'wb_reader_item_map'),records=sourceTable(data,'wb_records')!;
  const maps:MigrationReaderMap[]=(mapTable?.rows||[]).map(row=>{const map=rowObject(mapTable!,row);return {source_id:map.source_id!,legacy_item_id:map.legacy_item_id!,article_id:map.article_id!,local_item_id:map.local_item_id,topic_slug:map.topic_slug!,digest_date:map.digest_date!};});
  const idIndex=records.columns.findIndex(column=>column.name==='id'),kindIndex=records.columns.findIndex(column=>column.name==='kind');
  return {...contextFrom(data.tables),maps,articleIds:records.rows.filter(row=>row[kindIndex]==='articles').map(row=>row[idIndex]!)};
}
function validateApplicationKey(data:PrivateMigrationPacketData,master:string){
  check(typeof master==='string'&&master.length>=32&&master.length<=30000,'master_key_invalid');
  const key=createHash('sha256').update(master).digest(),table=sourceTable(data,'wb_record_secrets');
  try{for(const row of table?.rows||[]){const encrypted=row[table!.columns.findIndex(column=>column.name==='encrypted')];check(typeof encrypted==='string','master_key_invalid');
    const parts=encrypted.split('.');check(parts.length===4&&parts[0]==='v1','master_key_invalid');
    const decode=(value:string,size?:number)=>{check(/^[-_A-Za-z0-9]*$/.test(value),'master_key_invalid');const bytes=Buffer.from(value,'base64url');check(bytes.toString('base64url')===value&&(!size||bytes.length===size),'master_key_invalid');return bytes;};
    const decipher=createDecipheriv('aes-256-gcm',key,decode(parts[1],12));decipher.setAuthTag(decode(parts[2],16));
    const clear=Buffer.concat([decipher.update(decode(parts[3])),decipher.final()]);try{const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(clear));check(value&&typeof value==='object'&&!Array.isArray(value)&&Object.values(value).every(value=>typeof value==='string'),'master_key_invalid');}finally{clear.fill(0);}
  }}catch{fail('master_key_invalid');}finally{key.fill(0);}
}
function tableOrder(catalog:KnownWorkbenchCatalog,name:string){const table=catalog.tables.find(table=>table.name===name);check(table,'target_schema_unavailable');return table;}
async function inventory(tx:SourceSnapshotQuery,catalog:KnownWorkbenchCatalog,signal?:AbortSignal):Promise<Inventory>{
  const result:Inventory=new Map();let bytes=0,totalRows=0;
  for(const table of catalog.tables){check(ALL_TABLES.includes(table.name as typeof ALL_TABLES[number]),'target_schema_unavailable');const rows:(string|null)[][]=[],digest=createHash('sha256');
    const projection=table.columns.map((column,index)=>quote(column.name)+'::text AS '+quote('c'+index)).join(','),order=table.primaryKey.map(name=>quote(name)+(table.columns.find(column=>column.name===name)?.type==='text'?' COLLATE "C"':'')).join(',');
    for(let offset=0;;offset+=128){if(signal?.aborted)fail('cancelled');const page=(await tx.query('SELECT '+projection+' FROM '+relation(table.name)+' ORDER BY '+order+' LIMIT $1 OFFSET $2',[128,offset])).rows;check(page.length<=128,'database_failed');
      for(const value of page){const row=table.columns.map((_,index)=>value['c'+index]);check(row.every(value=>value===null||typeof value==='string'),'database_failed');const encoded=JSON.stringify(row)+'\n';bytes+=Buffer.byteLength(encoded);check(bytes<=128*1024*1024&&++totalRows<=1_000_000,'target_schema_unavailable');digest.update(encoded);rows.push(row as (string|null)[]);}
      if(page.length<128)break;
    }
    result.set(table.name,{schema:table,rows,receipt:{name:table.name,rowCount:rows.length,dataSha256:digest.digest('hex'),columnSha256:table.columnSha256}});
  }return result;
}
const publicHash=(values:Inventory,catalog:KnownWorkbenchCatalog)=>sha({tables:PUBLIC_TABLES.map(name=>values.get(name)!.receipt),sequences:catalog.sequences});
const dataHash=(values:Inventory)=>sha([...values.values()].map(value=>value.receipt));
async function targetCatalog(tx:SourceSnapshotQuery,signal?:AbortSignal){try{return await inspectKnownWorkbenchCatalog(tx,{signal});}catch(error){if(error instanceof SourceSnapshotError){if(error.code==='aborted')fail('cancelled');if(['unsupported_schema','schema_mismatch'].includes(error.code))fail('target_schema_unavailable');}fail('database_failed');}}
function expectedHash(table:SourceSnapshotTable,rows:readonly (readonly (string|null)[])[]){
  const sorted=[...rows].sort((left,right)=>{for(const key of table.primaryKey){const index=table.columns.findIndex(column=>column.name===key),column=table.columns[index],a=left[index]!,b=right[index]!;const compared=column.type==='text'?Buffer.compare(Buffer.from(a),Buffer.from(b)):BigInt(a)<BigInt(b)?-1:BigInt(a)>BigInt(b)?1:0;if(compared)return compared;}return 0;});
  const hash=createHash('sha256');for(const row of sorted)hash.update(JSON.stringify(row)+'\n');return hash.digest('hex');
}
async function checkFixture(tx:SourceSnapshotQuery,proof:PrivateMigrationFixtureProof|undefined){
  check(proof&&/^reader_private_migration_fixture_[a-f0-9]{16,40}$/.test(proof.databaseName)&&/^[a-f0-9]{64}$/.test(proof.nonce),'fixture_guard_refused');
  const [actual]=(await tx.query("SELECT current_database() AS database_name,host(inet_server_addr()) AS address,current_setting('server_version_num') AS version,(SELECT shobj_description(oid,'pg_database') FROM pg_database WHERE datname=current_database()) AS marker")).rows;
  check(actual&&actual.database_name===proof.databaseName&&['127.0.0.1','::1'].includes(String(actual.address))&&typeof actual.version==='string'&&/^16\d{4}$/.test(actual.version)&&actual.marker==='reader-private-migration-fixture:'+proof.nonce,'fixture_guard_refused');
}
async function insert(tx:SourceSnapshotQuery,table:SourceSnapshotTable,rows:readonly (readonly (string|null)[])[],signal?:AbortSignal){
  check(PRIVATE_MIGRATION_TABLES.includes(table.name as typeof PRIVATE_MIGRATION_TABLES[number])||READER_TABLES.includes(table.name as typeof READER_TABLES[number]),'target_schema_unavailable');
  const columns=table.columns.map(column=>quote(column.name)).join(','),casts=table.columns.map((column,index)=>{check(Object.hasOwn(CASTS,column.type),'target_schema_unavailable');return '$'+(index+1)+'::'+CASTS[column.type];}).join(',');
  for(const row of rows){if(signal?.aborted)fail('cancelled');check(row.length===table.columns.length,'target_schema_unavailable');await tx.query('INSERT INTO '+relation(table.name)+' ('+columns+') VALUES ('+casts+')',[...row]);}
}

/** Default plan only; execution is deliberately limited to marked, new loopback PG16 fixtures.
 * The caller supplies an existing connection capability, never an environment URL/path.
 * Original media are verified by packet preflight but are not materialised in this batch. */
export async function restorePrivateMigration(options:PrivateMigrationRestoreOptions):Promise<PrivateMigrationRestoreResult>{
  return restorePrivateMigrationCore(options);
}
/** Not a general database writer: both the source and exact target references must be registered capabilities. */
export async function restorePrivateMigrationReleaseCore(options:PrivateMigrationRestoreOptions,permit:PrivateReleaseCorePermit|ProductionReleaseCorePermit|ProductionMediaCorePermit):Promise<PrivateMigrationRestoreResult>{
  const authority=isProductionMediaCorePermit(permit)?getProductionMediaCorePermit(permit,options):isProductionReleaseCorePermit(permit)?getProductionReleaseCorePermit(permit,options):getPrivateReleaseCorePermit(permit,options);check((authority.mode==='apply')===(options.mode==='fixture-only'),'invalid_options');return restorePrivateMigrationCore(options,authority);
}
/** Restores only to a marked, isolated clone while the original Reader holds
 * its source freeze. It never starts a web server or publishes staged media. */
export async function restorePrivateMigrationOfflineClone(options:PrivateMigrationRestoreOptions,source:SourceSnapshotDatabase,identity:OfflineCloneIdentity,resolutions:Readonly<Record<string,ReaderResolution>>={}):Promise<PrivateMigrationRestoreResult>{
 check(offlineIdentityValid(identity)&&source&&source!==options.target&&typeof source.transaction==='function'&&(!options.mode||options.mode==='plan'||options.mode==='fixture-only'),'invalid_options');
 await requireOfflineSourceFreeze(source,identity);
 const authority:OfflineCloneAuthority={mode:options.mode==='fixture-only'?'apply':'read-only',offline:{identity,resolutions},guard:async tx=>{await requireOfflineClone(tx,identity);await requireOfflinePublicSnapshot(source,tx,identity);}};
 return restorePrivateMigrationCore(options,authority);
}
async function restorePrivateMigrationCore(options:PrivateMigrationRestoreOptions,release?:ReturnType<typeof getPrivateReleaseCorePermit>|ReturnType<typeof getProductionMediaCorePermit>|OfflineCloneAuthority):Promise<PrivateMigrationRestoreResult>{
  try{
    check(options&&options.target&&typeof options.target.transaction==='function'&&options.identityPolicy==='preserve'&&['preserve','drop-development'].includes(options.sessionPolicy)&&options.executionPolicy==='isolated-rehearsal'&&(!options.mode||['plan','fixture-only'].includes(options.mode))&&options.reader&&options.reader.baseline,'invalid_options');
    if(options.signal?.aborted)fail('cancelled');let packet:PrivateMigrationPacketData;try{packet=getVerifiedPrivateMigrationPacket(options.packet);}catch{fail('packet_not_verified');}
    check(privateMigrationPacketAcceptsMaster(options.packet,options.applicationMasterKey),'master_key_invalid');validateApplicationKey(packet,options.applicationMasterKey);
    const users=sourceTable(packet,'wb_users')!;check(users.rows.length===1&&rowObject(users,users.rows[0]).id===packet.context.ownerId,'source_identity_invalid');
    const sourceReader=privateMigrationReaderSource(options.packet),mode=options.mode||'plan';
    // This independent preflight checks existence only. Its snapshot is never used for apply.
    await options.target.transaction(async tx=>{await tx.query('SET TRANSACTION READ ONLY');const known=await targetCatalog(tx,options.signal);check(/^16\d{4}$/.test(known.serverVersion)&&ALL_TABLES.every(name=>known.tables.some(table=>table.name===name)),'target_schema_unavailable');});
    return await options.target.transaction(async tx=>{
      const readOnly=release?.mode==='read-only';await tx.query(readOnly?'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY':'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE READ WRITE');await tx.query("SET LOCAL TIME ZONE 'UTC'");await tx.query("SET LOCAL DateStyle='ISO,YMD'");await tx.query('SET LOCAL extra_float_digits=3');await tx.query("SET LOCAL search_path='pg_catalog','public'");await tx.query("SET LOCAL lock_timeout='5000ms'");await tx.query("SET LOCAL statement_timeout='30000ms'");
      // PG16 requires LOCK before the first SELECT/DML in SERIALIZABLE: otherwise a
      // previously established MVCC snapshot could hide edits committed while waiting.
      if(!readOnly)try{await tx.query('LOCK TABLE '+ALL_TABLES.map(relation).join(',')+' IN ACCESS EXCLUSIVE MODE');}catch{fail('target_schema_unavailable');}
      if(release)await release.guard(tx);else if(mode==='fixture-only')await checkFixture(tx,options.fixture);
      const catalog=await targetCatalog(tx,options.signal);check(/^16\d{4}$/.test(catalog.serverVersion)&&ALL_TABLES.every(name=>catalog.tables.some(table=>table.name===name)),'target_schema_unavailable');
      const [isolation]=(await tx.query("SELECT current_setting('transaction_isolation') AS isolation,current_setting('transaction_read_only') AS read_only")).rows;check(isolation?.isolation===(readOnly?'repeatable read':'serializable')&&isolation.read_only===(readOnly?'on':'off'),'database_failed');
      const initial=await inventory(tx,catalog,options.signal);check([...PRIVATE_MIGRATION_TABLES,...READER_TABLES].every(name=>initial.get(name)!.rows.length===0),'target_not_empty');
      const offline=release&&'offline' in release?release.offline:undefined;
      const emptyContext:MigrationReaderContext={topics:[],digests:[],items:[]};
      const baseline:TrustedReaderBaseline=offline?{verification:{verified:true,sourceId:CANONICAL_READER_SOURCE,sha256:readerContextFingerprint(emptyContext),mode:'unknown',sourceFingerprint:packet.database.dataSha256,stableTargetFingerprint:sha({systemIdentifier:offline.identity.targetSystemIdentifier,databaseOid:offline.identity.targetDatabaseOid,nonce:offline.identity.targetNonce}),targetDataSha256:dataHash(initial),resolutions:offline.resolutions},context:emptyContext}:options.reader.baseline;
      let reader:ReaderMigrationPlan;try{reader=planPrivateReaderMigration({source:sourceReader,target:contextFrom([...initial].map(([name,value])=>({name,columns:value.schema.columns,rows:value.rows}))),baseline,...(offline?{resolutions:offline.resolutions}:options.reader.resolutions?{resolutions:options.reader.resolutions}:{})});}catch{fail('reader_plan_blocked');}
      const blockingCodes:PrivateMigrationRestorePlan['blockingCodes']=[];if(!reader.canApply)blockingCodes.push('reader_plan_blocked');
      if(reader.topics.some(topic=>topic.needsAllocation||topic.action!=='retain-target'))blockingCodes.push('topic_change_not_implemented');
      // Projection is review evidence only; the old execution barrier remains in place
      // until signed public/sequence pending and recovery are wired end to end.
      let topicTransition:TopicTransition|undefined,topicProjectedRows:(string|null)[][]|undefined;
      if(reader.canApply&&blockingCodes.includes('topic_change_not_implemented')){try{const projected=await projectReaderTopicTransition({tx,reader,table:tableOrder(catalog,'topics'),rows:initial.get('topics')!.rows,publicReceipts:PUBLIC_TABLES.map(name=>initial.get(name)!.receipt),sequences:catalog.sequences});if(projected.transition.beforePublicSha256===publicHash(initial,catalog)){topicTransition=projected.transition;topicProjectedRows=projected.rows;}}catch{/* Keep the existing explicit execution blocker. */}}
      const privateTables=PRIVATE_MIGRATION_TABLES.filter(name=>sourceTable(packet,name)).map(name=>{const source=sourceTable(packet,name)!,target=tableOrder(catalog,name);check(JSON.stringify(source.columns.map(column=>[column.name,column.type,column.nullable]))===JSON.stringify(target.columns.map(column=>[column.name,column.type,column.nullable])),'target_schema_unavailable');return {name,sourceRows:source.rows.length,sourceSha256:source.receipt.dataSha256,expectedTargetRows:name==='wb_sessions'&&options.sessionPolicy==='drop-development'?0:source.rows.length,preservation:name==='wb_sessions'&&options.sessionPolicy==='drop-development'?'drop-development-sessions' as const:'verbatim' as const};});
      // Only v3 binds a fixed migration timestamp. The projection is computed from
      // already-read source/target rows; it performs no writes and is a proposed
      // digest, not evidence that a future commit occurred.
      const fixedTime=release&&'migrationTimestamp' in release?release.migrationTimestamp:undefined;let predictedRestoredDataSha256:string|undefined;
      if(fixedTime&&reader.canApply&&(!blockingCodes.includes('topic_change_not_implemented')||topicProjectedRows)){
        const [clock]=(await tx.query('SELECT $1::timestamptz::text AS timestamp',[fixedTime])).rows;check(typeof clock?.timestamp==='string','database_failed');const projected=new Map(initial);
        const replace=(name:string,rows:readonly (readonly (string|null)[])[])=>{const schema=tableOrder(catalog,name),previous=projected.get(name);check(previous,'target_schema_unavailable');projected.set(name,{schema,rows:rows.map(row=>[...row]),receipt:{name,rowCount:rows.length,dataSha256:expectedHash(schema,rows),columnSha256:schema.columnSha256}});};
        if(topicProjectedRows)replace('topics',topicProjectedRows);
        for(const name of PRIVATE_MIGRATION_TABLES){const source=sourceTable(packet,name);if(source&&!(name==='wb_sessions'&&options.sessionPolicy==='drop-development'))replace(name,source.rows);}
        const sourceMaps=sourceTable(packet,'wb_reader_item_map'),maps:(string|null)[][]=[];for(const mapping of reader.mappings){check(sourceMaps,'reader_plan_blocked');const old=sourceMaps.rows.find(row=>{const value=rowObject(sourceMaps,row);return value.source_id===mapping.sourceId&&value.legacy_item_id===mapping.legacyItemId;});check(old,'reader_plan_blocked');const value=rowObject(sourceMaps,old);value.local_item_id=mapping.targetLocalItemId;maps.push(tableOrder(catalog,'wb_reader_item_map').columns.map(column=>value[column.name]));}replace('wb_reader_item_map',maps);
        const state:Record<string,string|null>={id:'1',status:'not_started',revision:'1',bootstrap_cursor:'0',bootstrap_complete:'false',lease_token:null,lease_until:null,last_attempt_at:null,last_success_at:null,next_run_at:null,failure_streak:'0',last_error_code:'',last_counts:'{}'};const stateSchema=tableOrder(catalog,'wb_reader_sync_state');replace('wb_reader_sync_state',[stateSchema.columns.map(column=>state[column.name])]);
        const queueSchema=tableOrder(catalog,'wb_reader_sync_queue'),queueRows=reader.syncRebuild.queue.map(queue=>{const row:Record<string,string>={...queue,updated_at:clock.timestamp as string};return queueSchema.columns.map(column=>row[column.name]);});replace('wb_reader_sync_queue',queueRows);predictedRestoredDataSha256=dataHash(projected);
      }
      const protectedPublicSha256=publicHash(initial,catalog),withoutHash:Omit<PrivateMigrationRestorePlan,'planSha256'>={format:'reader-private-restore-plan/1',canApply:blockingCodes.length===0,blockingCodes,packetId:options.packet.id,packetPlaintextSha256:packet.archive.plaintextSha256,targetSchemaSha256:catalog.schemaSha256,targetDataSha256:dataHash(initial),protectedPublicSha256,reader,...(topicTransition?{topicTransition}:{}),identityPolicy:options.identityPolicy,sessionPolicy:options.sessionPolicy,executionPolicy:options.executionPolicy,privateTables,absentSourceTables:PRIVATE_MIGRATION_TABLES.filter(name=>!sourceTable(packet,name)),sourcePublicTables:'archive-only-do-not-merge',media:'verified-not-restored',...(predictedRestoredDataSha256?{predictedRestoredDataSha256}:{}),transformations:{readerMapping:'planned-local-coordinate-only-original-private-json-unchanged',readerState:'reset-not-started-revision1-bootstrap0-false-no-lease',readerQueue:'target-digests-version1-processed0-cursor0',readerTimestamps:release&&'migrationTimestamp' in release?'approved-fixed-time':'target-transaction-time',...(release&&'migrationTimestamp' in release?{readerFixedAt:release.migrationTimestamp}:{}),sessionsDropped:options.sessionPolicy==='drop-development'?(sourceTable(packet,'wb_sessions')?.rows.length||0):0}};
      const plan:PrivateMigrationRestorePlan={...withoutHash,planSha256:sha(withoutHash)},base:PrivateMigrationRestoreResult={mode,applied:false,releaseReady:false,mediaCoverage:'verified-not-restored',plan,transaction:{isolation:readOnly?'repeatable-read':'serializable',readOnly,catalog:readOnly?'known-app-catalog-read-only-snapshot':'known-app-catalog-after-table-locks'},protectedPublicSha256,workerStartup:'forbidden-until-separate-release'};
      if(mode==='plan')return base;
      if(!reader.canApply)fail('reader_plan_blocked');
      const topicExecution=release&&'topicExecution' in release?release.topicExecution:undefined;
      if(blockingCodes.includes('topic_change_not_implemented')){
        // Only an internally held production target can supply this context;
        // ordinary and fixture callers keep the original refusal.
        check(topicExecution&&topicTransition&&blockingCodes.length===1&&topicExecution.plan.planSha256===plan.planSha256&&topicExecution.plan.topicTransition&&privateReleaseFingerprint(topicExecution.plan.topicTransition)===privateReleaseFingerprint(topicTransition)&&typeof plan.predictedRestoredDataSha256==='string','topic_change_not_implemented');
      }else check(!topicExecution,'invalid_options');
      check(options.expectedPlanSha256===plan.planSha256,'plan_review_required');
      if(topicExecution){check(topicTransition,'topic_change_not_implemented');await applyProjectedTopicRowsInTransaction({tx,table:tableOrder(catalog,'topics'),transition:topicTransition,expectedTransitionSha256:privateReleaseFingerprint(topicTransition),guard:topicExecution.guard,signal:options.signal});}
      for(const name of PRIVATE_MIGRATION_TABLES){const source=sourceTable(packet,name);if(!source||name==='wb_sessions'&&options.sessionPolicy==='drop-development')continue;await insert(tx,tableOrder(catalog,name),source.rows,options.signal);}
      const mapTable=sourceTable(packet,'wb_reader_item_map');const rebuiltMaps:(string|null)[][]=[];
      for(const mapping of reader.mappings){const old=mapTable!.rows.find(row=>{const value=rowObject(mapTable!,row);return value.source_id===mapping.sourceId&&value.legacy_item_id===mapping.legacyItemId;});check(old,'reader_plan_blocked');const value=rowObject(mapTable!,old);value.local_item_id=mapping.targetLocalItemId;rebuiltMaps.push(tableOrder(catalog,'wb_reader_item_map').columns.map(column=>value[column.name]));}
      await insert(tx,tableOrder(catalog,'wb_reader_item_map'),rebuiltMaps,options.signal);
      const [clock]=(await tx.query(fixedTime?'SELECT $1::timestamptz::text AS timestamp':'SELECT transaction_timestamp()::text AS timestamp',fixedTime?[fixedTime]:undefined)).rows;check(typeof clock?.timestamp==='string','database_failed');
      const state:Record<string,string|null>={id:'1',status:'not_started',revision:'1',bootstrap_cursor:'0',bootstrap_complete:'false',lease_token:null,lease_until:null,last_attempt_at:null,last_success_at:null,next_run_at:null,failure_streak:'0',last_error_code:'',last_counts:'{}'};
      const stateSchema=tableOrder(catalog,'wb_reader_sync_state'),stateRows=[stateSchema.columns.map(column=>state[column.name])];await insert(tx,stateSchema,stateRows,options.signal);
      const queueSchema=tableOrder(catalog,'wb_reader_sync_queue'),queueRows=reader.syncRebuild.queue.map(queue=>{const row:Record<string,string>={...queue,updated_at:clock.timestamp as string};return queueSchema.columns.map(column=>row[column.name]);});await insert(tx,queueSchema,queueRows,options.signal);
      const afterCatalog=await targetCatalog(tx,options.signal);check(catalog.schemaSha256===afterCatalog.schemaSha256,'target_changed');const restored=await inventory(tx,afterCatalog,options.signal);
      if(topicExecution){check(topicTransition,'target_changed');const sequence=afterCatalog.sequences.find(item=>item.name==='topics_id_seq');check(sha({tables:PUBLIC_TABLES.map(name=>restored.get(name)!.receipt)})===topicTransition.afterPublicRowsSha256&&sha({sequences:afterCatalog.sequences.filter(item=>item.name!=='topics_id_seq')})===topicTransition.otherSequencesSha256&&sequence?.lastValue===topicTransition.sequenceBefore.lastValue&&sequence.isCalled===topicTransition.sequenceBefore.isCalled&&dataHash(restored)===plan.predictedRestoredDataSha256,'target_changed');await topicExecution.guard();}
      else check(publicHash(restored,afterCatalog)===protectedPublicSha256,'target_changed');
      const restoredTables=privateTables.map(table=>{const receipt=restored.get(table.name)!.receipt;check(receipt.rowCount===table.expectedTargetRows&&(table.preservation==='drop-development-sessions'||receipt.dataSha256===table.sourceSha256),'restored_hash_mismatch');return {name:table.name,rowCount:receipt.rowCount,sourceSha256:table.sourceSha256,targetSha256:receipt.dataSha256,preservation:table.preservation};});
      for(const [name,rows]of [['wb_reader_item_map',rebuiltMaps],['wb_reader_sync_state',stateRows],['wb_reader_sync_queue',queueRows]] as const)check(restored.get(name)!.rows.length===rows.length&&restored.get(name)!.receipt.dataSha256===expectedHash(tableOrder(catalog,name),rows),'restored_hash_mismatch');
      if(offline&&release)await release.guard(tx);
      if(options.signal?.aborted)fail('cancelled');return {...base,applied:true,restoredTables,readerMapsRebuilt:rebuiltMaps.length,readerQueueRebuilt:reader.syncRebuild.queue.length,...(release?{restoredDataSha256:dataHash(restored)}:{})};
    });
  }catch(error){throw error instanceof PrivateMigrationRestoreError&&CODES.has(error.code)?new PrivateMigrationRestoreError(error.code):new PrivateMigrationRestoreError('database_failed');}
}

/** Read-only reconciliation after an ambiguous COMMIT. Never retries or deletes target rows. */
export async function inspectPrivateMigrationReleaseTarget(options:PrivateMigrationRestoreOptions,permit:PrivateReleaseCorePermit|ProductionReleaseCorePermit){
  const authority=isProductionReleaseCorePermit(permit)?getProductionReleaseCorePermit(permit,options):getPrivateReleaseCorePermit(permit,options);check(authority.mode==='read-only','invalid_options');
  return options.target.transaction(async tx=>{await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');await tx.query("SET LOCAL TIME ZONE 'UTC'");await tx.query("SET LOCAL DateStyle='ISO,YMD'");await tx.query('SET LOCAL extra_float_digits=3');await authority.guard(tx);const catalog=await targetCatalog(tx,options.signal),values=await inventory(tx,catalog,options.signal);return {dataSha256:dataHash(values),protectedPublicSha256:publicHash(values,catalog),targetSchemaSha256:catalog.schemaSha256};});
}
