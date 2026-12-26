import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {query,withTransaction} from '../db';
import {requireOwner} from './auth';
import {WorkbenchError} from './errors';
import {READER_SOURCE,readerArticleId} from './import-reader';
import {ensureWorkbenchSchema} from './schema';
import {ingestCollectedArticle,prepareArticleCollection} from './article-ingest';
import type {Actor,RecordData} from './types';

const NORMAL_MS=60_000,LEASE_MS=300_000,LOCAL_SOURCE=READER_SOURCE+'#local-database';
type State={status:string;revision:number;bootstrap_cursor:number;bootstrap_complete:boolean;lease_token:string|null;lease_until:Date|string|null;last_attempt_at:Date|string|null;last_success_at:Date|string|null;next_run_at:Date|string|null;failure_streak:number;last_error_code:string;last_counts:RecordData};
type SourceItem={id:number;digest_id:number;title:string;source_url:string;author:string;summary:string;original_excerpt:string;why_matters:string;published_at:Date|string|null;score:number;engagement:RecordData;kind:string;item_group:string;sort_order:number};
type Mapping={source_id:string;legacy_item_id:string;article_id:string;local_item_id:number|null};
export type ReaderSyncResult={status:string;lastStatus?:string;attempted:boolean;created:number;preserved:number;mappings:number;digests:number;bootstrapComplete:boolean;pendingDigests:number;nextRunAt:string|null;lastSuccessAt:string|null;errorCode?:string};
type Options={now?:()=>number;force?:boolean;digestBatchSize?:number;itemBatchSize?:number;bootstrapBatchSize?:number};
const globalState=globalThis as unknown as {wbReaderSyncSchema?:Promise<void>;wbReaderSyncTriggers?:Promise<void>};
const iso=(value:Date|string|null|undefined)=>value?new Date(value).toISOString():null;
const bound=(value:number|undefined,initial:number,maximum:number)=>Math.max(1,Math.min(maximum,Number.isInteger(value)?value!:initial));
async function infrastructure(){
  if(!globalState.wbReaderSyncSchema)globalState.wbReaderSyncSchema=(async()=>{
    await ensureWorkbenchSchema();await withTransaction(async client=>{
      // Serialize first-use DDL across processes without blocking ordinary row writes.
      await client.query('LOCK TABLE wb_records IN SHARE UPDATE EXCLUSIVE MODE');
      await client.query(`CREATE TABLE IF NOT EXISTS wb_reader_sync_state(id INTEGER PRIMARY KEY CHECK(id=1),status TEXT NOT NULL DEFAULT 'not_started',revision INTEGER NOT NULL DEFAULT 1,bootstrap_cursor INTEGER NOT NULL DEFAULT 0,bootstrap_complete BOOLEAN NOT NULL DEFAULT FALSE,lease_token TEXT,lease_until TIMESTAMPTZ,last_attempt_at TIMESTAMPTZ,last_success_at TIMESTAMPTZ,next_run_at TIMESTAMPTZ,failure_streak INTEGER NOT NULL DEFAULT 0,last_error_code TEXT NOT NULL DEFAULT '',last_counts JSONB NOT NULL DEFAULT '{}'::jsonb)`);
      await client.query('INSERT INTO wb_reader_sync_state(id) VALUES(1) ON CONFLICT(id) DO NOTHING');
      await client.query(`CREATE TABLE IF NOT EXISTS wb_reader_sync_queue(digest_id INTEGER PRIMARY KEY,version BIGINT NOT NULL DEFAULT 1,processed_version BIGINT NOT NULL DEFAULT 0,item_cursor INTEGER NOT NULL DEFAULT 0,updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
      await client.query('CREATE INDEX IF NOT EXISTS idx_wb_reader_sync_pending ON wb_reader_sync_queue(digest_id) WHERE version>processed_version');
    });
  })().catch(error=>{globalState.wbReaderSyncSchema=undefined;throw error;});return globalState.wbReaderSyncSchema;
}
async function sourceTriggers(){
  if(!globalState.wbReaderSyncTriggers)globalState.wbReaderSyncTriggers=(async()=>{
    const tables=await query<{topics:string|null;digests:string|null;items:string|null}>("SELECT to_regclass('topics')::text AS topics,to_regclass('digests')::text AS digests,to_regclass('digest_items')::text AS items");
    if(!tables.rows[0]?.topics||!tables.rows[0]?.digests||!tables.rows[0]?.items)throw new WorkbenchError(503,'原 Reader 表尚未就绪，等待原库迁移完成。','reader_tables_unavailable');
    await withTransaction(async client=>{
      await client.query('SELECT id FROM wb_reader_sync_state WHERE id=1 FOR UPDATE');
      await client.query(`CREATE TABLE IF NOT EXISTS wb_reader_item_map(source_id TEXT NOT NULL,legacy_item_id TEXT NOT NULL,article_id TEXT NOT NULL,local_item_id INT REFERENCES digest_items(id) ON DELETE SET NULL,topic_slug TEXT NOT NULL,digest_date DATE NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),PRIMARY KEY(source_id,legacy_item_id))`);
      await client.query('CREATE INDEX IF NOT EXISTS idx_wb_reader_item_local ON wb_reader_item_map(source_id,local_item_id)');
      await client.query(`CREATE OR REPLACE FUNCTION wb_reader_enqueue_digest() RETURNS trigger LANGUAGE plpgsql AS $$
        DECLARE keys INTEGER[]; digest_key INTEGER;
        BEGIN
          IF TG_TABLE_NAME='digests' THEN
            IF TG_OP='DELETE' THEN keys:=ARRAY[OLD.id]; ELSE keys:=ARRAY[NEW.id]; END IF;
          ELSIF TG_OP='DELETE' THEN keys:=ARRAY[OLD.digest_id];
          ELSIF TG_OP='UPDATE' AND OLD.digest_id IS DISTINCT FROM NEW.digest_id THEN keys:=ARRAY[OLD.digest_id,NEW.digest_id];
          ELSE keys:=ARRAY[NEW.digest_id]; END IF;
          FOREACH digest_key IN ARRAY keys LOOP
            INSERT INTO wb_reader_sync_queue(digest_id) VALUES(digest_key)
            ON CONFLICT(digest_id) DO UPDATE SET version=wb_reader_sync_queue.version+1,item_cursor=0,updated_at=NOW();
          END LOOP;
          IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
        END $$`);
      await client.query(`CREATE OR REPLACE TRIGGER wb_reader_digest_changes AFTER INSERT OR DELETE OR UPDATE OF topic_id,digest_date,status,generated_at ON digests FOR EACH ROW EXECUTE FUNCTION wb_reader_enqueue_digest()`);
      await client.query(`CREATE OR REPLACE TRIGGER wb_reader_item_changes AFTER INSERT OR DELETE OR UPDATE OF digest_id,kind,item_group,title,summary,why_matters,source_url,author,published_at,engagement,score,original_excerpt,sort_order ON digest_items FOR EACH ROW EXECUTE FUNCTION wb_reader_enqueue_digest()`);
    });
  })().catch(error=>{globalState.wbReaderSyncTriggers=undefined;throw error;});return globalState.wbReaderSyncTriggers;
}
const empty=(status:string,state?:State):ReaderSyncResult=>({status,lastStatus:state?.status,attempted:false,created:0,preserved:0,mappings:0,digests:0,bootstrapComplete:state?.bootstrap_complete||false,pendingDigests:Number(state?.last_counts?.pendingDigests)||0,nextRunAt:iso(state?.next_run_at),lastSuccessAt:iso(state?.last_success_at),...(state?.last_error_code?{errorCode:state.last_error_code}:{})});
/** Durable state only; no network request and no polling of the complete Reader history. */
export async function getReaderSyncStatus(actor:Actor){requireOwner(actor);await infrastructure();const state=(await query<State>('SELECT * FROM wb_reader_sync_state WHERE id=1')).rows[0];const owner=(await query('SELECT id FROM wb_users LIMIT 1')).rows.length>0;return {...state,lease_token:undefined,status:owner?state.status:'waiting_for_owner',nextRunAt:iso(state.next_run_at),lastSuccessAt:iso(state.last_success_at),lastAttemptAt:iso(state.last_attempt_at)};}

async function mappingFor(client:PoolClient,item:SourceItem,expected:string){
  const previous=(await client.query<Mapping>('SELECT source_id,legacy_item_id,article_id,local_item_id FROM wb_reader_item_map WHERE source_id IN ($1,$2) AND local_item_id=$3 ORDER BY CASE WHEN source_id=$1 THEN 0 ELSE 1 END,legacy_item_id LIMIT 1',[READER_SOURCE,LOCAL_SOURCE,item.id])).rows[0];if(previous)return previous;
  const legacy=String(item.id),occupied=(await client.query<Mapping>('SELECT source_id,legacy_item_id,article_id,local_item_id FROM wb_reader_item_map WHERE source_id=$1 AND legacy_item_id=$2',[READER_SOURCE,legacy])).rows[0];
  if(occupied&&(occupied.local_item_id===null||occupied.local_item_id===item.id))return occupied;
  const source=occupied?LOCAL_SOURCE:READER_SOURCE,native=(await client.query<Mapping>('SELECT source_id,legacy_item_id,article_id,local_item_id FROM wb_reader_item_map WHERE source_id=$1 AND legacy_item_id=$2',[source,legacy])).rows[0];
  if(native&&native.local_item_id!==null&&native.local_item_id!==item.id)throw new WorkbenchError(409,'Reader 条目映射存在冲突，需要人工核对。','reader_sync_mapping_conflict');
  return native||{source_id:source,legacy_item_id:legacy,article_id:expected,local_item_id:item.id};
}
async function processDigest(actor:Actor,token:string,id:number,itemLimit:number,now:()=>number){
  return withTransaction(async client=>{
    const owned=(await client.query('SELECT id FROM wb_reader_sync_state WHERE id=1 AND lease_token=$1 AND lease_until>$2 FOR UPDATE',[token,new Date(now()).toISOString()])).rows.length;if(!owned)throw new WorkbenchError(409,'Reader 同步租约已失效。','reader_sync_lease_lost');
    const queue=(await client.query<{version:string;processed_version:string;item_cursor:number}>('SELECT version::text,processed_version::text,item_cursor FROM wb_reader_sync_queue WHERE digest_id=$1 FOR UPDATE',[id])).rows[0];if(!queue||queue.version===queue.processed_version)return {created:0,preserved:0,mappings:0,digests:0};
    const digest=(await client.query<{id:number;digest_date:string;generated_at:Date|string;status:string;slug:string;name:string;deleted_at:Date|string|null}>('SELECT d.id,d.digest_date::text,d.generated_at,d.status,t.slug,t.name,t.deleted_at FROM digests d JOIN topics t ON t.id=d.topic_id WHERE d.id=$1',[id])).rows[0];
    if(!digest||digest.status!=='ready'||digest.deleted_at){await client.query('UPDATE wb_reader_sync_queue SET processed_version=version,item_cursor=0 WHERE digest_id=$1',[id]);return {created:0,preserved:0,mappings:0,digests:1};}
    const rows=(await client.query<SourceItem>('SELECT id,digest_id,title,source_url,author,summary,original_excerpt,why_matters,published_at,score,engagement,kind,item_group,sort_order FROM digest_items WHERE digest_id=$1 AND id>$2 ORDER BY id LIMIT $3',[id,queue.item_cursor,itemLimit+1])).rows,items=rows.slice(0,itemLimit);let created=0,preserved=0,mappings=0;
    for(const item of items){
      const expected=readerArticleId(item,digest.slug,digest.digest_date),mapping=await mappingFor(client,item,expected);let hostname='reader.jintao.co.uk';try{hostname=new URL(item.source_url).hostname;}catch{}
      const data:RecordData={title:item.title,url:item.source_url,source:item.author||hostname,sourceType:'reader',readingTopic:digest.name,topicSlug:digest.slug,summary:item.summary,content:item.original_excerpt||item.summary,whyMatters:item.why_matters,publishedAt:iso(item.published_at),collectedAt:new Date(now()).toISOString(),sourceDate:digest.digest_date,origin:'reader',legacyItemId:Number(mapping.legacy_item_id),readerSourceId:mapping.source_id,legacyDigestId:id,digestId:id,digestDate:digest.digest_date,readerItemId:item.id,readerUrl:'/daily?topic='+encodeURIComponent(digest.slug)+'&date='+digest.digest_date+'#item-'+item.id,score:item.score,engagement:item.engagement||{},kind:item.kind,itemGroup:item.item_group,read:false,starred:false,later:false,readerSync:{source:'database',digestGeneratedAt:iso(digest.generated_at)}};
      const result=await ingestCollectedArticle(actor,data,{type:'reader',sourceKey:mapping.source_id,sourceId:mapping.source_id,itemKey:mapping.legacy_item_id+':'+digest.slug+':'+digest.digest_date,readingTopic:digest.name,topicSlug:digest.slug,businessDate:digest.digest_date,legacyIdentity:expected},{client,prepared:true,preferredId:expected,preserveId:mapping.article_id,auditAction:'reader.synced',auditDetails:{digestId:id,readerItemId:item.id,sourceId:mapping.source_id}});
      mapping.article_id=result.articleId;if(result.created)created++;else preserved++;
      const saved=await client.query('INSERT INTO wb_reader_item_map(source_id,legacy_item_id,article_id,local_item_id,topic_slug,digest_date) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(source_id,legacy_item_id) DO UPDATE SET local_item_id=EXCLUDED.local_item_id WHERE wb_reader_item_map.article_id=EXCLUDED.article_id AND wb_reader_item_map.local_item_id IS NULL RETURNING article_id',[mapping.source_id,mapping.legacy_item_id,mapping.article_id,item.id,digest.slug,digest.digest_date]);
      if(saved.rows.length)mappings++;else{const actual=(await client.query<Mapping>('SELECT article_id,local_item_id FROM wb_reader_item_map WHERE source_id=$1 AND legacy_item_id=$2',[mapping.source_id,mapping.legacy_item_id])).rows[0];if(actual?.article_id!==mapping.article_id||actual.local_item_id!==item.id)throw new WorkbenchError(409,'Reader 映射在同步期间发生变化。','reader_sync_mapping_conflict');}
    }
    await client.query('UPDATE wb_reader_sync_queue SET item_cursor=$2,processed_version=CASE WHEN $3 THEN processed_version ELSE version END WHERE digest_id=$1',[id,rows.length>itemLimit?items.at(-1)!.id:0,rows.length>itemLimit]);
    await client.query('UPDATE wb_reader_sync_state SET lease_until=$2 WHERE id=1 AND lease_token=$1',[token,new Date(now()+LEASE_MS).toISOString()]);return {created,preserved,mappings,digests:1};
  });
}

/** Synchronizes ready SQL editions. Existing articles, including soft-deleted ones, are never rewritten. */
export async function syncReaderDatabase(actor:Actor,options:Options={}):Promise<ReaderSyncResult>{
  requireOwner(actor);await infrastructure();await prepareArticleCollection(actor);const now=options.now||Date.now,started=now(),token=randomUUID();
  const claimed=await query<State>(`UPDATE wb_reader_sync_state SET status='running',lease_token=$1,lease_until=$2,last_attempt_at=$3,revision=revision+1 WHERE id=1 AND (lease_until IS NULL OR lease_until<=$3) AND ($4 OR next_run_at IS NULL OR next_run_at<=$3) RETURNING *`,[token,new Date(started+LEASE_MS).toISOString(),new Date(started).toISOString(),options.force===true]);
  if(!claimed.rows.length){const state=(await query<State>('SELECT * FROM wb_reader_sync_state WHERE id=1')).rows[0];return empty(state.lease_until&&new Date(state.lease_until).getTime()>started?'busy':'not_due',state);}
  const state=claimed.rows[0],result={...empty('running',state),attempted:true};
  try{
    await sourceTriggers();
    if(!state.bootstrap_complete){
      const initial=(await query<{id:number}>('SELECT id FROM digests WHERE id>$1 ORDER BY id LIMIT $2',[state.bootstrap_cursor,bound(options.bootstrapBatchSize,50,200)])).rows;
      await withTransaction(async client=>{const held=(await client.query('SELECT id FROM wb_reader_sync_state WHERE id=1 AND lease_token=$1 FOR UPDATE',[token])).rows.length;if(!held)throw new WorkbenchError(409,'同步租约已变更。','reader_sync_lease_lost');for(const row of initial)await client.query('INSERT INTO wb_reader_sync_queue(digest_id) VALUES($1) ON CONFLICT(digest_id) DO NOTHING',[row.id]);await client.query('UPDATE wb_reader_sync_state SET bootstrap_cursor=$2,bootstrap_complete=$3 WHERE id=1 AND lease_token=$1',[token,initial.at(-1)?.id||state.bootstrap_cursor,initial.length<bound(options.bootstrapBatchSize,50,200)]);});
    }
    const queue=(await query<{digest_id:number}>('SELECT digest_id FROM wb_reader_sync_queue WHERE version>processed_version ORDER BY digest_id LIMIT $1',[bound(options.digestBatchSize,5,20)])).rows;
    for(const row of queue){const counts=await processDigest(actor,token,row.digest_id,bound(options.itemBatchSize,200,500),now);for(const key of ['created','preserved','mappings','digests'] as const)result[key]+=counts[key];}
    const current=(await query<State>('SELECT * FROM wb_reader_sync_state WHERE id=1')).rows[0];result.bootstrapComplete=current.bootstrap_complete;result.pendingDigests=Number((await query<{count:string}>('SELECT COUNT(*)::text AS count FROM wb_reader_sync_queue WHERE version>processed_version')).rows[0].count);result.status=!result.bootstrapComplete||result.pendingDigests?'catching_up':'healthy';result.nextRunAt=new Date(now()+(result.status==='catching_up'?10_000:NORMAL_MS)).toISOString();result.lastSuccessAt=new Date(now()).toISOString();
    result.lastStatus=result.status;delete result.errorCode;
    const completed=await query('UPDATE wb_reader_sync_state SET status=$2,lease_token=NULL,lease_until=NULL,last_success_at=$3,next_run_at=$4,failure_streak=0,last_error_code=$5,last_counts=$6::jsonb,revision=revision+1 WHERE id=1 AND lease_token=$1 RETURNING id',[token,result.status,result.lastSuccessAt,result.nextRunAt,'',JSON.stringify(result)]);if(!completed.rows.length)throw new WorkbenchError(409,'同步租约已失效。','reader_sync_lease_lost');return result;
  }catch(error){
    const code=error instanceof WorkbenchError?error.code:['42P01','42703'].includes((error as {code?:string}).code||'')?'reader_tables_unavailable':'reader_sync_failed',failures=state.failure_streak+1;
    result.status=code==='reader_tables_unavailable'?'unavailable':'failed';result.errorCode=code;result.nextRunAt=new Date(now()+(code==='reader_tables_unavailable'?30*60_000:Math.min(60*60_000,60_000*2**Math.min(failures-1,6)))).toISOString();
    result.lastStatus=result.status;result.lastSuccessAt=iso(state.last_success_at);
    result.bootstrapComplete=(await query<State>('SELECT * FROM wb_reader_sync_state WHERE id=1')).rows[0].bootstrap_complete;
    result.pendingDigests=Number((await query<{count:string}>('SELECT COUNT(*)::text AS count FROM wb_reader_sync_queue WHERE version>processed_version')).rows[0].count);
    await query('UPDATE wb_reader_sync_state SET status=$2,lease_token=NULL,lease_until=NULL,next_run_at=$3,failure_streak=failure_streak+1,last_error_code=$4,last_counts=$5::jsonb,revision=revision+1 WHERE id=1 AND lease_token=$1',[token,result.status,result.nextRunAt,code,JSON.stringify(result)]);return result;
  }
}
