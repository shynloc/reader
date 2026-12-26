import {calendarDateAt,calendarTimeAt,isCalendarDate,isCalendarTimezone} from './calendar-dates';
import {isLegacyXObservationDueAt} from './task-calendar';

type Data=Record<string,unknown>;
export type MetricDateInfo={kind:'business'|'observation'|'missing'|'invalid';source:'asOf'|'date'|'sourceDate'|'observedAt'|null;value:string|null;date:string|null;sortTime:number;observedAt:string|null;label:string};
type DatedValue={value:string;date:string;instant:number|null};
const object=(value:unknown):value is Data=>!!value&&typeof value==='object'&&!Array.isArray(value);
const present=(value:unknown)=>value!==undefined&&value!==null&&value!=='';

/** No machine-local date parsing and no fallback to import/update/current time. */
function datedValue(value:unknown,allowCivilClock=false):DatedValue|null{
  if(typeof value!=='string')return null;const raw=value.trim();
  if(isCalendarDate(raw))return {value:raw,date:raw,instant:null};
  const civil=allowCivilClock?/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?: CST)?$/.exec(raw):null;
  const iso=/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/i.exec(raw),match=civil||iso;
  if(!match||!isCalendarDate(match[1])||Number(match[2])>23||Number(match[3])>59||Number(match[4]||0)>59)return null;
  if(civil)return {value:raw,date:match[1],instant:null};
  const instant=Date.parse(raw);return Number.isFinite(instant)?{value:raw,date:match[1],instant}:null;
}

/** asOf/date/sourceDate represent business dates. observedAt is a labelled last resort only. */
export function metricDateInfo(input:unknown):MetricDateInfo{
  const data=object(input)?input:{},observation=datedValue(data.observedAt),observedAt=observation?.value||null;
  for(const source of ['asOf','date','sourceDate'] as const){
    if(!present(data[source])||typeof data[source]==='string'&&!data[source].trim())continue;
    const result=datedValue(data[source],true);
    if(!result)return {kind:'invalid',source,value:typeof data[source]==='string'?data[source]:null,date:null,sortTime:Number.NEGATIVE_INFINITY,observedAt,label:'业务日期无效'};
    // A business date is a civil day even when its source also supplies a clock/offset.
    return {kind:'business',source,value:result.value,date:result.date,sortTime:Date.parse(result.date+'T00:00:00Z'),observedAt,label:'业务日期'};
  }
  if(observation)return {kind:'observation',source:'observedAt',value:observation.value,date:observation.date,sortTime:observation.instant??Date.parse(observation.date+'T00:00:00Z'),observedAt,label:observation.instant===null?'观测日期回退（未提供业务日）':'观测时间回退（未提供业务日）'};
  if(present(data.observedAt)&&!(typeof data.observedAt==='string'&&!data.observedAt.trim()))return {kind:'invalid',source:'observedAt',value:typeof data.observedAt==='string'?data.observedAt:null,date:null,sortTime:Number.NEGATIVE_INFINITY,observedAt:null,label:'观测时间无效'};
  return {kind:'missing',source:null,value:null,date:null,sortTime:Number.NEGATIVE_INFINITY,observedAt:null,label:'业务日期与观测时间未提供'};
}
export function metricDateSortTime(data:unknown):number{return metricDateInfo(data).sortTime;}
export function metricDateLabel(data:unknown):string{const info=metricDateInfo(data);return info.kind==='business'?info.date!:info.kind==='observation'?info.value+' · 仅观测回退':info.label;}
export function compareMetricRecords(a:{id:string;data:Data},b:{id:string;data:Data}):number{
  const left=metricDateSortTime(a.data),right=metricDateSortTime(b.data);return left===right?a.id.localeCompare(b.id):left<right?-1:1;
}

/** Import validation keeps observation-only rows honest: it never manufactures asOf. */
export function metricImportDates(data:Data):{patch:Data;info:MetricDateInfo;error:string|null}{
  const info=metricDateInfo(data);
  if(info.kind==='missing'||info.kind==='invalid')return {patch:{},info,error:info.kind==='missing'?'缺少有效业务日期或原始观测时间；不会使用上传时间补齐':info.label+'，请核对 YYYY-MM-DD 或带时区的 ISO 日期时间'};
  return {patch:info.kind==='business'?{asOf:info.value}:{},info,error:null};
}

export type DashboardTaskDate={kind:'business'|'instant'|'missing'|'invalid';date:string|null;time:string|null;sortKey:string|null;label:string;display:string};
/** Planned civil days stay civil; only actual instants are converted into the explicit zone. */
export function dashboardTaskDate(task:{id:string;data:Record<string,any>},zone='Asia/Shanghai'):DashboardTaskDate{
  const data=task.data,missing:DashboardTaskDate={kind:'missing',date:null,time:null,sortKey:null,label:'尚未安排',display:'未排期'};
  const civil=(value:string,label='计划业务日'):DashboardTaskDate=>({kind:'business',date:value,time:null,sortKey:value+'T00:00',label,display:label+' '+value});
  const instant=(value:unknown,label:string):DashboardTaskDate|null=>{
    if(!isCalendarTimezone(zone))return present(value)?{kind:'invalid',date:null,time:null,sortKey:null,label:'计划时区无效',display:'计划时区无效，需核对'}:null;
    const date=calendarDateAt(value,zone);if(!date)return null;const time=calendarTimeAt(value,zone);
    return {kind:'instant',date,time,sortKey:date+'T'+(time||'00:00'),label,display:label+' '+date+(time?' '+time:'')+' · '+zone};
  };
  if(data.type==='publish'){
    if(data.status==='published'&&isCalendarDate(data.businessDate))return civil(data.businessDate,'实际发布业务日');
    if(data.status==='published'){const published=instant(data.publishedAt,'实际发布时间');if(published)return published;}
    return instant(data.scheduledAt,'执行排期')||missing;
  }
  if(Object.prototype.hasOwnProperty.call(data,'businessDate'))return isCalendarDate(data.businessDate)?civil(data.businessDate):present(data.businessDate)?{...missing,kind:'invalid',label:'计划业务日无效',display:'计划业务日无效，需核对'}:missing;
  for(const field of ['plannedDate','planDate','targetDate','dueDate'])if(isCalendarDate(data[field]))return civil(data[field]);
  for(const field of ['plannedAt','dueAt','scheduledAt']){
    if(field==='dueAt'&&isLegacyXObservationDueAt(task))continue;
    const date=instant(data[field],field==='dueAt'?'待办截止时刻':'计划时刻');if(date)return date;
  }
  return missing;
}
