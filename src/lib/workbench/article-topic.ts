import {z} from 'zod';
import {assertScope} from './auth';
import {WorkbenchError} from './errors';
import {createRecord,findArticleTopic,getRecord} from './records';
import type {Actor} from './types';

const id=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/);
export const articleTopicSchema=z.object({articleId:id,revision:z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)}).strict();

/** Create or reuse the one-click default topic using the current server record. */
export async function startArticleTopic(actor:Actor,input:unknown){
  for(const scope of ['articles:read','topics:read','topics:write'])assertScope(actor,scope);
  const parsed=articleTopicSchema.safeParse(input);
  if(!parsed.success)throw new WorkbenchError(400,'素材或修订无效。','invalid_article_topic');
  const {articleId,revision}=parsed.data,article=await getRecord('articles',articleId,actor);
  if(article.revision!==revision)throw new WorkbenchError(409,'素材已变化，请刷新后重新核对。','revision_conflict',{currentRevision:article.revision});
  const existing=await findArticleTopic(articleId,revision,actor);
  if(existing)return {item:existing,reused:true};
  const a=article.data;
  const truncatedFields:string[]=[],unsupportedFields:string[]=[];
  const bounded=(key:string,limit:number,omitOversize=false)=>{
    const value=a[key];if(value===undefined||value===null||value==='')return '';
    if(typeof value!=='string'){unsupportedFields.push(key);return '';}
    const chars=Array.from(value);if(chars.length<=limit)return value;
    truncatedFields.push(key);return omitOversize?'':chars.slice(0,limit).join('');
  };
  const summary=bounded('summary',20000),source=bounded('source',2000),url=bounded('url',8192,true),publishedAt=bounded('publishedAt',128,true);
  const data={title:a.title,angle:'',audience:'',priority:'normal',accountIds:[],source:url||source,articleIds:[articleId],status:'pending',origin:'reading',sourceDate:publishedAt||null,
    sourceSnapshot:{articleId,articleRevision:revision,title:a.title,summary,source,url,publishedAt:publishedAt||null,truncatedFields,unsupportedFields}};
  const guard={articleId,revision,reused:false};
  const item=await createRecord('topics',data,actor,{articleTopicGuard:guard});
  return {item,reused:guard.reused};
}
