import {createHash,randomUUID} from 'node:crypto';

/** Server-internal capability. The caller supplies its existing instance, never a path or URL. */
export interface SourceSnapshotQuery {
  query(sql:string,parameters?:unknown[]):Promise<{rows:Record<string,unknown>[]}>;
}
export interface SourceSnapshotDatabase {
  transaction<T>(callback:(transaction:SourceSnapshotQuery)=>Promise<T>):Promise<T>;
}
export type SourceSnapshotCell=string|null;
export type SourceSnapshotPrimitive='int4'|'int8'|'text'|'bool'|'jsonb'|'timestamptz'|'date'|'float4';
export type SourceSnapshotColumn={name:string;type:SourceSnapshotPrimitive;nullable:boolean;ordinal:number;defaultSha256:string|null;collation:string|null};
export type SourceSnapshotSchemaObject={kind:'constraint'|'index'|'trigger'|'function';table:string;name:string;definition:string;properties:Record<string,string|boolean>};
export type SourceSnapshotSchemaObjectCounts={constraint:number;index:number;trigger:number;function:number};
export type SourceSnapshotTable={name:string;columns:SourceSnapshotColumn[];primaryKey:string[];columnSha256:string};
export type SourceSnapshotSequence={name:string;start:string;increment:string;min:string;max:string;cache:string;cycle:boolean;lastValue:string;isCalled:boolean};
export type SourceSnapshotTableReceipt={name:string;rowCount:number;dataSha256:string;columnSha256:string};
export type SourceSnapshotManifest={
  format:'reader-source-snapshot/1';coverage:'database';media:{status:'not_included'};
  snapshotId:string;startedAt:string;serverVersion:string;isolation:'repeatable-read-read-only';
  schemaSha256:string;schemaObjectCounts:SourceSnapshotSchemaObjectCounts;dataSha256:string;tables:SourceSnapshotTableReceipt[];
  sequences:SourceSnapshotSequence[];optionalTablesAbsent:string[];totalRows:number;frameBytes:number;
};
export type SourceSnapshotFrame=
  |{type:'database-schema';format:'reader-source-snapshot/1';snapshotId:string;startedAt:string;serverVersion:string;schemaSha256:string;tables:SourceSnapshotTable[];sequences:SourceSnapshotSequence[];schemaObjects:SourceSnapshotSchemaObject[];optionalTablesAbsent:string[]}
  |{type:'table-rows';table:string;offset:number;cells:SourceSnapshotCell[][]}
  |{type:'table-end';table:string;rowCount:number;dataSha256:string;columnSha256:string};
export interface SourceSnapshotSink {
  /** Private structured frames only. The sink must honour cancellation and settle its writes. */
  write(frame:SourceSnapshotFrame,signal?:AbortSignal):Promise<void>;
  /** Atomically publish only this capture; called after the read-only transaction commits. */
  complete(manifest:SourceSnapshotManifest,signal?:AbortSignal):Promise<void>;
  /** Remove only this capture's pending output; never delete previously completed artifacts. */
  abort():Promise<void>;
}
/** maxPageBytes caps the complete UTF-8 JSON frame, including its wrapper. */
export type SourceSnapshotLimits={pageSize:number;maxRows:number;maxRowsPerTable:number;maxBytes:number;maxCellBytes:number;maxRowBytes:number;maxPageBytes:number;queryTimeoutMs:number};
/** The attachment hook accepts single statements without semicolons or transaction-control commands. */
export type SourceSnapshotOptions={database:SourceSnapshotDatabase;sink:SourceSnapshotSink;signal?:AbortSignal;limits?:Partial<SourceSnapshotLimits>;withinSnapshot?:(transaction:SourceSnapshotQuery)=>Promise<void>};
type Phase='options'|'transaction'|'catalog'|'preflight'|'rows'|'attachment'|'commit'|'complete';
type ErrorCode='invalid_options'|'aborted'|'database_failed'|'unsupported_schema'|'schema_mismatch'|'limit_exceeded'|'invalid_cell'|'row_count_changed'|'sink_failed'|'attachment_failed';
const errorCodes=new Set<string>(['invalid_options','aborted','database_failed','unsupported_schema','schema_mismatch','limit_exceeded','invalid_cell','row_count_changed','sink_failed','attachment_failed']);
const errorPhases=new Set<string>(['options','transaction','catalog','preflight','rows','attachment','commit','complete']);
export class SourceSnapshotError extends Error {
  constructor(readonly code:ErrorCode,readonly phase:Phase,readonly cleanupFailed=false){
    super('Source database snapshot did not complete ('+code+').');this.name='SourceSnapshotError';
  }
  toJSON(){return {code:this.code,phase:this.phase,cleanupFailed:this.cleanupFailed};}
}

