import {query,withTransaction} from '../db';
import {isValidDate} from '../dates';
import {WorkbenchError} from './errors';

export const READING_BUSINESS_TIMEZONE='Asia/Shanghai';
export type CollectionReason='due'|'no_ready_history'|'interval_not_due'|'already_ready_today'|'paused'|'archived'|'manual_force';
export type CollectionPlanEntry={id:number;name:string;slug:string;query_hints:string;enabled:boolean;collection_interval_days:number;date:string;eligible:boolean;forced:boolean;lastReadyDate:string|null;nextEligibleDate:string|null;reason:CollectionReason;invalidReadyCount:number};
type Theme={enabled:boolean;deleted_at?:Date|string|null;collection_interval_days:number};
type Row=Theme&{id:number;name:string;slug:string;query_hints:string;last_ready_date:string|null;invalid_ready_count:string};
const globalState=globalThis as unknown as {wbReadingFrequencySchema?:Promise<void>};
export async function ensureReadingThemeFrequencySchema(){
  if(!globalState.wbReadingFrequencySchema)globalState.wbReadingFrequencySchema=withTransaction(async client=>{
    await client.query('LOCK TABLE topics IN SHARE UPDATE EXCLUSIVE MODE');
    await client.query('ALTER TABLE topics ADD COLUMN IF NOT EXISTS collection_interval_days INTEGER NOT NULL DEFAULT 1 CHECK(collection_interval_days BETWEEN 1 AND 365)');
  }).catch(error=>{globalState.wbReadingFrequencySchema=undefined;if((error as {code?:string}).code==='42P01')throw new WorkbenchError(503,'阅读主题原表尚未迁移，不能生成采集计划。','collection_plan_unavailable');throw error;});return globalState.wbReadingFrequencySchema;
}
export function readingBusinessDate(now=new Date()){
  if(!Number.isFinite(now.getTime()))throw new WorkbenchError(400,'业务日期无效。','invalid_collection_date');
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:READING_BUSINESS_TIMEZONE,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now),part=(type:string)=>parts.find(item=>item.type===type)!.value;return part('year')+'-'+part('month')+'-'+part('day');
}
function businessDate(input:unknown){const value=input===undefined?readingBusinessDate():input;if(typeof value!=='string'||!isValidDate(value)||value>'9998-12-31')throw new WorkbenchError(400,'请提供有效的 YYYY-MM-DD 上海业务日期。','invalid_collection_date');return value;}
/** Date-only calendar arithmetic: completion time and elapsed hours never decide eligibility. */
export function readingThemeDue(theme:Theme,lastReadyDate:string|null,date:string,force=false){
  businessDate(date);if(!Number.isInteger(theme.collection_interval_days)||theme.collection_interval_days<1||theme.collection_interval_days>365)throw new WorkbenchError(400,'主题采集间隔必须是1至365个业务日。','invalid_collection_interval');
  const last=lastReadyDate&&isValidDate(lastReadyDate)&&lastReadyDate<=date?lastReadyDate:null,next=last?new Date(Date.parse(last+'T00:00:00Z')+theme.collection_interval_days*86400000).toISOString().slice(0,10):date;
  if(theme.deleted_at)return {date,eligible:false,forced:false,lastReadyDate:last,nextEligibleDate:null,reason:'archived' as const};
  if(!theme.enabled)return {date,eligible:false,forced:false,lastReadyDate:last,nextEligibleDate:null,reason:'paused' as const};
  const reason:CollectionReason=force?'manual_force':!last?'no_ready_history':last===date?'already_ready_today':date>=next?'due':'interval_not_due';
  return {date,eligible:force||!last||date>=next,forced:force,lastReadyDate:last,nextEligibleDate:next,reason};
}
/** Public enabled plan by default; Owner settings may include paused rows without re-enabling them. */
export async function getReadingCollectionPlan(options:{date?:unknown;force?:boolean;topic?:unknown;includeInactive?:boolean}={}){
  const date=businessDate(options.date);if(options.topic!==undefined&&(typeof options.topic!=='string'||options.topic.length>80||!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(options.topic)))throw new WorkbenchError(400,'阅读主题链接标识无效。','invalid_reading_theme_slug');
  await ensureReadingThemeFrequencySchema();let rows:Row[];
  try{rows=(await query<Row>(`SELECT t.id,t.name,t.slug,t.query_hints,t.enabled,t.deleted_at,t.collection_interval_days,
    (SELECT MAX(d.digest_date)::text FROM digests d WHERE d.topic_id=t.id AND d.status='ready' AND d.digest_date BETWEEN '0100-01-01'::date AND $1::date AND EXISTS(SELECT 1 FROM digest_items i WHERE i.digest_id=d.id AND BTRIM(i.title)<>'')) AS last_ready_date,
    (SELECT COUNT(*)::text FROM digests d WHERE d.topic_id=t.id AND d.status='ready' AND (d.digest_date>$1::date OR d.digest_date<'0100-01-01'::date OR NOT EXISTS(SELECT 1 FROM digest_items i WHERE i.digest_id=d.id AND BTRIM(i.title)<>''))) AS invalid_ready_count
    FROM topics t WHERE t.deleted_at IS NULL AND ($2::boolean OR t.enabled=TRUE) AND ($3::text IS NULL OR t.slug=$3) ORDER BY t.sort_order,t.id`,[date,options.includeInactive===true,options.topic||null])).rows;}catch(error){if(['42P01','42703'].includes((error as {code?:string}).code||''))throw new WorkbenchError(503,'日报历史或条目表尚未就绪，不能推断采集到期状态。','collection_plan_unavailable');throw error;}
  if(options.topic&&rows.length===0)throw new WorkbenchError(404,'启用的阅读主题不存在。','reading_theme_not_found');
  const topics:CollectionPlanEntry[]=rows.map(row=>({id:row.id,name:row.name,slug:row.slug,query_hints:row.query_hints,enabled:row.enabled,collection_interval_days:row.collection_interval_days,...readingThemeDue(row,row.last_ready_date,date,options.force===true),invalidReadyCount:Number(row.invalid_ready_count)}));
  return {date,timezone:READING_BUSINESS_TIMEZONE,force:options.force===true,topics};
}
