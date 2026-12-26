import {createHash,createHmac,randomBytes,timingSafeEqual,type Hash} from 'node:crypto';
import {verifySourceSnapshotArchive,SourceSnapshotArchiveError,type SourceSnapshotArchiveSummary} from './source-snapshot-archive';
import type {SourceSnapshotCell,SourceSnapshotColumn,SourceSnapshotFrame,SourceSnapshotManifest,SourceSnapshotSequence,SourceSnapshotTableReceipt} from './source-snapshot';
import type {SourceSnapshotMediaFile,SourceSnapshotMediaFileStart,SourceSnapshotMediaManifest} from './source-snapshot-media';
import {claimPrivateMigrationMediaStage,beginPrivateMigrationMediaFile,writePrivateMigrationMediaChunk,finishPrivateMigrationMediaFile,authenticatePrivateMigrationMediaStage,disposePrivateMigrationMediaStage,type PrivateMigrationMediaStage,type AuthenticatedPrivateMigrationMedia} from './private-migration-media-stage';

export type PrivateMigrationSourceSchema=Extract<SourceSnapshotFrame,{type:'database-schema'}>;
export type PrivateMigrationCaptureContext={type:'capture-context';format:'reader-private-source-artifact/1';id:string;ownerId:string;namespace:string;mode:'rehearsal';cutoverFrozen:false};
export type PrivateMigrationPacketTable={name:string;columns:readonly SourceSnapshotColumn[];rows:readonly (readonly SourceSnapshotCell[])[];receipt:SourceSnapshotTableReceipt};
export type PrivateMigrationPacketData={context:PrivateMigrationCaptureContext;schema:PrivateMigrationSourceSchema;tables:readonly PrivateMigrationPacketTable[];database:SourceSnapshotManifest;media:{summary:Omit<SourceSnapshotMediaManifest,'files'>;files:readonly SourceSnapshotMediaFile[]};archive:SourceSnapshotArchiveSummary};
export type VerifiedPrivateMigrationPacket={format:'reader-verified-private-packet/1';id:string;tableCount:number;rowCount:number;databaseSha256:string;schemaSha256:string;plaintextSha256:string;mediaFiles:number;mediaBytes:number;mediaCoverage:'verified-not-restored'};
export type PrivateMigrationPacketLimits={plaintextBytes:number;frames:number;frameBytes:number;rows:number;rowsPerTable:number;cellBytes:number;mediaBytes:number;mediaFileBytes:number;mediaFiles:number};
export type PrivateMigrationPacketOptions={source:AsyncIterable<Uint8Array>;masterKey:string;trustedSourceSchemas:readonly PrivateMigrationSourceSchema[];limits?:Partial<PrivateMigrationPacketLimits>;signal?:AbortSignal;mediaStage?:PrivateMigrationMediaStage};
type Code='invalid_options'|'invalid_packet'|'schema_mismatch'|'integrity_failed'|'limit_exceeded'|'cancelled'|'not_verified';
export class PrivateMigrationPacketError extends Error {constructor(readonly code:Code){super('Private migration packet verification failed ('+code+').');this.name='PrivateMigrationPacketError';}toJSON(){return {code:this.code};}}
const fail=(code:Code):never=>{throw new PrivateMigrationPacketError(code);};
function check(value:unknown,code:Code='invalid_packet'):asserts value {if(!value)fail(code);}
const SHA=/^[a-f0-9]{64}$/,UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/,KEY=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(?:png|jpg|webp|gif)$/;
const registry=new WeakMap<object,PrivateMigrationPacketData>();
const mediaStages=new WeakMap<object,AuthenticatedPrivateMigrationMedia>();
/** Media capability exists only when private staging was explicitly requested and the complete packet authenticated. */
export function getAuthenticatedPacketMedia(packet:VerifiedPrivateMigrationPacket):AuthenticatedPrivateMigrationMedia|undefined {if(!packet||!registry.has(packet))fail('not_verified');return mediaStages.get(packet);}
const keyBindings=new WeakMap<object,{nonce:Buffer;verifier:Buffer}>();
function masterVerifier(master:string,nonce:Uint8Array){
  const key=createHash('sha256').update(master).digest();
  try{return createHmac('sha256',key).update('reader-workbench:private-migration-master-binding:v1\0').update(nonce).digest();}finally{key.fill(0);}
}
const DEFAULTS:PrivateMigrationPacketLimits={plaintextBytes:128*1024*1024,frames:2_000_000,frameBytes:4*1024*1024,rows:1_000_000,rowsPerTable:500_000,cellBytes:2*1024*1024,mediaBytes:512*1024*1024,mediaFileBytes:10*1024*1024,mediaFiles:100_000};
const CAPS:PrivateMigrationPacketLimits={...DEFAULTS,plaintextBytes:512*1024*1024,rows:2_000_000,rowsPerTable:1_000_000,mediaFileBytes:512*1024*1024};
const PROFILES:Record<string,string>={
  topics:'id:int4 name:text slug:text description:text query_hints:text enabled:bool sort_order:int4 created_at:timestamptz deleted_at:timestamptz collection_interval_days:int4',
  digests:'id:int4 topic_id:int4 digest_date:date headline:text overview:text status:text generated_at:timestamptz meta:jsonb notified_at:timestamptz',
  digest_items:'id:int4 digest_id:int4 kind:text item_group:text title:text summary:text why_matters:text source_url:text author:text published_at:timestamptz engagement:jsonb score:float4 original_excerpt:text sort_order:int4',
  generation_runs:'id:int4 status:text started_at:timestamptz finished_at:timestamptz digest_date:date message:text stats:jsonb',
  page_views:'id:int8 session_id:text path:text referrer:text referrer_host:text utm_source:text utm_medium:text utm_campaign:text user_agent:text ip_hash:text created_at:timestamptz',
  page_dwells:'id:int8 session_id:text path:text duration_ms:int4 created_at:timestamptz',
  wb_users:'id:text owner_slot:int4 email:text name:text password_hash:text created_at:timestamptz',
  wb_sessions:'token_hash:text user_id:text expires_at:timestamptz created_at:timestamptz',
  wb_agents:'id:text name:text token_hash:text scopes:jsonb revoked_at:timestamptz last_used_at:timestamptz created_at:timestamptz',
  wb_records:'id:text kind:text data:jsonb revision:int4 created_at:timestamptz updated_at:timestamptz deleted_at:timestamptz',
  wb_article_ingest_keys:'key:text kind:text article_id:text url:text source_id:text details:jsonb created_at:timestamptz',
  wb_record_versions:'record_id:text revision:int4 data:jsonb actor_id:text created_at:timestamptz',
  wb_record_secrets:'record_id:text encrypted:text names:jsonb updated_at:timestamptz',
  wb_idempotency:'actor_id:text operation:text key:text fingerprint:text result:jsonb created_at:timestamptz',
  wb_audit:'id:text actor_id:text actor_type:text actor_name:text action:text resource_kind:text resource_id:text details:jsonb created_at:timestamptz',
  wb_execution_policy:'id:int4 data:jsonb revision:int4 updated_at:timestamptz',
  wb_execution_usage:'id:text token_hash:text actor_id:text actor_name:text task:text resource_id:text status:text reserved_tokens:int8 actual_tokens:int8 input_tokens:int8 output_tokens:int8 usage_status:text day_key:date month_key:date created_at:timestamptz finished_at:timestamptz error_code:text message:text overrun:bool policy_revision:int4 finish_fingerprint:text',
  wb_execution_notifications:'id:text fingerprint:text task:text resource_id:text error_code:text status:text first_occurred_at:timestamptz last_occurred_at:timestamptz failure_count:int4 episode:int4 recovered_at:timestamptz read_at:timestamptz notified_at:timestamptz message:text',
  wb_reader_item_map:'source_id:text legacy_item_id:text article_id:text local_item_id:int4 topic_slug:text digest_date:date created_at:timestamptz',
  wb_reader_sync_state:'id:int4 status:text revision:int4 bootstrap_cursor:int4 bootstrap_complete:bool lease_token:text lease_until:timestamptz last_attempt_at:timestamptz last_success_at:timestamptz next_run_at:timestamptz failure_streak:int4 last_error_code:text last_counts:jsonb',
  wb_reader_sync_queue:'digest_id:int4 version:int8 processed_version:int8 item_cursor:int4 updated_at:timestamptz',
  wb_publication_draft_state:'native_key:text head_task_id:text operation_task_id:text operation_action:text public_task_id:text revision:int4 updated_at:timestamptz',
};
const OPTIONAL=Object.keys(PROFILES).slice(15),SEQUENCES=['digest_items_id_seq','digests_id_seq','generation_runs_id_seq','page_dwells_id_seq','page_views_id_seq','topics_id_seq'];
function object(value:unknown):asserts value is Record<string,unknown>{check(value&&typeof value==='object'&&!Array.isArray(value));check(Object.getPrototypeOf(value)===Object.prototype||Object.getPrototypeOf(value)===null);const descriptors=Object.getOwnPropertyDescriptors(value);check(Reflect.ownKeys(descriptors).every(key=>typeof key==='string'&&descriptors[key].enumerable&&Object.hasOwn(descriptors[key],'value')));}
function keys(value:unknown,expected:readonly string[]):asserts value is Record<string,unknown>{object(value);const actual=Reflect.ownKeys(value);check(actual.length===expected.length&&actual.every(key=>typeof key==='string'&&expected.includes(key)));}
const integer=(value:unknown,max=Number.MAX_SAFE_INTEGER):value is number=>Number.isSafeInteger(value)&&Number(value)>=0&&Number(value)<=max;
const text=(value:unknown,max=2*1024*1024):value is string=>typeof value==='string'&&Buffer.byteLength(value)<=max;
const signed=(value:unknown):value is string=>typeof value==='string'&&/^(?:0|-?[1-9]\d{0,18})$/.test(value)&&BigInt(value)>=-9223372036854775808n&&BigInt(value)<=9223372036854775807n;
const sha=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function canonical(value:unknown):string {if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical((value as Record<string,unknown>)[key])).join(',')+'}';const encoded=JSON.stringify(value);check(encoded!==undefined);return encoded;}
const equal=(a:unknown,b:unknown)=>canonical(a)===canonical(b);
function deepFreeze<T>(value:T):T {if(value&&typeof value==='object'){Object.freeze(value);for(const child of Object.values(value))deepFreeze(child);}return value;}
function structure(schema:PrivateMigrationSourceSchema){return {tables:schema.tables,sequences:schema.sequences.map(({lastValue,isCalled,...definition})=>definition),schemaObjects:schema.schemaObjects,optionalTablesAbsent:schema.optionalTablesAbsent};}
function schemaShape(value:unknown):asserts value is PrivateMigrationSourceSchema {
  keys(value,['type','format','snapshotId','startedAt','serverVersion','schemaSha256','tables','sequences','schemaObjects','optionalTablesAbsent']);
  check(value.type==='database-schema'&&value.format==='reader-source-snapshot/1'&&typeof value.snapshotId==='string'&&UUID.test(value.snapshotId)&&text(value.startedAt,100)&&typeof value.serverVersion==='string'&&/^(?:16|18)\d{4}$/.test(value.serverVersion)&&typeof value.schemaSha256==='string'&&SHA.test(value.schemaSha256),'schema_mismatch');
  check(Array.isArray(value.tables)&&value.tables.length>=15&&value.tables.length<=22&&Array.isArray(value.sequences)&&value.sequences.length===6&&Array.isArray(value.schemaObjects)&&value.schemaObjects.length<=1000&&Array.isArray(value.optionalTablesAbsent),'schema_mismatch');
  const seen=new Set<string>();for(const table of value.tables){keys(table,['name','columns','primaryKey','columnSha256']);check(typeof table.name==='string'&&Object.hasOwn(PROFILES,table.name)&&!seen.has(table.name)&&Array.isArray(table.columns)&&Array.isArray(table.primaryKey)&&table.primaryKey.length>0&&table.primaryKey.every(key=>typeof key==='string'),'schema_mismatch');seen.add(table.name);const expected=PROFILES[table.name].split(' ');check(table.columns.length===expected.length,'schema_mismatch');
    table.columns.forEach((column:unknown,index:number)=>{keys(column,['name','type','nullable','ordinal','defaultSha256','collation']);const [name,type]=expected[index].split(':');check(column.name===name&&column.type===type&&typeof column.nullable==='boolean'&&integer(column.ordinal,10000)&&column.ordinal>0&&(column.defaultSha256===null||typeof column.defaultSha256==='string'&&SHA.test(column.defaultSha256))&&(column.collation===null||column.collation==='pg_catalog.default'),'schema_mismatch');});
    const columns=table.columns as SourceSnapshotColumn[];check(new Set(columns.map(column=>column.ordinal)).size===columns.length&&table.primaryKey.every(key=>columns.some(column=>column.name===key&&!column.nullable))&&table.columnSha256===sha(columns),'schema_mismatch');
  }
  check(Object.keys(PROFILES).slice(0,15).every(name=>seen.has(name))&&equal(value.optionalTablesAbsent,OPTIONAL.filter(name=>!seen.has(name))),'schema_mismatch');
  for(const [index,sequence]of value.sequences.entries()){keys(sequence,['name','start','increment','min','max','cache','cycle','lastValue','isCalled']);check(sequence.name===SEQUENCES[index]&&['start','increment','min','max','cache','lastValue'].every(key=>signed(sequence[key]))&&typeof sequence.cycle==='boolean'&&typeof sequence.isCalled==='boolean','schema_mismatch');check(BigInt(sequence.lastValue as string)>=BigInt(sequence.min as string)&&BigInt(sequence.lastValue as string)<=BigInt(sequence.max as string),'schema_mismatch');}
  const objects=new Set<string>();for(const entry of value.schemaObjects){keys(entry,['kind','table','name','definition','properties']);object(entry.properties);const key=entry.kind+':'+entry.table+':'+entry.name;check(typeof entry.kind==='string'&&['constraint','index','trigger','function'].includes(entry.kind)&&typeof entry.table==='string'&&(!entry.table||seen.has(entry.table))&&text(entry.name,300)&&text(entry.definition,100000)&&!objects.has(key)&&Object.values(entry.properties).every(value=>typeof value==='string'||typeof value==='boolean'),'schema_mismatch');objects.add(key);}
  check(value.schemaSha256===sha(structure(value as PrivateMigrationSourceSchema)),'schema_mismatch');
}
function limitsFor(value:Partial<PrivateMigrationPacketLimits>|undefined){if(value!==undefined){object(value);check(Object.keys(value).every(key=>Object.hasOwn(DEFAULTS,key)),'invalid_options');}const result={...DEFAULTS,...value};for(const key of Object.keys(result) as (keyof PrivateMigrationPacketLimits)[])check(integer(result[key],CAPS[key])&&result[key]>0,'invalid_options');return result;}
type StagedTable={name:string;columns:SourceSnapshotColumn[];rows:SourceSnapshotCell[][];receipt:SourceSnapshotTableReceipt};
type Asset={id:string;storageKey:string;size:number;sha256:string;archived:boolean};
function assetsFor(tables:readonly StagedTable[],maxFiles:number):Map<string,Asset[]> {
  const table=tables.find(table=>table.name==='wb_records')!;const indices=Object.fromEntries(table.columns.map((column,index)=>[column.name,index]));const result=new Map<string,Asset[]>();let references=0;
  for(const row of table.rows)if(row[indices.kind]==='assets'){
    if(++references>maxFiles)fail('limit_exceeded');let data:unknown;try{data=JSON.parse(row[indices.data]!);}catch{fail('integrity_failed');}object(data);
    const id=row[indices.id];check(typeof id==='string'&&id.startsWith('asset-')&&UUID.test(id.slice(6))&&typeof data.storageKey==='string'&&KEY.test(data.storageKey)&&integer(data.size)&&data.size>0&&typeof data.sha256==='string'&&SHA.test(data.sha256),'integrity_failed');
    const asset:Asset={id,storageKey:data.storageKey,size:data.size,sha256:data.sha256,archived:row[indices.deleted_at]!==null};const group=result.get(asset.storageKey)||[];
    check(group.every(other=>other.size===asset.size&&other.sha256===asset.sha256),'integrity_failed');group.push(asset);result.set(asset.storageKey,group);
  }return result;
}
/** Access is server-internal: rows include password hashes/ciphertext and must never enter public logs. */
export function getVerifiedPrivateMigrationPacket(packet:VerifiedPrivateMigrationPacket):PrivateMigrationPacketData {const data=packet&&typeof packet==='object'?registry.get(packet):undefined;check(data,'not_verified');return data;}