type Profile={name:string;columns:{name:string;type:SourceSnapshotPrimitive;nullable:boolean;defaultValue?:string}[];key:string[];optional:boolean};
const table=(name:string,fields:string,key:string[],options:{nullable?:string[];defaults?:Record<string,string>;optional?:boolean}={}):Profile=>({
  name,key,optional:options.optional===true,columns:fields.split(' ').map(field=>{const [name,type]=field.split(':');return {name,type:type as SourceSnapshotPrimitive,nullable:options.nullable?.includes(name)===true,defaultValue:options.defaults?.[name]};}),
});
const profiles:Profile[]=[
  table('topics','id:int4 name:text slug:text description:text query_hints:text enabled:bool sort_order:int4 created_at:timestamptz deleted_at:timestamptz collection_interval_days:int4',['id'],{nullable:['deleted_at'],defaults:{id:'sequence:topics_id_seq',description:'text:',query_hints:'text:',enabled:'bool:true',sort_order:'integer:0',created_at:'now',collection_interval_days:'integer:1'}}),
  table('digests','id:int4 topic_id:int4 digest_date:date headline:text overview:text status:text generated_at:timestamptz meta:jsonb notified_at:timestamptz',['id'],{nullable:['notified_at'],defaults:{id:'sequence:digests_id_seq',headline:'text:',overview:'text:',status:'text:ready',generated_at:'now',meta:'jsonb:{}'}}),
  table('digest_items','id:int4 digest_id:int4 kind:text item_group:text title:text summary:text why_matters:text source_url:text author:text published_at:timestamptz engagement:jsonb score:float4 original_excerpt:text sort_order:int4',['id'],{nullable:['published_at'],defaults:{id:'sequence:digest_items_id_seq',kind:'text:other',item_group:'text:quality',summary:'text:',why_matters:'text:',source_url:'text:',author:'text:',engagement:'jsonb:{}',score:'integer:0',original_excerpt:'text:',sort_order:'integer:0'}}),
  table('generation_runs','id:int4 status:text started_at:timestamptz finished_at:timestamptz digest_date:date message:text stats:jsonb',['id'],{nullable:['finished_at','digest_date'],defaults:{id:'sequence:generation_runs_id_seq',status:'text:running',started_at:'now',message:'text:',stats:'jsonb:{}'}}),
  table('page_views','id:int8 session_id:text path:text referrer:text referrer_host:text utm_source:text utm_medium:text utm_campaign:text user_agent:text ip_hash:text created_at:timestamptz',['id'],{defaults:{id:'sequence:page_views_id_seq',session_id:'text:',path:'text:/',referrer:'text:',referrer_host:'text:',utm_source:'text:',utm_medium:'text:',utm_campaign:'text:',user_agent:'text:',ip_hash:'text:',created_at:'now'}}),
  table('page_dwells','id:int8 session_id:text path:text duration_ms:int4 created_at:timestamptz',['id'],{defaults:{id:'sequence:page_dwells_id_seq',session_id:'text:',path:'text:/',duration_ms:'integer:0',created_at:'now'}}),
  table('wb_users','id:text owner_slot:int4 email:text name:text password_hash:text created_at:timestamptz',['id'],{defaults:{owner_slot:'integer:1',created_at:'now'}}),
  table('wb_sessions','token_hash:text user_id:text expires_at:timestamptz created_at:timestamptz',['token_hash'],{defaults:{created_at:'now'}}),
  table('wb_agents','id:text name:text token_hash:text scopes:jsonb revoked_at:timestamptz last_used_at:timestamptz created_at:timestamptz',['id'],{nullable:['revoked_at','last_used_at'],defaults:{scopes:'jsonb:[]',created_at:'now'}}),
  table('wb_records','id:text kind:text data:jsonb revision:int4 created_at:timestamptz updated_at:timestamptz deleted_at:timestamptz',['id'],{nullable:['deleted_at'],defaults:{data:'jsonb:{}',revision:'integer:1',created_at:'now',updated_at:'now'}}),
  table('wb_article_ingest_keys','key:text kind:text article_id:text url:text source_id:text details:jsonb created_at:timestamptz',['key'],{nullable:['article_id'],defaults:{url:'text:',source_id:'text:',details:'jsonb:{}',created_at:'now'}}),
  table('wb_record_versions','record_id:text revision:int4 data:jsonb actor_id:text created_at:timestamptz',['record_id','revision'],{defaults:{created_at:'now'}}),
  table('wb_record_secrets','record_id:text encrypted:text names:jsonb updated_at:timestamptz',['record_id'],{defaults:{names:'jsonb:[]',updated_at:'now'}}),
  table('wb_idempotency','actor_id:text operation:text key:text fingerprint:text result:jsonb created_at:timestamptz',['actor_id','operation','key'],{defaults:{result:'jsonb:{}',created_at:'now'}}),
  table('wb_audit','id:text actor_id:text actor_type:text actor_name:text action:text resource_kind:text resource_id:text details:jsonb created_at:timestamptz',['id'],{defaults:{resource_kind:'text:',resource_id:'text:',details:'jsonb:{}',created_at:'now'}}),
  table('wb_execution_policy','id:int4 data:jsonb revision:int4 updated_at:timestamptz',['id'],{optional:true,defaults:{revision:'integer:1',updated_at:'now'}}),
  table('wb_execution_usage','id:text token_hash:text actor_id:text actor_name:text task:text resource_id:text status:text reserved_tokens:int8 actual_tokens:int8 input_tokens:int8 output_tokens:int8 usage_status:text day_key:date month_key:date created_at:timestamptz finished_at:timestamptz error_code:text message:text overrun:bool policy_revision:int4 finish_fingerprint:text',['id'],{optional:true,nullable:['actual_tokens','input_tokens','output_tokens','finished_at','finish_fingerprint'],defaults:{error_code:'text:',message:'text:',overrun:'bool:false'}}),
  table('wb_execution_notifications','id:text fingerprint:text task:text resource_id:text error_code:text status:text first_occurred_at:timestamptz last_occurred_at:timestamptz failure_count:int4 episode:int4 recovered_at:timestamptz read_at:timestamptz notified_at:timestamptz message:text',['id'],{optional:true,nullable:['recovered_at','read_at','notified_at'],defaults:{failure_count:'integer:1',episode:'integer:1'}}),
  table('wb_reader_item_map','source_id:text legacy_item_id:text article_id:text local_item_id:int4 topic_slug:text digest_date:date created_at:timestamptz',['source_id','legacy_item_id'],{optional:true,nullable:['local_item_id'],defaults:{created_at:'now'}}),
  table('wb_reader_sync_state','id:int4 status:text revision:int4 bootstrap_cursor:int4 bootstrap_complete:bool lease_token:text lease_until:timestamptz last_attempt_at:timestamptz last_success_at:timestamptz next_run_at:timestamptz failure_streak:int4 last_error_code:text last_counts:jsonb',['id'],{optional:true,nullable:['lease_token','lease_until','last_attempt_at','last_success_at','next_run_at'],defaults:{status:'text:not_started',revision:'integer:1',bootstrap_cursor:'integer:0',bootstrap_complete:'bool:false',failure_streak:'integer:0',last_error_code:'text:',last_counts:'jsonb:{}'}}),
  table('wb_reader_sync_queue','digest_id:int4 version:int8 processed_version:int8 item_cursor:int4 updated_at:timestamptz',['digest_id'],{optional:true,defaults:{version:'integer:1',processed_version:'integer:0',item_cursor:'integer:0',updated_at:'now'}}),
  table('wb_publication_draft_state','native_key:text head_task_id:text operation_task_id:text operation_action:text public_task_id:text revision:int4 updated_at:timestamptz',['native_key'],{optional:true,nullable:['operation_task_id','operation_action','public_task_id'],defaults:{revision:'integer:1',updated_at:'now'}}),
];
const sequenceNames=['topics_id_seq','digests_id_seq','digest_items_id_seq','generation_runs_id_seq','page_views_id_seq','page_dwells_id_seq'].sort();
const primitives=new Set<SourceSnapshotPrimitive>(['int4','int8','text','bool','jsonb','timestamptz','date','float4']);
const defaults:SourceSnapshotLimits={pageSize:64,maxRows:1_000_000,maxRowsPerTable:500_000,maxBytes:512*1024*1024,maxCellBytes:2*1024*1024,maxRowBytes:4*1024*1024,maxPageBytes:4*1024*1024,queryTimeoutMs:30_000};
const ceilings:SourceSnapshotLimits={pageSize:2000,maxRows:20_000_000,maxRowsPerTable:10_000_000,maxBytes:2*1024*1024*1024,maxCellBytes:16*1024*1024,maxRowBytes:32*1024*1024,maxPageBytes:64*1024*1024,queryTimeoutMs:120_000};
const fingerprint=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const identifier=(value:string)=>'"'+value.replaceAll('"','""')+'"';
const relation=(value:string)=>'"public".'+identifier(value);
function expect(condition:unknown,code:ErrorCode,phase:Phase):asserts condition{if(!condition)throw new SourceSnapshotError(code,phase);}
function defaultMatches(actual:unknown,expected:string|undefined){
  if(expected===undefined)return actual===null;
  if(typeof actual!=='string')return false;
  if(expected==='now')return actual==='now()';
  const split=expected.indexOf(':'),kind=expected.slice(0,split),value=expected.slice(split+1);
  if(kind==='text'||kind==='jsonb')return actual==="'"+value.replaceAll("'","''")+"'::"+kind;
  if(kind==='bool')return actual===value;
  if(kind==='integer')return [value,"'"+value+"'::real","'"+value+"'::bigint",'('+value+')::real'].includes(actual);
  return kind==='sequence'&&["nextval('"+value+"'::regclass)","nextval('public."+value+"'::regclass)"].includes(actual);
}
function bounded(value:unknown,maximum:number,phase:Phase){
  expect(typeof value==='string'&&/^\d{1,24}$/.test(value),'schema_mismatch',phase);
  const number=BigInt(value);expect(number<=BigInt(maximum),'limit_exceeded',phase);return Number(number);
}
function signedInteger(value:unknown){return typeof value==='string'&&/^-?\d{1,24}$/.test(value);}


