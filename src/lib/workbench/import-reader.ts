import {createHash} from 'node:crypto';
import {query,withTransaction} from '../db';
import {requireOwner} from './auth';
import {WorkbenchError} from './errors';
import {ensureWorkbenchSchema} from './schema';
import {getRecord,updateRecord} from './records';
import {articleCollectionKey,articleLocatorURL,collectionOriginKey,ingestCollectedArticle,normalizedArticleURL,prepareArticleCollection,type CollectionOrigin} from './article-ingest';
import type {Actor,RecordData} from './types';

export const READER_SOURCE='https://reader.jintao.co.uk';
type Row=Record<string,any>;
/** Business-only export. No users, analytics, environment, sessions or credentials are accepted. */
export type ReaderBundle={schemaVersion:1;source?:{id?:string;scope?:string;complete?:boolean;exportedAt?:string;counts?:{topics:number;digests:number;items:number}};topics:Row[];digests:Row[];items:Row[]};
type Mapping={legacyItemId:string;localItemId:number|null;articleId:string;topicSlug:string;digestDate:string};
const digestIdentity=(slug:string,date:string)=>slug+':'+date;
const text=(value:unknown)=>typeof value==='string'?value:'';
const sha=(value:string)=>createHash('sha256').update(value).digest('hex').slice(0,40);
const validDate=(value:unknown)=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value+'T00:00:00Z'))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
const dateText=(value:unknown)=>value instanceof Date?value.toISOString().slice(0,10):String(value||'').slice(0,10);
const integer=(value:unknown)=>typeof value==='number'&&Number.isInteger(value)&&value>=0&&value<=2147483647;
function oldId(value:unknown,field:string){const id=typeof value==='number'&&Number.isSafeInteger(value)?String(value):typeof value==='string'&&/^[1-9]\d{0,9}$/.test(value)?String(Number(value)):'';if(!id||Number(id)>2147483647||Number(id)<1)throw new WorkbenchError(400,field+' 必须是有效的旧 Reader 数字 ID。','reader_bundle_invalid');return id;}
function stringField(row:Row,field:string,maximum:number,required=false){const value=row[field];if(value!==undefined&&value!==null&&typeof value!=='string'||required&&!text(value).trim()||text(value).length>maximum)throw new WorkbenchError(400,'Reader 字段 '+field+' 无效或过长。','reader_bundle_invalid');return text(value);}
function timestamp(value:unknown,field:string){if(value===undefined||value===null||value==='')return null;if(typeof value!=='string'||!Number.isFinite(Date.parse(value)))throw new WorkbenchError(400,'Reader 时间 '+field+' 无效。','reader_bundle_invalid');return new Date(value).toISOString();}
function businessJSON(value:unknown,field:string):RecordData{
  if(value===undefined||value===null)return {};
  if(!value||typeof value!=='object'||Array.isArray(value)||Buffer.byteLength(JSON.stringify(value))>64000)throw new WorkbenchError(400,'Reader '+field+' 需要有效的业务 JSON 对象。','reader_bundle_invalid');
  const visit=(entry:unknown,depth=0):boolean=>depth>20||!!entry&&typeof entry==='object'&&Object.entries(entry).some(([key,child])=>/^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|credentials?|secret|authorization|cookie|session|page_views|page_dwells)$/i.test(key)||visit(child,depth+1));
  if(visit(value))throw new WorkbenchError(400,'Reader 业务包不能包含凭据、会话或访问分析字段。','reader_bundle_sensitive_data');return value as RecordData;
}
function normalize(input:unknown){
  if(!input||typeof input!=='object'||Array.isArray(input))throw new WorkbenchError(400,'Reader 导入需要业务 JSON 包。','reader_bundle_invalid');const bundle=input as Row;
  if(bundle.schemaVersion!==1)throw new WorkbenchError(400,'Reader 业务包 schemaVersion 必须为 1。','reader_bundle_invalid');
  for(const key of Object.keys(bundle))if(!['schemaVersion','source','topics','digests','items'].includes(key))throw new WorkbenchError(400,'Reader 业务包不接受 '+key+'，仅允许主题、日报和条目。','reader_bundle_invalid');
  for(const key of ['topics','digests','items'])if(!Array.isArray(bundle[key])||bundle[key].length>(key==='items'?100000:20000)||bundle[key].some((row:unknown)=>!row||typeof row!=='object'||Array.isArray(row)))throw new WorkbenchError(400,'Reader '+key+' 必须是受限对象数组。','reader_bundle_invalid');
  const source=bundle.source||{};if(typeof source!=='object'||Array.isArray(source))throw new WorkbenchError(400,'Reader 来源说明无效。','reader_bundle_invalid');
  const sourceId=text(source.id)||READER_SOURCE;if(sourceId.length>200)throw new WorkbenchError(400,'Reader 来源标识过长。','reader_bundle_invalid');
  const topicIDs=new Map<string,Row>(),slugs=new Set<string>();
  const topics:Row[]=bundle.topics.map((row:Row)=>{const id=oldId(row.id,'topic.id'),slug=stringField(row,'slug',80,true);if(!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)||topicIDs.has(id)||slugs.has(slug))throw new WorkbenchError(400,'Reader 主题 ID 或 slug 重复/无效。','reader_bundle_invalid');if(row.enabled!==undefined&&typeof row.enabled!=='boolean'||row.sort_order!==undefined&&!integer(row.sort_order))throw new WorkbenchError(400,'Reader 主题开关或排序无效。','reader_bundle_invalid');const item={id,slug,name:stringField(row,'name',300,true),description:stringField(row,'description',10000),query_hints:stringField(row,'query_hints',20000),enabled:row.enabled!==false,sort_order:row.sort_order??0,created_at:timestamp(row.created_at,'created_at'),deleted_at:timestamp(row.deleted_at,'deleted_at')};topicIDs.set(id,item);slugs.add(slug);return item;});
  const digestIDs=new Map<string,Row>(),digestKeys=new Set<string>();
  const digests:Row[]=bundle.digests.map((row:Row)=>{const id=oldId(row.id,'digest.id'),topicId=oldId(row.topic_id,'digest.topic_id'),topic=topicIDs.get(topicId),date=dateText(row.digest_date);if(!topic||!validDate(row.digest_date)||digestIDs.has(id)||digestKeys.has(digestIdentity(topic?.slug,date)))throw new WorkbenchError(400,'Reader 日报引用、日期或 ID 重复/无效。','reader_bundle_invalid');const generatedAt=timestamp(row.generated_at,'generated_at');if(!generatedAt)throw new WorkbenchError(400,'Reader 日报必须保留真实 generated_at，不能由导入时间代填。','reader_bundle_invalid');const result={id,topic_id:topicId,slug:topic.slug,digest_date:date,headline:stringField(row,'headline',10000),overview:stringField(row,'overview',100000),status:stringField(row,'status',80)||'ready',generated_at:generatedAt,meta:businessJSON(row.meta,'meta')};digestIDs.set(id,result);digestKeys.add(digestIdentity(topic.slug,date));return result;});
  const itemIDs=new Set<string>();
  const items:Row[]=bundle.items.map((row:Row)=>{const id=oldId(row.id,'item.id'),digestId=oldId(row.digest_id,'item.digest_id'),digest=digestIDs.get(digestId);if(!digest||itemIDs.has(id))throw new WorkbenchError(400,'Reader 条目引用或 ID 重复/无效。','reader_bundle_invalid');if(row.score!==undefined&&(typeof row.score!=='number'||!Number.isFinite(row.score))||row.sort_order!==undefined&&!integer(row.sort_order))throw new WorkbenchError(400,'Reader 条目评分或排序无效。','reader_bundle_invalid');itemIDs.add(id);return {id,digest_id:digestId,slug:digest.slug,date:digest.digest_date,kind:stringField(row,'kind',80)||'other',item_group:stringField(row,'item_group',80)||'quality',title:stringField(row,'title',1000,true),summary:stringField(row,'summary',200000),why_matters:stringField(row,'why_matters',100000),source_url:stringField(row,'source_url',10000),author:stringField(row,'author',1000),published_at:timestamp(row.published_at,'published_at'),engagement:businessJSON(row.engagement,'engagement'),score:row.score??0,original_excerpt:stringField(row,'original_excerpt',500000),sort_order:row.sort_order??0};});
  const counts={topics:topics.length,digests:digests.length,items:items.length},matches=source.counts&&Object.entries(counts).every(([key,count])=>source.counts[key]===count);
  if(source.complete===true&&source.counts&&!matches)throw new WorkbenchError(400,'Reader 声明的导出总数与实际业务包不一致。','reader_bundle_incomplete');
  const complete=source.complete===true&&source.scope==='database-business-export'&&!!matches;
  return {sourceId,source:{id:sourceId,scope:text(source.scope)||'provided-bundle',complete,exportedAt:timestamp(source.exportedAt,'exportedAt')},topics,digests,items,counts};
}
async function ensureMapping(){await ensureWorkbenchSchema();await query(`CREATE TABLE IF NOT EXISTS wb_reader_item_map(source_id TEXT NOT NULL,legacy_item_id TEXT NOT NULL,article_id TEXT NOT NULL,local_item_id INT REFERENCES digest_items(id) ON DELETE SET NULL,topic_slug TEXT NOT NULL,digest_date DATE NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),PRIMARY KEY(source_id,legacy_item_id))`);await query('CREATE INDEX IF NOT EXISTS idx_wb_reader_item_article ON wb_reader_item_map(article_id)');}
export function legacyReaderArticleId(item:{source_url?:unknown;title?:unknown},topicSlug:string,date:string){return 'reader-'+sha((text(item.source_url)||date+':'+topicSlug)+':'+text(item.title));}
export function readerArticleId(item:{source_url?:unknown;title?:unknown},topicSlug:string,date:string){const url=normalizedArticleURL(item.source_url);return url&&!articleLocatorURL(url)?'reader-'+sha(date+':'+topicSlug+':'+url+':'+text(item.title)):legacyReaderArticleId(item,topicSlug,date);}
const readerOrigin=(item:Row,sourceId:string):CollectionOrigin=>({type:'reader',sourceKey:sourceId,sourceId,itemKey:item.id+':'+item.slug+':'+item.date,topicSlug:item.slug,businessDate:item.date,legacyIdentity:readerArticleId(item,item.slug,item.date)});

