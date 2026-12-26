import {createHash,randomUUID} from 'node:crypto';
import {withTransaction} from '../db';
import {assertScope} from './auth';
import {createRecord,validateRecordData} from './records';
import {separateSecrets} from './secrets';
import {WorkbenchError} from './errors';
import {ingestCollectedArticle,prepareArticleCollection,type CollectionOrigin} from './article-ingest';
import {projectArticleSources} from './article-provenance';
import type {Actor,RecordData,WBRecord} from './types';

type Options={idempotencyKey?:string;secrets?:unknown};
export type ArticleReference={id:string;kind:'articles';referenceOnly:true};
export type ArticleCollectionResult={item:WBRecord|ArticleReference;created:boolean;duplicate:boolean;archived:boolean};
type Receipt={schema:'article-collection-v1';result:ArticleCollectionResult};
const canonical=(value:unknown):string=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':value&&typeof value==='object'?'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical((value as RecordData)[key])).join(',')+'}':JSON.stringify(value);
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const text=(value:unknown)=>typeof value==='string'?value:'';
const reference=(id:string):ArticleReference=>({id,kind:'articles',referenceOnly:true});
const hasRead=(actor:Actor)=>actor.type==='owner'||actor.scopes.includes('*')||actor.scopes.includes('articles:read');

/** External collected articles share URL identity; an Owner's explicit manual material may remain independent. */
export async function collectArticleRecord(actor:Actor,data:RecordData,options:Options={}):Promise<ArticleCollectionResult>{
  assertScope(actor,'articles:write');
  const separated=separateSecrets(data,options.secrets);validateRecordData('articles',separated.data);
  if(Object.keys(separated.secrets).length)throw new WorkbenchError(actor.type==='owner'?400:403,actor.type==='owner'?'资讯收录不接受连接凭据，请改在服务设置中配置。':'Agent 不能写入平台或模型密钥。',actor.type==='owner'?'article_credentials_not_supported':'owner_required');
  const key=options.idempotencyKey;if(key&&(typeof key!=='string'||key.length<8||key.length>200))throw new WorkbenchError(400,'幂等键需要8至200个字符。','invalid_idempotency_key');
  // Only the authenticated Owner may deliberately save different angles of one link.
  if(actor.type==='owner'&&data.sourceType==='manual'&&data.origin==='owner'){
    const item=await createRecord('articles',data,actor,options);return {item:(await projectArticleSources([item],actor))[0],created:true,duplicate:false,archived:false};
  }
  await prepareArticleCollection(actor);
  const canRead=hasRead(actor),operation='records.create:articles',fingerprint=hash(canonical({data,secretChanges:options.secrets??null}));
  const occurrence=key?hash(key):randomUUID(),origin:CollectionOrigin={type:actor.type==='agent'?'agent':data.sourceType==='search'||data.origin==='search'?'search':'owner',sourceKey:'actor:'+actor.id,itemKey:occurrence,name:text(data.source).slice(0,300),readingTopic:text(data.readingTopic||data.topic).slice(0,300)};
  const result=await withTransaction(async client=>{
    if(key){
      const reservation=await client.query('INSERT INTO wb_idempotency(actor_id,operation,key,fingerprint) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING key',[actor.id,operation,key,fingerprint]);
      if(!reservation.rows.length){
        const row=(await client.query<{fingerprint:string;result:Receipt|WBRecord|null}>('SELECT fingerprint,result FROM wb_idempotency WHERE actor_id=$1 AND operation=$2 AND key=$3',[actor.id,operation,key])).rows[0];
        if(row.fingerprint!==fingerprint)throw new WorkbenchError(409,'此幂等键已用于不同内容。','idempotency_conflict');
        if(!row.result)throw new WorkbenchError(409,'原收录请求尚无完整回执，请核对后重试。','idempotency_incomplete');
        const stored='schema' in row.result&&row.result.schema==='article-collection-v1'?(row.result as Receipt).result:{item:row.result as WBRecord,created:true,duplicate:false,archived:false};
        // A formerly readable receipt is never a back door after scope revocation.
        return {...stored,item:canRead?stored.item:reference(stored.item.id)};
      }
    }
    const collected=await ingestCollectedArticle(actor,separated.data,origin,{client,prepared:true,auditAction:'article.collected',auditDetails:{sourceType:origin.type}});
    let item:WBRecord|ArticleReference=reference(collected.articleId);
    if(canRead&&!collected.archived){
      const row=(await client.query<{id:string;data:RecordData;revision:number;created_at:Date|string;updated_at:Date|string}>("SELECT id,data,revision,created_at,updated_at FROM wb_records WHERE kind='articles' AND id=$1",[collected.articleId])).rows[0];
      const stamp=(value:Date|string)=>value instanceof Date?value.toISOString():value;
      item={id:row.id,kind:'articles',data:row.data,revision:row.revision,createdAt:stamp(row.created_at),updatedAt:stamp(row.updated_at),secretsConfigured:[]};
    }
    const value:ArticleCollectionResult={item,created:collected.created,duplicate:!collected.created,archived:collected.archived};
    // Write-only receipts contain only the reference, never existing private content.
    if(key)await client.query('UPDATE wb_idempotency SET result=$4::jsonb WHERE actor_id=$1 AND operation=$2 AND key=$3',[actor.id,operation,key,JSON.stringify({schema:'article-collection-v1',result:value} satisfies Receipt)]);
    return value;
  });
  if(canRead&&'data' in result.item)result.item=(await projectArticleSources([result.item],actor))[0];
  return result;
}