// Generated from this repository's trusted DDL on fresh PG16 (160015) and PGlite (180006).
// The 99 common object definitions matched byte-for-byte; PG18's NOT NULL objects are generated below.
const trustedSchemaObjects:SourceSnapshotSchemaObject[]=[
  {"kind":"constraint","table":"digest_items","name":"digest_items_digest_id_fkey","definition":"FOREIGN KEY (digest_id) REFERENCES digests(id) ON DELETE CASCADE","properties":{"subtype":"f","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"digest_items","name":"digest_items_pkey","definition":"PRIMARY KEY (id)","properties":{"subtype":"p","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"digests","name":"digests_pkey","definition":"PRIMARY KEY (id)","properties":{"subtype":"p","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"digests","name":"digests_topic_id_digest_date_key","definition":"UNIQUE (topic_id, digest_date)","properties":{"subtype":"u","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"digests","name":"digests_topic_id_fkey","definition":"FOREIGN KEY (topic_id) REFERENCES topics(id) ON DELETE CASCADE","properties":{"subtype":"f","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"generation_runs","name":"generation_runs_pkey","definition":"PRIMARY KEY (id)","properties":{"subtype":"p","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"page_dwells","name":"page_dwells_pkey","definition":"PRIMARY KEY (id)","properties":{"subtype":"p","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"page_views","name":"page_views_pkey","definition":"PRIMARY KEY (id)","properties":{"subtype":"p","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"topics","name":"topics_collection_interval_days_check","definition":"CHECK (collection_interval_days >= 1 AND collection_interval_days <= 365)","properties":{"subtype":"c","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":false,"enforced":true}},
  {"kind":"constraint","table":"topics","name":"topics_pkey","definition":"PRIMARY KEY (id)","properties":{"subtype":"p","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"topics","name":"topics_slug_key","definition":"UNIQUE (slug)","properties":{"subtype":"u","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_agents","name":"wb_agents_pkey","definition":"PRIMARY KEY (id)","properties":{"subtype":"p","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_agents","name":"wb_agents_token_hash_key","definition":"UNIQUE (token_hash)","properties":{"subtype":"u","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_article_ingest_keys","name":"wb_article_ingest_keys_article_id_fkey","definition":"FOREIGN KEY (article_id) REFERENCES wb_records(id) ON DELETE SET NULL","properties":{"subtype":"f","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_article_ingest_keys","name":"wb_article_ingest_keys_details_check","definition":"CHECK (jsonb_typeof(details) = 'object'::text)","properties":{"subtype":"c","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":false,"enforced":true}},
  {"kind":"constraint","table":"wb_article_ingest_keys","name":"wb_article_ingest_keys_kind_check","definition":"CHECK (kind = ANY (ARRAY['identity'::text, 'origin'::text, 'observed'::text]))","properties":{"subtype":"c","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":false,"enforced":true}},
  {"kind":"constraint","table":"wb_article_ingest_keys","name":"wb_article_ingest_keys_pkey","definition":"PRIMARY KEY (key)","properties":{"subtype":"p","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_audit","name":"wb_audit_pkey","definition":"PRIMARY KEY (id)","properties":{"subtype":"p","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_execution_notifications","name":"wb_execution_notifications_fingerprint_key","definition":"UNIQUE (fingerprint)","properties":{"subtype":"u","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_execution_notifications","name":"wb_execution_notifications_pkey","definition":"PRIMARY KEY (id)","properties":{"subtype":"p","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_execution_policy","name":"wb_execution_policy_id_check","definition":"CHECK (id = 1)","properties":{"subtype":"c","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":false,"enforced":true}},
  {"kind":"constraint","table":"wb_execution_policy","name":"wb_execution_policy_pkey","definition":"PRIMARY KEY (id)","properties":{"subtype":"p","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_execution_usage","name":"wb_execution_usage_actual_tokens_check","definition":"CHECK (actual_tokens >= 0)","properties":{"subtype":"c","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":false,"enforced":true}},
  {"kind":"constraint","table":"wb_execution_usage","name":"wb_execution_usage_input_tokens_check","definition":"CHECK (input_tokens >= 0)","properties":{"subtype":"c","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":false,"enforced":true}},
  {"kind":"constraint","table":"wb_execution_usage","name":"wb_execution_usage_output_tokens_check","definition":"CHECK (output_tokens >= 0)","properties":{"subtype":"c","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":false,"enforced":true}},
  {"kind":"constraint","table":"wb_execution_usage","name":"wb_execution_usage_pkey","definition":"PRIMARY KEY (id)","properties":{"subtype":"p","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_execution_usage","name":"wb_execution_usage_reserved_tokens_check","definition":"CHECK (reserved_tokens >= 0)","properties":{"subtype":"c","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":false,"enforced":true}},
  {"kind":"constraint","table":"wb_idempotency","name":"wb_idempotency_pkey","definition":"PRIMARY KEY (actor_id, operation, key)","properties":{"subtype":"p","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_publication_draft_state","name":"wb_publication_draft_state_pkey","definition":"PRIMARY KEY (native_key)","properties":{"subtype":"p","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_reader_item_map","name":"wb_reader_item_map_local_item_id_fkey","definition":"FOREIGN KEY (local_item_id) REFERENCES digest_items(id) ON DELETE SET NULL","properties":{"subtype":"f","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_reader_item_map","name":"wb_reader_item_map_pkey","definition":"PRIMARY KEY (source_id, legacy_item_id)","properties":{"subtype":"p","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_reader_sync_queue","name":"wb_reader_sync_queue_pkey","definition":"PRIMARY KEY (digest_id)","properties":{"subtype":"p","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_reader_sync_state","name":"wb_reader_sync_state_id_check","definition":"CHECK (id = 1)","properties":{"subtype":"c","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":false,"enforced":true}},
  {"kind":"constraint","table":"wb_reader_sync_state","name":"wb_reader_sync_state_pkey","definition":"PRIMARY KEY (id)","properties":{"subtype":"p","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_record_secrets","name":"wb_record_secrets_pkey","definition":"PRIMARY KEY (record_id)","properties":{"subtype":"p","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_record_secrets","name":"wb_record_secrets_record_id_fkey","definition":"FOREIGN KEY (record_id) REFERENCES wb_records(id) ON DELETE CASCADE","properties":{"subtype":"f","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_record_versions","name":"wb_record_versions_pkey","definition":"PRIMARY KEY (record_id, revision)","properties":{"subtype":"p","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_record_versions","name":"wb_record_versions_record_id_fkey","definition":"FOREIGN KEY (record_id) REFERENCES wb_records(id) ON DELETE CASCADE","properties":{"subtype":"f","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_records","name":"wb_records_data_check","definition":"CHECK (jsonb_typeof(data) = 'object'::text)","properties":{"subtype":"c","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":false,"enforced":true}},
  {"kind":"constraint","table":"wb_records","name":"wb_records_pkey","definition":"PRIMARY KEY (id)","properties":{"subtype":"p","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_records","name":"wb_records_revision_check","definition":"CHECK (revision > 0)","properties":{"subtype":"c","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":false,"enforced":true}},
  {"kind":"constraint","table":"wb_sessions","name":"wb_sessions_pkey","definition":"PRIMARY KEY (token_hash)","properties":{"subtype":"p","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_sessions","name":"wb_sessions_user_id_fkey","definition":"FOREIGN KEY (user_id) REFERENCES wb_users(id) ON DELETE CASCADE","properties":{"subtype":"f","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_users","name":"wb_users_email_key","definition":"UNIQUE (email)","properties":{"subtype":"u","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_users","name":"wb_users_owner_slot_check","definition":"CHECK (owner_slot = 1)","properties":{"subtype":"c","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":false,"enforced":true}},
  {"kind":"constraint","table":"wb_users","name":"wb_users_owner_slot_key","definition":"UNIQUE (owner_slot)","properties":{"subtype":"u","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"constraint","table":"wb_users","name":"wb_users_pkey","definition":"PRIMARY KEY (id)","properties":{"subtype":"p","validated":true,"deferrable":false,"initially_deferred":false,"no_inherit":true,"enforced":true}},
  {"kind":"index","table":"digest_items","name":"digest_items_pkey","definition":"CREATE UNIQUE INDEX digest_items_pkey ON public.digest_items USING btree (id)","properties":{"is_unique":true,"is_primary":true,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"digest_items","name":"idx_digest_items_digest","definition":"CREATE INDEX idx_digest_items_digest ON public.digest_items USING btree (digest_id, sort_order)","properties":{"is_unique":false,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"digests","name":"digests_pkey","definition":"CREATE UNIQUE INDEX digests_pkey ON public.digests USING btree (id)","properties":{"is_unique":true,"is_primary":true,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"digests","name":"digests_topic_id_digest_date_key","definition":"CREATE UNIQUE INDEX digests_topic_id_digest_date_key ON public.digests USING btree (topic_id, digest_date)","properties":{"is_unique":true,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"digests","name":"idx_digests_date","definition":"CREATE INDEX idx_digests_date ON public.digests USING btree (digest_date DESC)","properties":{"is_unique":false,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"generation_runs","name":"generation_runs_pkey","definition":"CREATE UNIQUE INDEX generation_runs_pkey ON public.generation_runs USING btree (id)","properties":{"is_unique":true,"is_primary":true,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"generation_runs","name":"idx_generation_runs_started","definition":"CREATE INDEX idx_generation_runs_started ON public.generation_runs USING btree (started_at DESC)","properties":{"is_unique":false,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"page_dwells","name":"idx_page_dwells_created","definition":"CREATE INDEX idx_page_dwells_created ON public.page_dwells USING btree (created_at DESC)","properties":{"is_unique":false,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"page_dwells","name":"page_dwells_pkey","definition":"CREATE UNIQUE INDEX page_dwells_pkey ON public.page_dwells USING btree (id)","properties":{"is_unique":true,"is_primary":true,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"page_views","name":"idx_page_views_created","definition":"CREATE INDEX idx_page_views_created ON public.page_views USING btree (created_at DESC)","properties":{"is_unique":false,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"page_views","name":"idx_page_views_path","definition":"CREATE INDEX idx_page_views_path ON public.page_views USING btree (path, created_at DESC)","properties":{"is_unique":false,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"page_views","name":"idx_page_views_ref_host","definition":"CREATE INDEX idx_page_views_ref_host ON public.page_views USING btree (referrer_host, created_at DESC)","properties":{"is_unique":false,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"page_views","name":"page_views_pkey","definition":"CREATE UNIQUE INDEX page_views_pkey ON public.page_views USING btree (id)","properties":{"is_unique":true,"is_primary":true,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"topics","name":"idx_topics_deleted","definition":"CREATE INDEX idx_topics_deleted ON public.topics USING btree (deleted_at)","properties":{"is_unique":false,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"topics","name":"idx_topics_enabled","definition":"CREATE INDEX idx_topics_enabled ON public.topics USING btree (enabled, sort_order)","properties":{"is_unique":false,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"topics","name":"topics_pkey","definition":"CREATE UNIQUE INDEX topics_pkey ON public.topics USING btree (id)","properties":{"is_unique":true,"is_primary":true,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"topics","name":"topics_slug_key","definition":"CREATE UNIQUE INDEX topics_slug_key ON public.topics USING btree (slug)","properties":{"is_unique":true,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_agents","name":"wb_agents_pkey","definition":"CREATE UNIQUE INDEX wb_agents_pkey ON public.wb_agents USING btree (id)","properties":{"is_unique":true,"is_primary":true,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_agents","name":"wb_agents_token_hash_key","definition":"CREATE UNIQUE INDEX wb_agents_token_hash_key ON public.wb_agents USING btree (token_hash)","properties":{"is_unique":true,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_article_ingest_keys","name":"wb_article_ingest_article","definition":"CREATE INDEX wb_article_ingest_article ON public.wb_article_ingest_keys USING btree (article_id)","properties":{"is_unique":false,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_article_ingest_keys","name":"wb_article_ingest_keys_pkey","definition":"CREATE UNIQUE INDEX wb_article_ingest_keys_pkey ON public.wb_article_ingest_keys USING btree (key)","properties":{"is_unique":true,"is_primary":true,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_article_ingest_keys","name":"wb_article_ingest_source","definition":"CREATE INDEX wb_article_ingest_source ON public.wb_article_ingest_keys USING btree (source_id) WHERE (kind = 'origin'::text)","properties":{"is_unique":false,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_audit","name":"wb_audit_created","definition":"CREATE INDEX wb_audit_created ON public.wb_audit USING btree (created_at DESC)","properties":{"is_unique":false,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_audit","name":"wb_audit_pkey","definition":"CREATE UNIQUE INDEX wb_audit_pkey ON public.wb_audit USING btree (id)","properties":{"is_unique":true,"is_primary":true,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_execution_notifications","name":"wb_execution_notifications_fingerprint_key","definition":"CREATE UNIQUE INDEX wb_execution_notifications_fingerprint_key ON public.wb_execution_notifications USING btree (fingerprint)","properties":{"is_unique":true,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_execution_notifications","name":"wb_execution_notifications_pkey","definition":"CREATE UNIQUE INDEX wb_execution_notifications_pkey ON public.wb_execution_notifications USING btree (id)","properties":{"is_unique":true,"is_primary":true,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_execution_policy","name":"wb_execution_policy_pkey","definition":"CREATE UNIQUE INDEX wb_execution_policy_pkey ON public.wb_execution_policy USING btree (id)","properties":{"is_unique":true,"is_primary":true,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_execution_usage","name":"idx_wb_execution_created","definition":"CREATE INDEX idx_wb_execution_created ON public.wb_execution_usage USING btree (created_at DESC, id)","properties":{"is_unique":false,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_execution_usage","name":"idx_wb_execution_day","definition":"CREATE INDEX idx_wb_execution_day ON public.wb_execution_usage USING btree (task, day_key)","properties":{"is_unique":false,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_execution_usage","name":"idx_wb_execution_month","definition":"CREATE INDEX idx_wb_execution_month ON public.wb_execution_usage USING btree (task, month_key)","properties":{"is_unique":false,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_execution_usage","name":"wb_execution_usage_pkey","definition":"CREATE UNIQUE INDEX wb_execution_usage_pkey ON public.wb_execution_usage USING btree (id)","properties":{"is_unique":true,"is_primary":true,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_idempotency","name":"wb_idempotency_pkey","definition":"CREATE UNIQUE INDEX wb_idempotency_pkey ON public.wb_idempotency USING btree (actor_id, operation, key)","properties":{"is_unique":true,"is_primary":true,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_publication_draft_state","name":"wb_publication_draft_state_pkey","definition":"CREATE UNIQUE INDEX wb_publication_draft_state_pkey ON public.wb_publication_draft_state USING btree (native_key)","properties":{"is_unique":true,"is_primary":true,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_reader_item_map","name":"idx_wb_reader_item_article","definition":"CREATE INDEX idx_wb_reader_item_article ON public.wb_reader_item_map USING btree (article_id)","properties":{"is_unique":false,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_reader_item_map","name":"idx_wb_reader_item_local","definition":"CREATE INDEX idx_wb_reader_item_local ON public.wb_reader_item_map USING btree (source_id, local_item_id)","properties":{"is_unique":false,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_reader_item_map","name":"wb_reader_item_map_pkey","definition":"CREATE UNIQUE INDEX wb_reader_item_map_pkey ON public.wb_reader_item_map USING btree (source_id, legacy_item_id)","properties":{"is_unique":true,"is_primary":true,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_reader_sync_queue","name":"idx_wb_reader_sync_pending","definition":"CREATE INDEX idx_wb_reader_sync_pending ON public.wb_reader_sync_queue USING btree (digest_id) WHERE (version > processed_version)","properties":{"is_unique":false,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_reader_sync_queue","name":"wb_reader_sync_queue_pkey","definition":"CREATE UNIQUE INDEX wb_reader_sync_queue_pkey ON public.wb_reader_sync_queue USING btree (digest_id)","properties":{"is_unique":true,"is_primary":true,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_reader_sync_state","name":"wb_reader_sync_state_pkey","definition":"CREATE UNIQUE INDEX wb_reader_sync_state_pkey ON public.wb_reader_sync_state USING btree (id)","properties":{"is_unique":true,"is_primary":true,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_record_secrets","name":"wb_record_secrets_pkey","definition":"CREATE UNIQUE INDEX wb_record_secrets_pkey ON public.wb_record_secrets USING btree (record_id)","properties":{"is_unique":true,"is_primary":true,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_record_versions","name":"wb_record_versions_pkey","definition":"CREATE UNIQUE INDEX wb_record_versions_pkey ON public.wb_record_versions USING btree (record_id, revision)","properties":{"is_unique":true,"is_primary":true,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_records","name":"wb_records_data","definition":"CREATE INDEX wb_records_data ON public.wb_records USING gin (data)","properties":{"is_unique":false,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_records","name":"wb_records_kind_date","definition":"CREATE INDEX wb_records_kind_date ON public.wb_records USING btree (kind, updated_at DESC) WHERE (deleted_at IS NULL)","properties":{"is_unique":false,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_records","name":"wb_records_pkey","definition":"CREATE UNIQUE INDEX wb_records_pkey ON public.wb_records USING btree (id)","properties":{"is_unique":true,"is_primary":true,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_sessions","name":"wb_sessions_expiry","definition":"CREATE INDEX wb_sessions_expiry ON public.wb_sessions USING btree (expires_at)","properties":{"is_unique":false,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_sessions","name":"wb_sessions_pkey","definition":"CREATE UNIQUE INDEX wb_sessions_pkey ON public.wb_sessions USING btree (token_hash)","properties":{"is_unique":true,"is_primary":true,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_users","name":"wb_users_email_key","definition":"CREATE UNIQUE INDEX wb_users_email_key ON public.wb_users USING btree (email)","properties":{"is_unique":true,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_users","name":"wb_users_owner_slot_key","definition":"CREATE UNIQUE INDEX wb_users_owner_slot_key ON public.wb_users USING btree (owner_slot)","properties":{"is_unique":true,"is_primary":false,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"index","table":"wb_users","name":"wb_users_pkey","definition":"CREATE UNIQUE INDEX wb_users_pkey ON public.wb_users USING btree (id)","properties":{"is_unique":true,"is_primary":true,"is_valid":true,"is_ready":true,"nulls_not_distinct":false}},
  {"kind":"trigger","table":"digest_items","name":"wb_reader_item_changes","definition":"CREATE TRIGGER wb_reader_item_changes AFTER INSERT OR DELETE OR UPDATE OF digest_id, kind, item_group, title, summary, why_matters, source_url, author, published_at, engagement, score, original_excerpt, sort_order ON digest_items FOR EACH ROW EXECUTE FUNCTION wb_reader_enqueue_digest()","properties":{"enabled":"O"}},
  {"kind":"trigger","table":"digests","name":"wb_reader_digest_changes","definition":"CREATE TRIGGER wb_reader_digest_changes AFTER INSERT OR DELETE OR UPDATE OF topic_id, digest_date, status, generated_at ON digests FOR EACH ROW EXECUTE FUNCTION wb_reader_enqueue_digest()","properties":{"enabled":"O"}},
  {"kind":"function","table":"","name":"wb_reader_enqueue_digest","definition":"CREATE OR REPLACE FUNCTION public.wb_reader_enqueue_digest()\n RETURNS trigger\n LANGUAGE plpgsql\nAS $function$\n        DECLARE keys INTEGER[]; digest_key INTEGER;\n        BEGIN\n          IF TG_TABLE_NAME='digests' THEN\n            IF TG_OP='DELETE' THEN keys:=ARRAY[OLD.id]; ELSE keys:=ARRAY[NEW.id]; END IF;\n          ELSIF TG_OP='DELETE' THEN keys:=ARRAY[OLD.digest_id];\n          ELSIF TG_OP='UPDATE' AND OLD.digest_id IS DISTINCT FROM NEW.digest_id THEN keys:=ARRAY[OLD.digest_id,NEW.digest_id];\n          ELSE keys:=ARRAY[NEW.digest_id]; END IF;\n          FOREACH digest_key IN ARRAY keys LOOP\n            INSERT INTO wb_reader_sync_queue(digest_id) VALUES(digest_key)\n            ON CONFLICT(digest_id) DO UPDATE SET version=wb_reader_sync_queue.version+1,item_cursor=0,updated_at=NOW();\n          END LOOP;\n          IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;\n        END $function$\n","properties":{"arguments":"","result":"trigger","language":"plpgsql","security_definer":false,"volatility":"v","strict":false,"parallel":"u","leakproof":false}},
];
const schemaObjectQueries:Record<SourceSnapshotSchemaObject['kind'],string>={"constraint":"SELECT c.relname AS table_name,p.conname AS name,p.contype::text AS subtype,pg_get_constraintdef(p.oid,true) AS definition,p.convalidated AS validated,p.condeferrable AS deferrable,p.condeferred AS initially_deferred,p.connoinherit AS no_inherit,COALESCE((to_jsonb(p)->>'conenforced')::boolean,true) AS enforced FROM pg_constraint p JOIN pg_class c ON c.oid=p.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' ORDER BY c.relname,p.conname","index":"SELECT c.relname AS table_name,i.relname AS name,pg_get_indexdef(i.oid) AS definition,x.indisunique AS is_unique,x.indisprimary AS is_primary,x.indisvalid AS is_valid,x.indisready AS is_ready,COALESCE((to_jsonb(x)->>'indnullsnotdistinct')::boolean,false) AS nulls_not_distinct FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid JOIN pg_class c ON c.oid=x.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' ORDER BY c.relname,i.relname","trigger":"SELECT c.relname AS table_name,t.tgname AS name,pg_get_triggerdef(t.oid,true) AS definition,t.tgenabled::text AS enabled FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND NOT t.tgisinternal ORDER BY c.relname,t.tgname","function":"SELECT ''::text AS table_name,p.proname AS name,pg_get_functiondef(p.oid) AS definition,pg_get_function_identity_arguments(p.oid) AS arguments,pg_get_function_result(p.oid) AS result,l.lanname AS language,p.prosecdef AS security_definer,p.provolatile::text AS volatility,p.proisstrict AS strict,p.proparallel::text AS parallel,p.proleakproof AS leakproof FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang WHERE n.nspname='public' ORDER BY p.proname,pg_get_function_identity_arguments(p.oid)"};
const objectKey=(object:Pick<SourceSnapshotSchemaObject,'kind'|'table'|'name'>)=>object.kind+':'+object.table+':'+object.name;
const objectFingerprint=(object:SourceSnapshotSchemaObject)=>fingerprint({...object,definition:object.definition.replaceAll('\r\n','\n')});
async function captureSchemaObjects(query:(sql:string,parameters?:unknown[])=>Promise<Record<string,unknown>[]>,present:Set<string>,major:number){
  const known=trustedSchemaObjects.filter(object=>!object.table||present.has(object.table));
  if(major===18)for(const profile of profiles.filter(profile=>present.has(profile.name)))for(const column of profile.columns.filter(column=>!column.nullable))known.push({kind:'constraint',table:profile.name,name:profile.name+'_'+column.name+'_not_null',definition:'NOT NULL '+column.name,properties:{subtype:'n',validated:true,deferrable:false,initially_deferred:false,no_inherit:false,enforced:true}});
  const expected=new Map(known.map(object=>[objectKey(object),object])),actual:SourceSnapshotSchemaObject[]=[];
  for(const kind of ['constraint','index','trigger','function'] as const)for(const row of await query(schemaObjectQueries[kind])){
    const {table_name,name,definition,...properties}=row;
    expect(typeof table_name==='string'&&typeof name==='string'&&typeof definition==='string'&&Object.values(properties).every(value=>typeof value==='string'||typeof value==='boolean'),'schema_mismatch','catalog');
    const object:SourceSnapshotSchemaObject={kind,table:table_name,name,definition,properties:properties as Record<string,string|boolean>},trusted=expected.get(objectKey(object));
    expect(trusted&&objectFingerprint(object)===objectFingerprint(trusted),'unsupported_schema','catalog');actual.push(object);
  }
  const seen=new Set(actual.map(objectKey));expect(seen.size===actual.length,'schema_mismatch','catalog');
  for(const object of known)if(object.kind==='constraint'||object.kind==='index'&&object.properties.is_unique===true)expect(seen.has(objectKey(object)),'schema_mismatch','catalog');
  const routines=actual.filter(object=>object.kind==='function'||object.kind==='trigger');expect(routines.length===0||routines.length===3,'schema_mismatch','catalog');
  if(routines.length)expect(['wb_reader_item_map','wb_reader_sync_state','wb_reader_sync_queue'].every(name=>present.has(name)),'schema_mismatch','catalog');
  const types=await query("SELECT t.typname AS name,t.typtype::text AS kind,t.typcategory::text AS category,c.relname AS relation,e.typtype::text AS element_kind,ec.relname AS element_relation FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace LEFT JOIN pg_catalog.pg_class c ON c.oid=t.typrelid LEFT JOIN pg_catalog.pg_type e ON e.oid=t.typelem LEFT JOIN pg_catalog.pg_class ec ON ec.oid=e.typrelid WHERE n.nspname='public'");
  expect(types.every(row=>row.kind==='c'&&row.name===row.relation&&present.has(String(row.relation))||row.kind==='b'&&row.category==='A'&&row.element_kind==='c'&&row.name==='_'+row.element_relation&&present.has(String(row.element_relation))),'unsupported_schema','catalog');
  for(const catalog of ['pg_collation','pg_conversion','pg_operator','pg_opclass','pg_opfamily']){
    const column={pg_collation:'collnamespace',pg_conversion:'connamespace',pg_operator:'oprnamespace',pg_opclass:'opcnamespace',pg_opfamily:'opfnamespace'}[catalog]!;
    expect((await query('SELECT 1 AS unexpected FROM pg_catalog.'+catalog+' c JOIN pg_catalog.pg_namespace n ON n.oid=c.'+column+" WHERE n.nspname='public' LIMIT 1")).length===0,'unsupported_schema','catalog');
  }
  expect((await query("SELECT 1 AS unexpected FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid=p.polrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' LIMIT 1")).length===0,'unsupported_schema','catalog');
  expect((await query("SELECT 1 AS unexpected FROM pg_catalog.pg_rewrite r JOIN pg_catalog.pg_class c ON c.oid=r.ev_class JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' LIMIT 1")).length===0,'unsupported_schema','catalog');
  return actual.sort((a,b)=>objectKey(a)<objectKey(b)?-1:objectKey(a)>objectKey(b)?1:0);
}

export type KnownWorkbenchCatalog={serverVersion:string;tables:SourceSnapshotTable[];sequences:SourceSnapshotSequence[];schemaObjects:SourceSnapshotSchemaObject[];schemaObjectCounts:SourceSnapshotSchemaObjectCounts;optionalTablesAbsent:string[];schemaSha256:string};
/** Inspect trusted application catalog metadata in the caller's existing transaction.
 * Does not set isolation/read-only or claim a source snapshot. Restore callers must
 * establish their own actual serializable transaction and locks before calling. */
export async function inspectKnownWorkbenchCatalog(transaction:SourceSnapshotQuery,options:{signal?:AbortSignal;serverVersion?:string}={}):Promise<KnownWorkbenchCatalog>{
  const phase:Phase='catalog';
  const query=async(sql:string,parameters?:unknown[])=>{
    if(options.signal?.aborted)throw new SourceSnapshotError('aborted',phase);
    let result:{rows:Record<string,unknown>[]};try{result=await transaction.query(sql,parameters);}catch{throw new SourceSnapshotError('database_failed',phase);}
    if(options.signal?.aborted)throw new SourceSnapshotError('aborted',phase);
    expect(result&&Array.isArray(result.rows),'database_failed',phase);return result.rows;
  };
  const [version]=await query("SELECT pg_catalog.current_setting('server_version_num') AS version");
  expect(version&&typeof version.version==='string'&&/^\d{6}$/.test(version.version),'schema_mismatch',phase);
  const serverVersion=version.version,major=Math.floor(Number(serverVersion)/10000);
  expect((major===16||major===18)&&(!options.serverVersion||options.serverVersion===serverVersion),'unsupported_schema',phase);
  const schemas=await query("SELECT nspname AS name FROM pg_catalog.pg_namespace ORDER BY nspname");
  expect(schemas.every(row=>['public','pg_catalog','pg_toast','information_schema'].includes(String(row.name))),'unsupported_schema',phase);
  const relations=await query("SELECT c.relname AS name,c.relkind::text AS kind,c.relpersistence::text AS persistence,c.relrowsecurity AS row_security,c.relforcerowsecurity AS force_row_security FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind<>'i' ORDER BY c.relname");
  const present=new Set<string>();
  for(const row of relations){
    if(row.kind==='r'){expect(profiles.some(profile=>profile.name===row.name)&&row.persistence==='p'&&row.row_security===false&&row.force_row_security===false,'unsupported_schema',phase);present.add(String(row.name));}
    else expect(row.kind==='S'&&sequenceNames.includes(String(row.name))&&row.persistence==='p','unsupported_schema',phase);
  }
  expect(profiles.every(profile=>profile.optional||present.has(profile.name)),'schema_mismatch',phase);
  expect(relations.filter(row=>row.kind==='S').map(row=>String(row.name)).sort().join(',')===sequenceNames.join(','),'schema_mismatch',phase);
  for(const group of [['wb_execution_policy','wb_execution_usage','wb_execution_notifications'],['wb_reader_sync_state','wb_reader_sync_queue']])expect(group.every(name=>present.has(name))||group.every(name=>!present.has(name)),'schema_mismatch',phase);
  const columns=await query("SELECT c.relname AS table_name,a.attname AS name,t.typname AS type,tn.nspname AS type_schema,a.attnotnull AS not_null,a.atttypmod::text AS modifier,a.attnum::text AS ordinal,a.attidentity::text AS identity,a.attgenerated::text AS generated,pg_catalog.pg_get_expr(d.adbin,d.adrelid) AS default_value,coll.collname AS collation_name,cn.nspname AS collation_schema FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid=a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace JOIN pg_catalog.pg_type t ON t.oid=a.atttypid JOIN pg_catalog.pg_namespace tn ON tn.oid=t.typnamespace LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum LEFT JOIN pg_catalog.pg_collation coll ON coll.oid=a.attcollation LEFT JOIN pg_catalog.pg_namespace cn ON cn.oid=coll.collnamespace WHERE n.nspname='public' AND c.relkind='r' AND a.attnum>0 AND NOT a.attisdropped ORDER BY c.relname,a.attnum");
  const keys=await query("SELECT c.relname AS table_name,pg_catalog.string_agg(a.attname,',' ORDER BY k.position) AS columns FROM pg_catalog.pg_constraint p JOIN pg_catalog.pg_class c ON c.oid=p.conrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace CROSS JOIN LATERAL pg_catalog.unnest(p.conkey) WITH ORDINALITY k(attribute,position) JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum=k.attribute WHERE n.nspname='public' AND p.contype='p' GROUP BY c.relname ORDER BY c.relname");
  const tables:SourceSnapshotTable[]=[];
  for(const profile of profiles.filter(profile=>present.has(profile.name))){
    const actual=columns.filter(row=>row.table_name===profile.name);
    expect(actual.length===profile.columns.length&&new Set(actual.map(row=>row.name)).size===actual.length,'schema_mismatch',phase);
    const safeColumns=profile.columns.map(column=>{
      const row=actual.find(row=>row.name===column.name);
      expect(row&&row.type===column.type&&row.type_schema==='pg_catalog'&&primitives.has(column.type)&&row.modifier==='-1'&&row.not_null===!column.nullable&&row.identity===''&&row.generated===''&&defaultMatches(row.default_value,column.defaultValue),'schema_mismatch',phase);
      expect(column.type==='text'?row.collation_schema==='pg_catalog'&&row.collation_name==='default':row.collation_schema===null&&row.collation_name===null,'schema_mismatch',phase);
      const ordinal=bounded(row.ordinal,10_000,phase);expect(ordinal>0,'schema_mismatch',phase);
      return {name:column.name,type:column.type,nullable:column.nullable,ordinal,defaultSha256:row.default_value===null?null:fingerprint(row.default_value),collation:column.type==='text'?'pg_catalog.default':null};
    });
    expect(keys.filter(row=>row.table_name===profile.name).length===1&&keys.find(row=>row.table_name===profile.name)?.columns===profile.key.join(','),'schema_mismatch',phase);
    tables.push({name:profile.name,columns:safeColumns,primaryKey:[...profile.key],columnSha256:fingerprint(safeColumns)});
  }
  const schemaObjects=await captureSchemaObjects(query,present,major),schemaObjectCounts:SourceSnapshotSchemaObjectCounts={constraint:0,index:0,trigger:0,function:0};
  for(const object of schemaObjects)schemaObjectCounts[object.kind]++;
  const sequences:SourceSnapshotSequence[]=[];
  for(const name of sequenceNames){
    const [definition]=await query('SELECT start_value::text AS start,increment_by::text AS increment,min_value::text AS min,max_value::text AS max,cache_size::text AS cache,cycle FROM pg_catalog.pg_sequences WHERE schemaname=$1 AND sequencename=$2',['public',name]);
    const [state]=await query('SELECT last_value::text AS last_value,is_called FROM '+relation(name));
    expect(definition&&state&&['start','increment','min','max','cache'].every(key=>signedInteger(definition[key]))&&signedInteger(state.last_value)&&typeof state.is_called==='boolean'&&typeof definition.cycle==='boolean','schema_mismatch',phase);
    sequences.push({name,start:String(definition.start),increment:String(definition.increment),min:String(definition.min),max:String(definition.max),cache:String(definition.cache),cycle:definition.cycle,lastValue:String(state.last_value),isCalled:state.is_called});
  }
  const optionalTablesAbsent=profiles.filter(profile=>profile.optional&&!present.has(profile.name)).map(profile=>profile.name);
  const schemaSha256=fingerprint({tables,sequences:sequences.map(({lastValue,isCalled,...definition})=>definition),schemaObjects,optionalTablesAbsent});
  return {serverVersion,tables,sequences,schemaObjects,schemaObjectCounts,optionalTablesAbsent,schemaSha256};
}

/** All table identifiers, columns, casts and ordering derive from this module's fixed profile. */
export async function captureSourceSnapshot(options:SourceSnapshotOptions):Promise<SourceSnapshotManifest>{
  let phase:Phase='options';
  const sink=options?.sink,signal=options?.signal;
  const checkAbort=()=>{if(signal?.aborted)throw new SourceSnapshotError('aborted',phase);};
  try{
    expect(options&&typeof options.database?.transaction==='function'&&sink&&typeof sink.write==='function'&&typeof sink.complete==='function'&&typeof sink.abort==='function','invalid_options',phase);
    expect(!options.withinSnapshot||typeof options.withinSnapshot==='function','invalid_options',phase);
    const limits={...defaults,...options.limits};
    expect(Object.keys(options.limits||{}).every(key=>key in defaults),'invalid_options',phase);
    for(const key of Object.keys(defaults) as (keyof SourceSnapshotLimits)[])expect(Number.isSafeInteger(limits[key])&&limits[key]>0&&limits[key]<=ceilings[key],'invalid_options',phase);
    checkAbort();phase='transaction';
    const manifest=await options.database.transaction(async transaction=>{
      const query=async(sql:string,parameters?:unknown[])=>{
        checkAbort();let result:{rows:Record<string,unknown>[]};
        try{result=await transaction.query(sql,parameters);}catch{throw new SourceSnapshotError('database_failed',phase);}
        checkAbort();expect(result&&Array.isArray(result.rows),'database_failed',phase);return result.rows;
      };
      await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await query("SET LOCAL TIME ZONE 'UTC'");await query("SET LOCAL DateStyle='ISO,YMD'");await query('SET LOCAL extra_float_digits=3');
      await query("SET LOCAL search_path='pg_catalog','public'");
      await query("SET LOCAL statement_timeout='"+limits.queryTimeoutMs+"ms'");
      const [metadata]=await query("SELECT pg_catalog.current_setting('server_version_num') AS version,pg_catalog.transaction_timestamp()::text AS started_at,pg_catalog.current_setting('transaction_isolation') AS isolation,pg_catalog.current_setting('transaction_read_only') AS read_only");
      expect(metadata&&typeof metadata.version==='string'&&/^\d{6}$/.test(metadata.version)&&typeof metadata.started_at==='string'&&metadata.isolation==='repeatable read'&&metadata.read_only==='on','schema_mismatch',phase);
      const snapshotId=randomUUID(),serverVersion=metadata.version,startedAt=metadata.started_at;
      phase='catalog';
      const {tables,sequences,schemaObjects,schemaObjectCounts,optionalTablesAbsent,schemaSha256}=await inspectKnownWorkbenchCatalog(transaction,{signal,serverVersion});
      phase='preflight';let plannedRows=0,plannedCellBytes=0;
      const sizes=new Map<string,{rows:number;maxRow:number}>();
      for(const table of tables){
        const expression=table.columns.map(column=>'COALESCE(pg_catalog.octet_length('+identifier(column.name)+'::text)::bigint,0)').join('+');
        const [size]=await query('SELECT COUNT(*)::text AS rows,COALESCE(MAX('+expression+'),0)::text AS max_row,COALESCE(SUM('+expression+'),0)::text AS cell_bytes FROM '+relation(table.name));
        expect(size,'schema_mismatch',phase);const rows=bounded(size.rows,limits.maxRowsPerTable,phase),maxRow=bounded(size.max_row,limits.maxRowBytes,phase);
        plannedRows+=rows;plannedCellBytes+=bounded(size.cell_bytes,limits.maxBytes,phase);expect(plannedRows<=limits.maxRows&&plannedCellBytes<=limits.maxBytes,'limit_exceeded',phase);sizes.set(table.name,{rows,maxRow});
      }
      let frameBytes=0;
      const emit=async(frame:SourceSnapshotFrame)=>{
        checkAbort();const bytes=Buffer.byteLength(JSON.stringify(frame))+1;expect(bytes<=limits.maxPageBytes,'limit_exceeded',phase);frameBytes+=bytes;expect(frameBytes<=limits.maxBytes,'limit_exceeded',phase);
        try{await sink.write(frame,signal);}catch{checkAbort();throw new SourceSnapshotError('sink_failed',phase);}checkAbort();
      };
      await emit({type:'database-schema',format:'reader-source-snapshot/1',snapshotId,startedAt,serverVersion,schemaSha256,tables,sequences,schemaObjects,optionalTablesAbsent});
      phase='rows';let totalRows=0;const receipts:SourceSnapshotTableReceipt[]=[],dataHash=createHash('sha256');
      dataHash.update(JSON.stringify(sequences)+'\n');
      for(const table of tables){
        const size=sizes.get(table.name)!,hash=createHash('sha256');let offset=0;
        const pageSize=Math.max(1,Math.min(limits.pageSize,Math.floor(Math.max(1,limits.maxPageBytes-256)/Math.max(1,size.maxRow+table.columns.length*4))));
        const projection=table.columns.map((column,index)=>identifier(column.name)+'::text AS '+identifier('c'+index)).join(',');
        const order=table.primaryKey.map(name=>identifier(name)+(table.columns.find(column=>column.name===name)?.type==='text'?' COLLATE "C"':'')).join(',');
        while(offset<size.rows){
          const page=await query('SELECT '+projection+' FROM '+relation(table.name)+' ORDER BY '+order+' LIMIT $1 OFFSET $2',[pageSize,offset]);
          expect(page.length>0&&page.length<=pageSize&&offset+page.length<=size.rows,'row_count_changed',phase);
          const cells=page.map(row=>{
            expect(row&&typeof row==='object'&&!Array.isArray(row)&&Object.keys(row).length===table.columns.length&&Object.keys(row).every(key=>/^c\d+$/.test(key)),'invalid_cell',phase);
            return table.columns.map((column,index)=>{
            const value=row['c'+index];expect((value===null&&column.nullable)||typeof value==='string','invalid_cell',phase);
            if(typeof value==='string')expect(Buffer.byteLength(value)<=limits.maxCellBytes,'limit_exceeded',phase);return value as SourceSnapshotCell;
          });});
          let chunk:SourceSnapshotCell[][]=[],chunkOffset=offset;
          const wrapperBytes=()=>Buffer.byteLength(JSON.stringify({type:'table-rows',table:table.name,offset:chunkOffset,cells:[]}))+1;
          let chunkBytes=wrapperBytes();
          for(const row of cells){
            const encoded=JSON.stringify(row),rowBytes=Buffer.byteLength(encoded);
            if(chunkBytes+rowBytes+(chunk.length?1:0)>limits.maxPageBytes){
              expect(chunk.length>0,'limit_exceeded',phase);await emit({type:'table-rows',table:table.name,offset:chunkOffset,cells:chunk});chunkOffset+=chunk.length;chunk=[];chunkBytes=wrapperBytes();
            }
            expect(chunkBytes+rowBytes<=limits.maxPageBytes,'limit_exceeded',phase);
            chunkBytes+=rowBytes+(chunk.length?1:0);hash.update(encoded+'\n');chunk.push(row);
          }
          if(chunk.length)await emit({type:'table-rows',table:table.name,offset:chunkOffset,cells:chunk});offset+=cells.length;
        }
        const receipt={name:table.name,rowCount:offset,dataSha256:hash.digest('hex'),columnSha256:table.columnSha256};receipts.push(receipt);totalRows+=offset;
        dataHash.update(JSON.stringify(receipt)+'\n');await emit({type:'table-end',table:table.name,rowCount:offset,dataSha256:receipt.dataSha256,columnSha256:table.columnSha256});
      }
      phase='attachment';if(options.withinSnapshot){
        const attachmentTransaction:SourceSnapshotQuery={query:async(sql,parameters)=>{
          checkAbort();expect(typeof sql==='string'&&/^\s*(SELECT|WITH|INSERT|UPDATE|DELETE)\b/i.test(sql)&&!sql.includes(';'),'attachment_failed',phase);
          const result=await transaction.query(sql,parameters);checkAbort();return result;
        }};
        try{await options.withinSnapshot(attachmentTransaction);}catch{checkAbort();throw new SourceSnapshotError('attachment_failed',phase);}checkAbort();
      }
      const result:SourceSnapshotManifest={format:'reader-source-snapshot/1',coverage:'database',media:{status:'not_included'},snapshotId,startedAt,serverVersion,isolation:'repeatable-read-read-only',schemaSha256,schemaObjectCounts,dataSha256:dataHash.digest('hex'),tables:receipts,sequences,optionalTablesAbsent,totalRows,frameBytes};
      expect(frameBytes+Buffer.byteLength(JSON.stringify(result))+1<=limits.maxBytes,'limit_exceeded',phase);checkAbort();phase='commit';return result;
    });
    checkAbort();phase='complete';
    try{await sink.complete(manifest,signal);}catch{checkAbort();throw new SourceSnapshotError('sink_failed',phase);}
    return manifest;
  }catch(error){
    const safe=error instanceof SourceSnapshotError&&errorCodes.has(error.code)&&errorPhases.has(error.phase)?new SourceSnapshotError(error.code,error.phase,error.cleanupFailed===true):new SourceSnapshotError('database_failed',phase);let cleanupFailed=false;
    if(sink&&typeof sink.abort==='function'){try{await sink.abort();}catch{cleanupFailed=true;}}
    throw cleanupFailed?new SourceSnapshotError(safe.code,safe.phase,true):safe;
  }
}
