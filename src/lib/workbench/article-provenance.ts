import {query} from '../db';
import {assertScope} from './auth';
import type {Actor,RecordData} from './types';
import type {ArticleCollectionSource} from './article-sources-shared';

/** A read projection, not an expansion of source-config or article write permissions. */
export async function projectArticleSources<T extends {id:string;kind:string;data:RecordData}>(items:T[],actor:Actor):Promise<Array<T&{collectionOrigins?:ArticleCollectionSource[]}>>{
  const articles=items.filter(item=>item.kind==='articles');if(!articles.length)return items;
  assertScope(actor,'articles:read');
  const rows=(await query<{article_id:string;type:string;source_id:string;name:string;reading_topic:string;topic_slug:string;business_date:string}>(`SELECT DISTINCT article_id,details->>'type' AS type,source_id,details->>'name' AS name,details->>'readingTopic' AS reading_topic,details->>'topicSlug' AS topic_slug,details->>'businessDate' AS business_date FROM wb_article_ingest_keys WHERE kind='origin' AND article_id=ANY($1::text[]) ORDER BY article_id,type,source_id,business_date`,[articles.map(item=>item.id)])).rows;
  const byArticle=new Map<string,ArticleCollectionSource[]>();
  for(const row of rows){
    if(!['rss','reader','agent','search','owner'].includes(row.type))continue;
    const source:ArticleCollectionSource={type:row.type as ArticleCollectionSource['type']};
    if(row.type==='rss'&&/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/.test(row.source_id))source.sourceId=row.source_id;
    if(row.name)source.name=row.name.slice(0,300);if(row.reading_topic)source.readingTopic=row.reading_topic.slice(0,300);if(row.topic_slug)source.topicSlug=row.topic_slug.slice(0,80);if(/^\d{4}-\d{2}-\d{2}$/.test(row.business_date||''))source.businessDate=row.business_date;
    const list=byArticle.get(row.article_id)||[];list.push(source);byArticle.set(row.article_id,list);
  }
  return items.map(item=>item.kind==='articles'?{...item,collectionOrigins:byArticle.get(item.id)||[]}:item);
}