/**
 * Import a readonly business export `{schemaVersion:1,source,topics,digests,items}`.
 * Original numeric IDs are mapped by slug/date; existing SQL rows and workbench
 * articles are preserved. A source is called complete only when the business DB
 * export explicitly provides matching table counts. Public 60-date bundles remain partial.
 */
export async function importReaderBundle(actor:Actor,input:unknown,options:{dryRun?:boolean}={}){
  requireOwner(actor);const bundle=normalize(input);await ensureMapping();
  const dates=[...new Set(bundle.digests.map(row=>row.digest_date as string))].sort();
  const report={dryRun:!!options.dryRun,source:bundle.source,counts:bundle.counts,coverage:{from:dates[0]||null,to:dates.at(-1)||null,dateCount:dates.length,statuses:[...new Set(bundle.digests.map(row=>row.status as string))]},created:{topics:0,digests:0,items:0,articles:0,mappings:0},preserved:{topics:0,digests:0,items:0,articles:0,mappings:0},mappings:[] as Mapping[],warnings:[] as string[],message:''};
  if(!bundle.source.complete)report.warnings.push('此来源未证明覆盖全部 Reader 历史；本次只导入所提供的业务包。');
  const topicLocal=new Map<string,number>(),digestLocal=new Map<string,number>(),itemLocal=new Map<string,number|null>();
  const topicNames=new Map(bundle.topics.map(topic=>[topic.slug,topic.name]));
  // Read first so dry run never inserts content or revives an archived topic.
  const existingTopics=(await query<Row>('SELECT * FROM topics')).rows,bySlug=new Map(existingTopics.map(row=>[row.slug,row]));
  const existingDigests=(await query<Row>('SELECT d.*,t.slug FROM digests d JOIN topics t ON t.id=d.topic_id')).rows,byDigest=new Map(existingDigests.map(row=>[digestIdentity(row.slug,dateText(row.digest_date)),row]));
  const existingMaps=(await query<Row>('SELECT * FROM wb_reader_item_map WHERE source_id=$1',[bundle.sourceId])).rows,mapByOld=new Map(existingMaps.map(row=>[row.legacy_item_id,row]));
  const sourceOrigins=new Map((await query<Row>("SELECT key,article_id,url,details->>'legacyIdentity' AS legacy_identity FROM wb_article_ingest_keys WHERE kind='origin' AND source_id=$1",[bundle.sourceId])).rows.map(row=>[row.key,row]));
  const mappedLinks=new Map((await query<Row>("SELECT id,data->>'url' AS url FROM wb_records WHERE kind='articles' AND id=ANY($1::text[])",[existingMaps.map(row=>row.article_id)])).rows.map(row=>[row.id,row.url]));
  const mappingMatches=(item:Row,previous:Row)=>{const expected=readerArticleId(item,item.slug,item.date),origin=sourceOrigins.get(collectionOriginKey(readerOrigin(item,bundle.sourceId))),locator=articleLocatorURL(item.source_url);return previous.topic_slug===item.slug&&dateText(previous.digest_date)===item.date&&(previous.article_id===expected||previous.article_id===legacyReaderArticleId(item,item.slug,item.date)||!!origin&&origin.article_id===previous.article_id&&(origin.legacy_identity===expected||!!locator&&origin.url===locator)||!!locator&&articleLocatorURL(mappedLinks.get(previous.article_id))===locator);};
  for(const item of bundle.items){const previous=mapByOld.get(item.id);if(previous&&!mappingMatches(item,previous))throw new WorkbenchError(409,'旧 Reader 条目 ID 已映射到不同内容，请核对来源包。','reader_mapping_conflict');}
  for(const topic of bundle.topics){const existing=bySlug.get(topic.slug);if(existing){report.preserved.topics++;topicLocal.set(topic.id,existing.id);}else report.created.topics++;}
  for(const digest of bundle.digests){const existing=byDigest.get(digestIdentity(digest.slug,digest.digest_date));if(existing){report.preserved.digests++;digestLocal.set(digest.id,existing.id);}else report.created.digests++;}
  // Import only missing digests and their complete item set. Existing daily editions
  // are treated as owner-controlled, including an intentionally empty edition.
  if(!options.dryRun)await withTransaction(async client=>{
    for(const topic of bundle.topics)if(!topicLocal.has(topic.id)){const result=await client.query('INSERT INTO topics(name,slug,description,query_hints,enabled,sort_order,created_at,deleted_at) VALUES($1,$2,$3,$4,$5,$6,COALESCE($7::timestamptz,NOW()),$8) ON CONFLICT(slug) DO NOTHING RETURNING id',[topic.name,topic.slug,topic.description,topic.query_hints,topic.enabled,topic.sort_order,topic.created_at,topic.deleted_at]);const id=result.rows[0]?.id??(await client.query('SELECT id FROM topics WHERE slug=$1',[topic.slug])).rows[0].id;topicLocal.set(topic.id,id);}
    for(const digest of bundle.digests)if(!digestLocal.has(digest.id)){const result=await client.query('INSERT INTO digests(topic_id,digest_date,headline,overview,status,generated_at,meta) VALUES($1,$2,$3,$4,$5,COALESCE($6::timestamptz,$2::date::timestamptz),$7::jsonb) ON CONFLICT(topic_id,digest_date) DO NOTHING RETURNING id',[topicLocal.get(digest.topic_id),digest.digest_date,digest.headline,digest.overview,digest.status,digest.generated_at,JSON.stringify(digest.meta)]);if(!result.rows.length){const existing=(await client.query('SELECT id FROM digests WHERE topic_id=$1 AND digest_date=$2',[topicLocal.get(digest.topic_id),digest.digest_date])).rows[0];digestLocal.set(digest.id,existing.id);byDigest.set(digestIdentity(digest.slug,digest.digest_date),existing);}else digestLocal.set(digest.id,result.rows[0].id);}
    for(const item of bundle.items)if(!byDigest.has(digestIdentity(item.slug,item.date))){const result=await client.query('INSERT INTO digest_items(digest_id,kind,item_group,title,summary,why_matters,source_url,author,published_at,engagement,score,original_excerpt,sort_order) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13) RETURNING id',[digestLocal.get(item.digest_id),item.kind,item.item_group,item.title,item.summary,item.why_matters,item.source_url,item.author,item.published_at,JSON.stringify(item.engagement),item.score,item.original_excerpt,item.sort_order]);itemLocal.set(item.id,result.rows[0].id);}
  });
  const allLocalItems=(await query<Row>('SELECT i.*,t.slug,d.digest_date FROM digest_items i JOIN digests d ON d.id=i.digest_id JOIN topics t ON t.id=d.topic_id')).rows;
  const localByIdentity=new Map(allLocalItems.map(row=>[JSON.stringify([row.slug,dateText(row.digest_date),row.source_url,row.title]),row.id]));
  for(const item of bundle.items){
    const previous=mapByOld.get(item.id),expected=readerArticleId(item,item.slug,item.date);
    if(previous&&!mappingMatches(item,previous))throw new WorkbenchError(409,'旧 Reader 条目 ID 已映射到不同内容，请核对来源包。','reader_mapping_conflict');
    const localId=itemLocal.get(item.id)??previous?.local_item_id??localByIdentity.get(JSON.stringify([item.slug,item.date,item.source_url,item.title]))??null;
    if(byDigest.has(digestIdentity(item.slug,item.date)))report.preserved.items++;else report.created.items++;
    itemLocal.set(item.id,localId);
    const mapping={legacyItemId:item.id,localItemId:localId,articleId:previous?.article_id||expected,topicSlug:item.slug,digestDate:item.date};report.mappings.push(mapping);
    if(previous)report.preserved.mappings++;else report.created.mappings++;
  }
  const unmatchedLocal=report.mappings.filter(mapping=>mapping.localItemId===null).length;if(unmatchedLocal)report.warnings.push(`${unmatchedLocal} 个来源条目没有本地数字锚点：预演中的新日报尚未分配 ID，或已有日报的 Owner 内容与来源不同；素材旧 ID 映射仍保留，已有日报不会被覆盖。`);
  const knownArticles=new Map((await query<Row>("SELECT id,data->>'url' AS url,deleted_at FROM wb_records WHERE kind='articles' ORDER BY created_at,id")).rows.map(row=>[row.id,row]));
  const byURL=new Map<string,string>();for(const row of knownArticles.values()){const url=articleLocatorURL(row.url);if(url&&!byURL.has(url))byURL.set(url,row.id);}
  const knownKeys=new Map((await query<Row>("SELECT key,article_id FROM wb_article_ingest_keys WHERE kind='identity' AND article_id IS NOT NULL")).rows.map(row=>[row.key,row.article_id as string]));
  if(!options.dryRun){await prepareArticleCollection(actor);report.created.mappings=0;report.preserved.mappings=0;}
  for(const [index,item]of bundle.items.entries()){
    const expected=readerArticleId(item,item.slug,item.date),previous=mapByOld.get(item.id),origin={...readerOrigin(item,bundle.sourceId),readingTopic:topicNames.get(item.slug)||item.slug},mapping=report.mappings[index];let hostname='';try{hostname=new URL(item.source_url).hostname;}catch{}
    const localId=itemLocal.get(item.id),localURL='/daily?topic='+encodeURIComponent(item.slug)+'&date='+item.date+(localId?'#item-'+localId:'');
    const data={title:item.title,url:item.source_url,source:item.author||hostname,sourceType:'reader',readingTopic:topicNames.get(item.slug)||item.slug,topicSlug:item.slug,summary:item.summary,content:item.original_excerpt||item.summary,whyMatters:item.why_matters,publishedAt:item.published_at,collectedAt:new Date().toISOString(),sourceDate:item.date,origin:'reader',legacyItemId:Number(item.id),readerSourceId:bundle.sourceId,legacyDigestId:Number(item.digest_id),digestId:digestLocal.get(item.digest_id),digestDate:item.date,readerItemId:localId,readerUrl:localURL,score:item.score,engagement:item.engagement,read:false,starred:false,later:false};
    if(options.dryRun){
      const url=articleLocatorURL(item.source_url),key=articleCollectionKey(data,origin),candidates=[previous?.article_id,sourceOrigins.get(collectionOriginKey(origin))?.article_id,knownKeys.get(key),url?byURL.get(url):undefined,expected],target=candidates.find(id=>id&&knownArticles.has(id));
      mapping.articleId=target||expected;if(target)report.preserved.articles++;else{report.created.articles++;knownArticles.set(expected,{id:expected,url:item.source_url});}knownKeys.set(key,mapping.articleId);if(url&&!byURL.has(url))byURL.set(url,mapping.articleId);continue;
    }
    const result=await withTransaction(async client=>{
      const collected=await ingestCollectedArticle(actor,data,origin,{client,prepared:true,preferredId:expected,preserveId:previous?.article_id});
      const before=(await client.query<Row>('SELECT article_id,local_item_id FROM wb_reader_item_map WHERE source_id=$1 AND legacy_item_id=$2 FOR UPDATE',[bundle.sourceId,item.id])).rows[0];
      const saved=await client.query('INSERT INTO wb_reader_item_map(source_id,legacy_item_id,article_id,local_item_id,topic_slug,digest_date) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(source_id,legacy_item_id) DO UPDATE SET local_item_id=EXCLUDED.local_item_id WHERE wb_reader_item_map.local_item_id IS NULL AND wb_reader_item_map.article_id=EXCLUDED.article_id RETURNING article_id',[bundle.sourceId,item.id,collected.articleId,localId,item.slug,item.date]);
      if(!saved.rows.length){const actual=(await client.query<Row>('SELECT article_id FROM wb_reader_item_map WHERE source_id=$1 AND legacy_item_id=$2',[bundle.sourceId,item.id])).rows[0];if(actual?.article_id!==collected.articleId)throw new WorkbenchError(409,'Reader映射在导入期间发生变化，原记录已保留。','reader_mapping_conflict');}
      return {...collected,mappingCreated:!before};
    });mapping.articleId=result.articleId;if(result.created)report.created.articles++;else report.preserved.articles++;if(result.mappingCreated)report.created.mappings++;else report.preserved.mappings++;
  }
  report.message=(options.dryRun?'预演：':'已导入：')+`${bundle.source.complete?'完整业务导出':'所提供范围'} ${bundle.counts.digests} 份日报、${bundle.counts.items} 个历史条目；新增 ${report.created.articles} 条素材，已有内容及阅读标记保留。`;
  return report;
}

