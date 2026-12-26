export type CalendarView='day'|'week'|'month';
const iso=(date:Date)=>date.toISOString().slice(0,10);
export function isCalendarDate(value:unknown):value is string{
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||value.startsWith('0000-'))return false;
  const date=new Date(value+'T12:00:00Z');return Number.isFinite(date.valueOf())&&iso(date)===value;
}
export function isCalendarTimezone(value:unknown):value is string{if(typeof value!=='string'||!value)return false;try{new Intl.DateTimeFormat('en-US',{timeZone:value}).format(0);return true;}catch{return false;}}
function anchorDate(date:string){if(!isCalendarDate(date))throw new Error('请选择有效的业务日期。');return new Date(date+'T12:00:00Z');}
function timezone(value:string){if(!isCalendarTimezone(value))throw new Error('请选择有效的 IANA 时区。');return value;}
export function addCalendarDays(date:string,days:number){const value=anchorDate(date);if(!Number.isInteger(days)||Math.abs(days)>366000)throw new Error('日期偏移超出支持范围。');value.setUTCDate(value.getUTCDate()+days);const result=iso(value);if(!isCalendarDate(result))throw new Error('日期超出支持范围。');return result;}
export function shiftCalendarAnchor(date:string,view:CalendarView,delta:number){
  const value=anchorDate(date);if(!Number.isInteger(delta)||Math.abs(delta)>12000)throw new Error('日历偏移无效。');if(view!=='month')return addCalendarDays(date,delta*(view==='week'?7:1));
  const day=value.getUTCDate();value.setUTCDate(1);value.setUTCMonth(value.getUTCMonth()+delta);const next=new Date(value);next.setUTCMonth(next.getUTCMonth()+1);next.setUTCDate(0);value.setUTCDate(Math.min(day,next.getUTCDate()));const result=iso(value);if(!isCalendarDate(result))throw new Error('日期超出支持范围。');return result;
}
export function calendarRange(anchor:string,view:CalendarView):{from:string;to:string;days:string[]}{
  const value=anchorDate(anchor);let from=anchor,to=anchor;
  if(view==='week'){from=addCalendarDays(anchor,-((value.getUTCDay()+6)%7));to=addCalendarDays(from,6);}
  if(view==='month'){const first=anchor.slice(0,7)+'-01',next=shiftCalendarAnchor(first,'month',1),last=addCalendarDays(next,-1);from=addCalendarDays(first,-((anchorDate(first).getUTCDay()+6)%7));to=addCalendarDays(last,6-((anchorDate(last).getUTCDay()+6)%7));}
  const days:string[]=[];for(let day=from;day<=to;){days.push(day);if(day===to)break;day=addCalendarDays(day,1);}return {from,to,days};
}
function instant(value:unknown){
  if(value instanceof Date)return Number.isFinite(value.valueOf())?value:null;
  if(typeof value==='number')return Number.isFinite(value)&&Number.isFinite(new Date(value).valueOf())?new Date(value):null;
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)||!isCalendarDate(value.slice(0,10)))return null;
  const result=new Date(value);return Number.isFinite(result.valueOf())?result:null;
}
export function calendarDateAt(value:unknown,zone:string):string|null{timezone(zone);const date=instant(value);if(!date)return null;const parts=new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(date),get=(type:string)=>parts.find(part=>part.type===type)?.value;const result=`${get('year')?.padStart(4,'0')}-${get('month')}-${get('day')}`;return isCalendarDate(result)?result:null;}
export function calendarTimeAt(value:unknown,zone:string):string|null{timezone(zone);const date=instant(value);if(!date)return null;return new Intl.DateTimeFormat('en-GB',{timeZone:zone,hourCycle:'h23',hour:'2-digit',minute:'2-digit'}).format(date);}
export function calendarToday(zone:string,now=new Date()){const date=calendarDateAt(now,zone);if(!date)throw new Error('当前日期无效。');return date;}