/** Internal equality proof for the original archive/application master, including packages
 * without secret rows. The nonce/verifier never appear in packet data or safe summaries. */
export function privateMigrationPacketAcceptsMaster(packet:unknown,master:unknown):boolean {
  if(!packet||typeof packet!=='object'||!registry.has(packet)||typeof master!=='string'||master.length<32||master.length>30000)return false;
  const binding=keyBindings.get(packet);if(!binding)return false;
  const actual=masterVerifier(master,binding.nonce);
  try{return timingSafeEqual(binding.verifier,actual);}finally{actual.fill(0);}
}

/** All writes from the archive codec are provisional. Only a successful final GCM tag creates a capability.
 * trustedSourceSchemas must come from independent, fresh app fixtures, never from the uploaded package.
 * Optional private staging stays provisional until the final authentication tag and manifest succeed.
 * No media is published and no production restore is enabled by this verifier. */
export async function verifyPrivateMigrationPacket(options:PrivateMigrationPacketOptions):Promise<VerifiedPrivateMigrationPacket> {
  let localError:PrivateMigrationPacketError|undefined,stageClaimed=false,stageAuthenticated=false;
  const tables:StagedTable[]=[],files:SourceSnapshotMediaFile[]=[];let context:PrivateMigrationCaptureContext|undefined,schema:PrivateMigrationSourceSchema|undefined,database:SourceSnapshotManifest|undefined,mediaSummary:Omit<SourceSnapshotMediaManifest,'files'>|undefined;
  try{
    object(options);check(Object.keys(options).every(key=>['source','masterKey','trustedSourceSchemas','limits','signal','mediaStage'].includes(key))&&options.source&&typeof options.source[Symbol.asyncIterator]==='function'&&typeof options.masterKey==='string'&&options.masterKey.length>=32&&options.masterKey.length<=30000&&Array.isArray(options.trustedSourceSchemas)&&options.trustedSourceSchemas.length>0&&options.trustedSourceSchemas.length<=32,'invalid_options');
    const limits=limitsFor(options.limits),trusted=options.trustedSourceSchemas.map(profile=>{schemaShape(profile);return structuredClone(profile);});
    if(options.mediaStage){claimPrivateMigrationMediaStage(options.mediaStage);stageClaimed=true;}
    let phase:'context'|'schema'|'tables'|'media'|'done'='context',tableIndex=0,totalRows=0,dbFrameBytes=0,tableHash=createHash('sha256'),dataHash=createHash('sha256'),primaryKeys=new Set<string>();
    let currentRows:SourceSnapshotCell[][]=[],assets:Map<string,Asset[]>|undefined,currentMedia:{start:SourceSnapshotMediaFileStart;size:number;chunks:number;hash:Hash}|undefined,totalMediaBytes=0;
    const cancel=()=>{if(options.signal?.aborted)fail('cancelled');};
    function countDbFrame(frame:Record<string,unknown>){dbFrameBytes+=Buffer.byteLength(JSON.stringify(frame))+1;if(dbFrameBytes>limits.plaintextBytes)fail('limit_exceeded');}
    async function consume(frame:Record<string,unknown>){
      cancel();check(phase!=='done','integrity_failed');
      if(phase==='context'){
        keys(frame,['type','format','id','ownerId','namespace','mode','cutoverFrozen']);check(frame.type==='capture-context'&&frame.format==='reader-private-source-artifact/1'&&typeof frame.id==='string'&&UUID.test(frame.id)&&text(frame.ownerId,128)&&!!frame.ownerId&&typeof frame.namespace==='string'&&SHA.test(frame.namespace)&&frame.mode==='rehearsal'&&frame.cutoverFrozen===false);context=frame as PrivateMigrationCaptureContext;phase='schema';return;
      }
      if(phase==='schema'){
        schemaShape(frame);check(trusted.some(profile=>profile.serverVersion===frame.serverVersion&&profile.schemaSha256===frame.schemaSha256&&equal(structure(profile),structure(frame))),'schema_mismatch');schema=frame;dataHash.update(JSON.stringify(schema.sequences)+'\n');countDbFrame(frame);phase='tables';return;
      }
      if(phase==='tables'){
        const table=schema!.tables[tableIndex];check(table);const keyIndices=table.primaryKey.map(key=>table.columns.findIndex(column=>column.name===key));
        if(frame.type==='table-rows'){
          keys(frame,['type','table','offset','cells']);check(frame.table===table.name&&frame.offset===currentRows.length&&Array.isArray(frame.cells)&&frame.cells.length>0,'integrity_failed');countDbFrame(frame);
          for(const row of frame.cells){check(Array.isArray(row)&&row.length===table.columns.length,'integrity_failed');if(currentRows.length>=limits.rowsPerTable||++totalRows>limits.rows)fail('limit_exceeded');
            for(let index=0;index<row.length;index++){const cell=row[index],column=table.columns[index];check(cell===null?column.nullable:typeof cell==='string','integrity_failed');if(typeof cell==='string'&&Buffer.byteLength(cell)>limits.cellBytes)fail('limit_exceeded');}
            const key=JSON.stringify(keyIndices.map(index=>row[index]));check(!primaryKeys.has(key),'integrity_failed');primaryKeys.add(key);tableHash.update(JSON.stringify(row)+'\n');currentRows.push(row);
          }return;
        }
        keys(frame,['type','table','rowCount','dataSha256','columnSha256']);check(frame.type==='table-end'&&frame.table===table.name&&frame.rowCount===currentRows.length&&frame.dataSha256===tableHash.digest('hex')&&frame.columnSha256===table.columnSha256,'integrity_failed');countDbFrame(frame);
        const receipt:SourceSnapshotTableReceipt={name:table.name,rowCount:currentRows.length,dataSha256:frame.dataSha256 as string,columnSha256:table.columnSha256};dataHash.update(JSON.stringify(receipt)+'\n');tables.push({name:table.name,columns:table.columns,rows:currentRows,receipt});currentRows=[];primaryKeys=new Set();tableHash=createHash('sha256');
        if(++tableIndex===schema!.tables.length){const owners=tables.find(table=>table.name==='wb_users')!;check(owners.rows.length===1&&owners.rows[0][owners.columns.findIndex(column=>column.name==='id')]===context!.ownerId,'integrity_failed');assets=assetsFor(tables,limits.mediaFiles);phase='media';}return;
      }
      if(frame.type==='media-file'){
        check(!currentMedia&&files.length<limits.mediaFiles,'limit_exceeded');keys(frame,['type','storageKey','assetIds','archivedAssetIds','association','requiresReview','size','expectedSha256']);
        check(typeof frame.storageKey==='string'&&KEY.test(frame.storageKey)&&!files.some(file=>file.storageKey===frame.storageKey)&&Array.isArray(frame.assetIds)&&Array.isArray(frame.archivedAssetIds)&&integer(frame.size),'integrity_failed');
        if(frame.size>limits.mediaFileBytes||totalMediaBytes+frame.size>limits.mediaBytes)fail('limit_exceeded');const associated=assets!.get(frame.storageKey)||[];const ids=associated.map(asset=>asset.id).sort(),archived=associated.filter(asset=>asset.archived).map(asset=>asset.id).sort();
        check((!ids.length||frame.size>0)&&equal(frame.assetIds,ids)&&equal(frame.archivedAssetIds,archived)&&frame.association===(ids.length?'referenced':'unreferenced')&&frame.requiresReview===!ids.length&&frame.expectedSha256===(associated[0]?.sha256||null)&&associated.every(asset=>asset.size===frame.size),'integrity_failed');
        currentMedia={start:{storageKey:frame.storageKey,assetIds:ids,archivedAssetIds:archived,association:frame.association as 'referenced'|'unreferenced',requiresReview:frame.requiresReview as boolean,size:frame.size,expectedSha256:frame.expectedSha256 as string|null},size:0,chunks:0,hash:createHash('sha256')};if(options.mediaStage)await beginPrivateMigrationMediaFile(options.mediaStage,currentMedia.start);return;
      }
      if(frame.type==='media-chunk'){
        keys(frame,['type','storageKey','index','base64']);check(currentMedia&&frame.storageKey===currentMedia.start.storageKey&&frame.index===currentMedia.chunks&&typeof frame.base64==='string'&&/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(frame.base64),'integrity_failed');
        const bytes=Buffer.from(frame.base64,'base64');check(bytes.length>0&&bytes.toString('base64')===frame.base64,'integrity_failed');currentMedia.size+=bytes.length;if(currentMedia.size>currentMedia.start.size)fail('integrity_failed');currentMedia.hash.update(bytes);if(options.mediaStage)await writePrivateMigrationMediaChunk(options.mediaStage,bytes);currentMedia.chunks++;return;
      }
      if(frame.type==='media-file-end'){
        keys(frame,['type','storageKey','size','sha256','chunks']);check(currentMedia&&frame.storageKey===currentMedia.start.storageKey&&frame.size===currentMedia.size&&frame.size===currentMedia.start.size&&frame.chunks===currentMedia.chunks&&frame.sha256===currentMedia.hash.digest('hex')&&(currentMedia.start.expectedSha256===null||frame.sha256===currentMedia.start.expectedSha256),'integrity_failed');
        if(options.mediaStage)await finishPrivateMigrationMediaFile(options.mediaStage,frame.sha256 as string);const {expectedSha256:_,...entry}=currentMedia.start;files.push({...entry,sha256:frame.sha256 as string,copyReceiptVerified:true});totalMediaBytes+=currentMedia.size;currentMedia=undefined;return;
      }
      keys(frame,['type','format','complete','mode','cutoverFrozen','sourceMediaInitialized','database','media']);check(frame.type==='archive-manifest'&&frame.format==='reader-private-source-artifact/1'&&frame.complete===true&&frame.mode==='rehearsal'&&frame.cutoverFrozen===false&&typeof frame.sourceMediaInitialized==='boolean'&&!currentMedia,'integrity_failed');
      const schemaObjectCounts={constraint:0,index:0,trigger:0,function:0};for(const object of schema!.schemaObjects)schemaObjectCounts[object.kind]++;
      const expectedDatabase:SourceSnapshotManifest={format:'reader-source-snapshot/1',coverage:'database',media:{status:'not_included'},snapshotId:schema!.snapshotId,startedAt:schema!.startedAt,serverVersion:schema!.serverVersion,isolation:'repeatable-read-read-only',schemaSha256:schema!.schemaSha256,schemaObjectCounts,dataSha256:dataHash.digest('hex'),tables:tables.map(table=>table.receipt),sequences:schema!.sequences,optionalTablesAbsent:schema!.optionalTablesAbsent,totalRows,frameBytes:dbFrameBytes};
      check(equal(frame.database,expectedDatabase),'integrity_failed');database=expectedDatabase;
      const found=new Set(files.map(file=>file.storageKey));check([...assets!.keys()].every(key=>found.has(key)),'integrity_failed');
      const expectedMedia:Omit<SourceSnapshotMediaManifest,'files'>={version:1,kind:'reader-workbench-source-media',complete:true,cutoverFrozen:false,consistency:'asset-snapshot-and-stable-directory-inventory',integrity:'source-and-sink-receipt',assetReferences:files.reduce((sum,file)=>sum+file.assetIds.length,0),archivedAssetReferences:files.reduce((sum,file)=>sum+file.archivedAssetIds.length,0),referencedFiles:files.filter(file=>file.association==='referenced').length,unreferencedFiles:files.filter(file=>file.association==='unreferenced').length,fileCount:files.length,totalBytes:totalMediaBytes,inventorySha256:sha(files)};
      check(equal(frame.media,expectedMedia),'integrity_failed');mediaSummary=expectedMedia;phase='done';
    }
    const archive=await verifySourceSnapshotArchive({masterKey:options.masterKey,source:options.source,limits:{plaintextBytes:limits.plaintextBytes,frames:limits.frames,frameBytes:limits.frameBytes},signal:options.signal,sink:{
      async write(frame){try{await consume(frame);}catch(error){localError=error instanceof PrivateMigrationPacketError?error:new PrivateMigrationPacketError('invalid_packet');throw localError;}},
      async complete(summary){try{cancel();check(phase==='done'&&context&&schema&&database&&mediaSummary&&context.id===summary.header.id,'integrity_failed');}catch(error){localError=error instanceof PrivateMigrationPacketError?error:new PrivateMigrationPacketError('invalid_packet');throw localError;}},
      async abort(){tables.length=0;files.length=0;currentRows=[];currentMedia=undefined;assets?.clear();},
    }});cancel();check(context&&schema&&database&&mediaSummary,'integrity_failed');
    const data:PrivateMigrationPacketData=deepFreeze({context,schema,tables,database,media:{summary:mediaSummary,files},archive});
    const packet:VerifiedPrivateMigrationPacket=Object.freeze({format:'reader-verified-private-packet/1',id:context.id,tableCount:tables.length,rowCount:database.totalRows,databaseSha256:database.dataSha256,schemaSha256:database.schemaSha256,plaintextSha256:archive.plaintextSha256,mediaFiles:files.length,mediaBytes:mediaSummary.totalBytes,mediaCoverage:'verified-not-restored'});const nonce=randomBytes(32),verifier=masterVerifier(options.masterKey,nonce);registry.set(packet,data);try{if(options.mediaStage){const media=await authenticatePrivateMigrationMediaStage(options.mediaStage,packet,context.id,archive.plaintextSha256,files);mediaStages.set(packet,media);stageAuthenticated=true;}keyBindings.set(packet,{nonce,verifier});return packet;}catch(error){registry.delete(packet);throw error;}
  }catch(error){if(stageClaimed&&!stageAuthenticated&&options.mediaStage)try{await disposePrivateMigrationMediaStage(options.mediaStage);}catch{throw new PrivateMigrationPacketError('invalid_packet');}tables.length=0;files.length=0;if(localError)throw new PrivateMigrationPacketError(localError.code);if(error instanceof PrivateMigrationPacketError)throw new PrivateMigrationPacketError(error.code);if(error instanceof SourceSnapshotArchiveError)throw new PrivateMigrationPacketError(error.code==='snapshot_archive_cancelled'?'cancelled':error.code==='snapshot_archive_limit'?'limit_exceeded':'invalid_packet');throw new PrivateMigrationPacketError('invalid_packet');}
}
