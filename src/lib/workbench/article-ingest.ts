import {createHash,randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {query,withTransaction} from '../db';
import {assertScope} from './auth';
import {ensureWorkbenchSchema} from './schema';
import {validateRecordData} from './records';
import {separateSecrets} from './secrets';
import {WorkbenchError} from './errors';
import type {Actor,RecordData} from './types';

export type CollectionOrigin={type:'rss'|'reader'|'agent'|'search'|'owner';sourceKey:string;itemKey:string;sourceId?:string;sourceUrl?:string;name?:string;readingTopic?:string;topicSlug?:string;businessDate?:string;legacyIdentity?:string};
type Options={preferredId?:string;preserveId?:string;client?:PoolClient;prepared?:boolean;auditAction?:string;auditDetails?:RecordData};
type Candidate={id:string;kind:string;deleted_at:Date|string|null;url?:string};
const sha=(value:string)=>createHash('sha256').update(value).digest('hex');
const string=(value:unknown)=>typeof value==='string'?value:'';
const idPattern=/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/;

/** Deliberately conservative: query/path semantics and http vs https stay distinct. */
export function normalizedArticleURL(value:unknown):string|null{
  if(typeof value!=='string'||value.length>10000)return null;
  try{const url=new URL(value.trim());if(!['http:','https:'].includes(url.protocol)||url.username||url.password)return null;url.hash='';for(const key of [...url.searchParams.keys()])if(/^utm_(source|medium|campaign|term|content|id)$/i.test(key))url.searchParams.delete(key);return url.href;}catch{return null;}
}
/** A bare homepage is a source location, not a unique news/article locator. */
export function articleLocatorURL(value:unknown):string|null{const normalized=normalizedArticleURL(value);if(!normalized)return null;const url=new URL(normalized);return url.pathname==='/'&&!url.search?null:normalized;}
export const collectionOriginKey=(origin:CollectionOrigin)=>'origin:'+sha(JSON.stringify([origin.type,origin.sourceKey,origin.itemKey,origin.sourceId||'']));
export function articleCollectionKey(data:RecordData,origin:CollectionOrigin){const url=articleLocatorURL(data.url);return url?'url:'+sha(url):'item:'+sha(JSON.stringify([origin.type,origin.sourceKey,origin.itemKey]));}

/** Only IDs and URL metadata are read. No content/read permission is conferred. */
export async function prepareArticleCollection(actor:Actor){
  assertScope(actor,'articles:write');await ensureWorkbenchSchema();
  for(;;){
    const rows=(await query<{id:string;url:string}>(`SELECT r.id,COALESCE(r.data->>'url','') AS url FROM wb_records r LEFT JOIN wb_article_ingest_keys k ON k.key='record:'||r.id WHERE r.kind='articles' AND (k.key IS NULL OR k.url IS DISTINCT FROM COALESCE(r.data->>'url','')) ORDER BY r.created_at,r.id LIMIT 500`)).rows;
    if(!rows.length)return;
    await withTransaction(async client=>{
      const identities=new Map<string,{id:string;url:string}>();for(const row of rows){const url=articleLocatorURL(row.url);if(url&&!identities.has('url:'+sha(url)))identities.set('url:'+sha(url),{id:row.id,url});}
      if(identities.size){const entries=[...identities].sort(([a],[b])=>a.localeCompare(b));await client.query(`INSERT INTO wb_article_ingest_keys(key,kind,article_id,url) SELECT key,'identity',article_id,url FROM unnest($1::text[],$2::text[],$3::text[]) AS incoming(key,article_id,url) ON CONFLICT(key) DO NOTHING`,[entries.map(([key])=>key),entries.map(([,entry])=>entry.id),entries.map(([,entry])=>entry.url)]);}
      const ordered=rows.slice().sort((a,b)=>a.id.localeCompare(b.id));await client.query(`INSERT INTO wb_article_ingest_keys(key,kind,article_id,url) SELECT key,'observed',article_id,url FROM unnest($1::text[],$2::text[],$3::text[]) AS incoming(key,article_id,url) ON CONFLICT(key) DO UPDATE SET url=EXCLUDED.url`,[ordered.map(row=>'record:'+row.id),ordered.map(row=>row.id),ordered.map(row=>row.url)]);
    });
  }
}

/** A collection is one atomic article/version/audit/source-link write, including inside Reader's batch transaction. */
export async function ingestCollectedArticle(actor:Actor,data:RecordData,origin:CollectionOrigin,options:Options={}){
  assertScope(actor,'articles:write');
  if(!origin||!['rss','reader','agent','search','owner'].includes(origin.type)||!origin.sourceKey||!origin.itemKey||JSON.stringify(origin).length>16000)throw new WorkbenchError(400,'采集来源标识无效。','invalid_collection_origin');
  for(const id of [options.preferredId,options.preserveId])if(id&&!idPattern.test(id))throw new WorkbenchError(400,'采集记录标识无效。','invalid_collection_id');
  const separated=separateSecrets(data);if(Object.keys(separated.secrets).length)throw new WorkbenchError(400,'采集资讯不能包含服务凭据。','collection_sensitive_data');validateRecordData('articles',separated.data);
  if(!options.prepared){if(options.client)throw new WorkbenchError(500,'Reader采集批次尚未准备。','collection_not_prepared');await prepareArticleCollection(actor);}
  const identity=articleCollectionKey(data,origin),originKey=collectionOriginKey(origin),url=normalizedArticleURL(data.url)||'';
  const collect=async(client:PoolClient)=>{
    await client.query(`INSERT INTO wb_article_ingest_keys(key,kind,url) VALUES($1,'identity',$2) ON CONFLICT(key) DO NOTHING`,[identity,url]);
    const locked=(await client.query<{article_id:string|null}>('SELECT article_id FROM wb_article_ingest_keys WHERE key=$1 FOR UPDATE',[identity])).rows[0];
    const occurrence=(await client.query<{article_id:string|null}>('SELECT article_id FROM wb_article_ingest_keys WHERE key=$1',[originKey])).rows[0];
    const existing=async(id:string|undefined|null)=>{if(!id)return null;const row=(await client.query<Candidate>("SELECT id,kind,deleted_at FROM wb_records WHERE id=$1",[id])).rows[0];if(row&&row.kind!=='articles')throw new WorkbenchError(409,'采集素材标识与其他记录冲突。','collection_article_conflict');return row||null;};
    const preferred=await existing(options.preferredId),preserved=await existing(options.preserveId);
    const target=preserved||await existing(occurrence?.article_id)||await existing(locked.article_id)||preferred;
    const articleId=target?.id||options.preserveId||options.preferredId||'collected-'+identity.split(':')[1].slice(0,40);let created=false;
    if(!target){
      const inserted=await client.query("INSERT INTO wb_records(id,kind,data) VALUES($1,'articles',$2::jsonb) ON CONFLICT(id) DO NOTHING RETURNING id",[articleId,JSON.stringify(separated.data)]);created=inserted.rows.length>0;
      if(!created)await existing(articleId);
      else{
        await client.query('INSERT INTO wb_record_versions(record_id,revision,data,actor_id) VALUES($1,1,$2::jsonb,$3)',[articleId,JSON.stringify(separated.data),actor.id]);
        await client.query('INSERT INTO wb_audit(id,actor_id,actor_type,actor_name,action,resource_kind,resource_id,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)',[randomUUID(),actor.id,actor.type,actor.name,options.auditAction||'article.collected','articles',articleId,JSON.stringify(options.auditDetails||{sourceType:origin.type})]);
      }
    }
    // Existing duplicate records are preserved, never merged or deleted. A mapped
    // Reader item may retain its original ID while new occurrences share the URL winner.
    await client.query('UPDATE wb_article_ingest_keys SET article_id=$2 WHERE key=$1 AND article_id IS NULL',[identity,articleId]);
    const attached=await client.query(`INSERT INTO wb_article_ingest_keys(key,kind,article_id,url,source_id,details) VALUES($1,'origin',$2,$3,$4,$5::jsonb) ON CONFLICT(key) DO NOTHING RETURNING key`,[originKey,articleId,url,origin.sourceId||origin.sourceKey,JSON.stringify(origin)]);
    if(!attached.rows.length){const stored=(await client.query<{article_id:string|null}>('SELECT article_id FROM wb_article_ingest_keys WHERE key=$1',[originKey])).rows[0];if(stored.article_id!==articleId)throw new WorkbenchError(409,'采集来源已关联其他记录，未覆盖原内容。','collection_origin_conflict');}
    // This internal result intentionally contains no article body, flags or private metadata.
    return {articleId,created,sourceAttached:attached.rows.length>0,archived:!!target?.deleted_at};
  };
  return options.client?collect(options.client):withTransaction(collect);
}