/** Only applies positive legacy marks; absent IDs never clear current user state. */
export async function migrateReadingState(actor:Actor,input:{readIds?:unknown;starIds?:unknown;sourceId?:unknown}){
  requireOwner(actor);if(!input||typeof input!=='object'||Array.isArray(input))throw new WorkbenchError(400,'阅读状态需要 {readIds,starIds} 对象。','reader_state_invalid');await ensureMapping();const sourceId=text(input.sourceId)||READER_SOURCE;
  for(const key of ['readIds','starIds'] as const)if(input[key]!==undefined&&(!Array.isArray(input[key])||(input[key] as unknown[]).length>100000))throw new WorkbenchError(400,'阅读状态需要最多100000个旧数字 ID 的数组。','reader_state_invalid');
  const report={sourceId,read:{matched:[] as {id:string;articleId:string;localItemId:number|null;alreadySet:boolean}[],unmatched:[] as string[]},star:{matched:[] as {id:string;articleId:string;localItemId:number|null;alreadySet:boolean}[],unmatched:[] as string[]},updated:0,message:''};
  for(const [key,field]of [['readIds','read'],['starIds','starred']] as const){const values=input[key]??[];if(!Array.isArray(values)||values.length>100000)throw new WorkbenchError(400,'阅读状态需要最多100000个旧数字 ID 的数组。','reader_state_invalid');const target=key==='readIds'?report.read:report.star;
    const seen=new Set<string>();for(const raw of values){let id='';try{id=oldId(raw,key);}catch{target.unmatched.push(typeof raw==='string'?raw.slice(0,128):typeof raw==='number'?String(raw):'[无效ID类型]');continue;}if(seen.has(id))continue;seen.add(id);
      const mapped=(await query<{article_id:string;local_item_id:number|null}>('SELECT article_id,local_item_id FROM wb_reader_item_map WHERE source_id=$1 AND legacy_item_id=$2',[sourceId,id])).rows[0];if(!mapped){target.unmatched.push(id);continue;}
      let item;try{item=await getRecord('articles',mapped.article_id,actor);}catch(error){if(error instanceof WorkbenchError&&error.status===404){target.unmatched.push(id);continue;}throw error;}
      const alreadySet=item.data[field]===true;if(!alreadySet){try{await updateRecord('articles',item.id,{[field]:true},item.revision,actor);}catch(error){if(!(error instanceof WorkbenchError)||error.code!=='revision_conflict')throw error;item=await getRecord('articles',item.id,actor);if(item.data[field]!==true)await updateRecord('articles',item.id,{[field]:true},item.revision,actor);}report.updated++;}
      target.matched.push({id,articleId:item.id,localItemId:mapped.local_item_id,alreadySet});
    }
  }
  report.message=`已匹配 ${report.read.matched.length} 个已读、${report.star.matched.length} 个收藏；未匹配 ${report.read.unmatched.length+report.star.unmatched.length} 个旧 ID。未提供的标记保持现状。`;return report;
}
