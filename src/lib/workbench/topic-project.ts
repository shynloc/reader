import {z} from 'zod';
import {assertScope} from './auth';
import {WorkbenchError} from './errors';
import {createRecord,findTopicProject,getRecord,updateRecord} from './records';
import {buildTopicProjectContext} from './topic-brief';
import type {Actor,RecordKind,WBRecord} from './types';

const id=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/);
export const startTopicProjectSchema=z.object({topicId:id,revision:z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),markCreating:z.boolean().optional()}).strict();

/** Shared UI/MCP action. Reads the authoritative source records before creation. */
export async function startTopicProject(actor:Actor,input:unknown){
  for(const scope of ['topics:read','articles:read','projects:read','projects:write'])assertScope(actor,scope);
  const parsed=startTopicProjectSchema.safeParse(input);
  if(!parsed.success)throw new WorkbenchError(400,'选题、修订或请求标识无效。','invalid_topic_project');
  const {topicId,revision,markCreating=false}=parsed.data;
  if(markCreating)assertScope(actor,'topics:write');
  const topic=await getRecord('topics',topicId,actor);
  if(topic.revision!==revision)throw new WorkbenchError(409,'选题已变化，请重新读取后再开始创作。','revision_conflict',{currentRevision:topic.revision});
  const existing=await findTopicProject(topicId,revision,actor);
  if(existing)return {item:existing,reused:true,topicStatus:markCreating?'reused':'not_requested'};
  const raw=topic.data.articleIds;
  if(raw!==undefined&&(!Array.isArray(raw)||raw.length>100||raw.some(value=>!id.safeParse(value).success)))throw new WorkbenchError(400,'选题的关联素材无效，请先核对。','invalid_reference');
  const ids=[...new Set((raw||[]) as string[])],articles:WBRecord[]=[];
  for(const articleId of ids){
    try{articles.push(await getRecord('articles',articleId,actor));}
    catch(error){if(error instanceof WorkbenchError&&error.status===404)throw new WorkbenchError(409,'关联素材不存在或已移除，请先核对选题。','topic_material_missing',{articleId});throw error;}
  }
  const {context,contextSnapshot}=buildTopicProjectContext(topic,articles);
  const data={title:topic.data.title,topicId:topic.id,context,contextSnapshot,accountIds:topic.data.accountIds||[],articleIds:ids,status:'draft',body:''};
  const expectedReferences:Array<{id:string;kind:RecordKind;revision:number}>=[{id:topic.id,kind:'topics',revision:topic.revision},...articles.map(article=>({id:article.id,kind:'articles' as const,revision:article.revision}))];
  const guard={topicId,revision,reused:false};
  const item=await createRecord('projects',data,actor,{expectedReferences,topicProjectGuard:guard});
  let topicStatus:'not_requested'|'reused'|'preserved'|'updated'|'not_updated'='not_requested';
  if(markCreating){
    if(guard.reused)topicStatus='reused';
    else if(topic.data.status==='completed'||topic.data.status==='archived')topicStatus='preserved';
    else try{await updateRecord('topics',topic.id,{status:'creating',projectId:item.id},topic.revision,actor);topicStatus='updated';}catch{topicStatus='not_updated';}
  }
  return {item,reused:guard.reused,topicStatus};
}
