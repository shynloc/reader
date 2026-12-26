import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {query,withTransaction} from '../db';
import {requireOwner} from './auth';
import {WorkbenchError} from './errors';
import {ensureWorkbenchSchema} from './schema';
import {ensureReadingThemeFrequencySchema,getReadingCollectionPlan,type CollectionPlanEntry} from './collection-plan';
import type {Actor,RecordData} from './types';

export type ReadingTheme={id:number;name:string;slug:string;description:string;query_hints:string;enabled:boolean;collection_interval_days:number;sort_order:number;created_at:string;deleted_at:string|null;collection?:CollectionPlanEntry};
type ThemeRow=Omit<ReadingTheme,'created_at'|'deleted_at'>&{created_at:Date|string;deleted_at:Date|string|null};
const present=(row:ThemeRow):ReadingTheme=>({...row,created_at:row.created_at instanceof Date?row.created_at.toISOString():row.created_at,deleted_at:row.deleted_at instanceof Date?row.deleted_at.toISOString():row.deleted_at});
function validId(value:string|number){const id=typeof value==='string'&&/^\d+$/.test(value)?Number(value):value;if(typeof id!=='number'||!Number.isSafeInteger(id)||id<1||id>2_147_483_647)throw new WorkbenchError(400,'阅读主题标识无效。','invalid_reading_theme_id');return id;}
function input(body:RecordData,current?:ReadingTheme){
  if(!body||typeof body!=='object'||Array.isArray(body))throw new WorkbenchError(400,'阅读主题配置必须为对象。','invalid_reading_theme');
  const field=(key:'name'|'slug'|'description'|'query_hints',max:number)=>{
    const value=body[key]===undefined?current?.[key]||'':body[key];
    if(typeof value!=='string'||value.length>max)throw new WorkbenchError(400,'阅读主题的 '+key+' 字段无效。','invalid_reading_theme');return value.trim();
  };
  const name=field('name',160),slug=field('slug',80),description=field('description',5000),query_hints=field('query_hints',10000);
  if(!name)throw new WorkbenchError(400,'请填写阅读主题名称。','reading_theme_name_required');
  if(!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug))throw new WorkbenchError(400,'链接标识只支持小写英文字母、数字和中间连字符。','invalid_reading_theme_slug');
  if(current&&slug!==current.slug)throw new WorkbenchError(409,'链接标识建立后保持不变，以保留历史日报和订阅地址。','reading_theme_slug_immutable');
  const enabled=body.enabled===undefined?current?.enabled??true:body.enabled;
  if(typeof enabled!=='boolean')throw new WorkbenchError(400,'启用状态必须为布尔值。','invalid_reading_theme_enabled');
  const order=body.sort_order===undefined?current?.sort_order??0:body.sort_order;
  if(typeof order!=='number'||!Number.isInteger(order)||Math.abs(order)>100000)throw new WorkbenchError(400,'排序需要为 -100000 至 100000 的整数。','invalid_reading_theme_order');
  const interval=body.collection_interval_days===undefined?current?.collection_interval_days??1:body.collection_interval_days;
  if(typeof interval!=='number'||!Number.isInteger(interval)||interval<1||interval>365)throw new WorkbenchError(400,'采集间隔需要1至365个业务日。','invalid_collection_interval');
  return {name,slug,description,query_hints,enabled,sort_order:order,collection_interval_days:interval};
}
async function event(client:PoolClient,actor:Actor,action:string,row:ReadingTheme){await client.query('INSERT INTO wb_audit(id,actor_id,actor_type,actor_name,action,resource_kind,resource_id,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)',[randomUUID(),actor.id,actor.type,actor.name,action,'reading-themes',String(row.id),JSON.stringify({slug:row.slug,name:row.name,enabled:row.enabled,collection_interval_days:row.collection_interval_days})]);}

/** Reader's original topics table: this is deliberately separate from wb_records(kind=topics). */
export async function listReadingThemes(actor:Actor):Promise<ReadingTheme[]>{
  requireOwner(actor);await ensureReadingThemeFrequencySchema();const result=await query<ThemeRow>('SELECT * FROM topics WHERE deleted_at IS NULL ORDER BY sort_order,id'),plan=await getReadingCollectionPlan({includeInactive:true});return result.rows.map(row=>({...present(row),collection:plan.topics.find(item=>item.id===row.id)}));
}
export async function createReadingTheme(actor:Actor,body:RecordData):Promise<ReadingTheme>{
  requireOwner(actor);const data=input(body);await ensureWorkbenchSchema();await ensureReadingThemeFrequencySchema();
  try{return await withTransaction(async client=>{
    const result=await client.query<ThemeRow>('INSERT INTO topics(name,slug,description,query_hints,enabled,sort_order,collection_interval_days) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *',[data.name,data.slug,data.description,data.query_hints,data.enabled,data.sort_order,data.collection_interval_days]);
    const item=present(result.rows[0]);await event(client,actor,'reading_theme.created',item);return item;
  });}catch(error){if((error as {code?:string}).code==='23505')throw new WorkbenchError(409,'这个链接标识已被现有或历史主题使用，请选择其他标识。','reading_theme_slug_exists');throw error;}
}
export async function updateReadingTheme(actor:Actor,value:string|number,body:RecordData):Promise<ReadingTheme>{
  requireOwner(actor);const id=validId(value);await ensureWorkbenchSchema();await ensureReadingThemeFrequencySchema();
  return withTransaction(async client=>{
    const old=await client.query<ThemeRow>('SELECT * FROM topics WHERE id=$1 AND deleted_at IS NULL FOR UPDATE',[id]);
    if(!old.rows[0])throw new WorkbenchError(404,'阅读主题不存在或已经归档。','reading_theme_not_found');
    const data=input(body,present(old.rows[0]));
    const result=await client.query<ThemeRow>('UPDATE topics SET name=$2,description=$3,query_hints=$4,enabled=$5,sort_order=$6,collection_interval_days=$7 WHERE id=$1 AND deleted_at IS NULL RETURNING *',[id,data.name,data.description,data.query_hints,data.enabled,data.sort_order,data.collection_interval_days]);
    const item=present(result.rows[0]);await event(client,actor,'reading_theme.updated',item);return item;
  });
}
export async function archiveReadingTheme(actor:Actor,value:string|number):Promise<ReadingTheme>{
  requireOwner(actor);const id=validId(value);await ensureWorkbenchSchema();await ensureReadingThemeFrequencySchema();
  return withTransaction(async client=>{
    const result=await client.query<ThemeRow>('UPDATE topics SET deleted_at=NOW(),enabled=FALSE WHERE id=$1 AND deleted_at IS NULL RETURNING *',[id]);
    if(!result.rows[0])throw new WorkbenchError(404,'阅读主题不存在或已经归档。','reading_theme_not_found');
    const item=present(result.rows[0]);await event(client,actor,'reading_theme.archived',item);return item;
  });
}
