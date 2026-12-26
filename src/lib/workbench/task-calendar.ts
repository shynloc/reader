import {addCalendarDays,calendarDateAt,calendarTimeAt,isCalendarDate,isCalendarTimezone} from './calendar-dates';
export type CalendarRecord={id:string;kind?:string;data:Record<string,any>;revision:number;createdAt:string;updatedAt:string};
export type CalendarStore=Record<string,CalendarRecord[]>;
export type CalendarKind='topic'|'project'|'task'|'publication'|'suggestion';
export type CalendarEntry={id:string;kind:CalendarKind;record:CalendarRecord;title:string;date:string|null;time:string|null;dateMeaning:string;timezone:string;timezoneExplicit:boolean;accountIds:string[];topicId:string;projectId:string;variantId:string;status:string;statusLabel:string;authorization:string;done:boolean;editable:boolean;warnings:string[]};
export type WorkflowRule={version:1;mode:'manual'|'daily'|'weekdays'|'interval';weekdays:number[];intervalDays:number;anchorDate:string;action:string};
const text=(value:unknown)=>typeof value==='string'?value:'';
const IDs=(value:unknown):string[]=>Array.isArray(value)?[...new Set(value.filter((id):id is string=>typeof id==='string'&&!!id))]:[];
export const calendarStatusLabels:Record<string,string>={pending:'待处理',in_progress:'进行中',running:'执行中',completed:'已完成',done:'已完成',cancelled:'已取消',scheduled:'已排期',queued:'等待执行',published:'已发布',submitted:'已提交待核验',uncertain:'结果待核验',partial:'部分完成',failed:'失败',manual:'人工发布待办',draft:'草稿',selected:'已选定',creating:'创作中',archived:'暂存',planned:'计划'};
const done=(status:string)=>['completed','done','cancelled','published','archived'].includes(status);
export function publicationAuthorization(task:CalendarRecord){if(task.data.type!=='publish')return '内容计划';if(task.data.action==='manual'||task.data.verificationSource==='manual')return task.data.status==='published'?'人工回填结果':'人工发布待办';if(task.data.executionDisabled===true)return '执行已禁用';if(task.data._publicationTrusted!==true||task.data.executionAuthorized!==true)return '未获执行授权';return task.data.action==='publish'?'已授权发布':task.data.action==='draft'?'已授权保存草稿':'未获执行授权';}
export const legacyXActionRecordIds=Object.freeze(Array.from({length:7},(_,index)=>'legacy-x-action-w1009-'+(index+1)));
export const legacyXActionOriginalMigrationNote='历史工作台行动；若没有浏览器覆盖值则使用原始JSON默认勾选状态。';
export const legacyXActionScheduleFields=Object.freeze(['businessDate','plannedDate','planDate','targetDate','dueDate','plannedAt','scheduledAt','scheduleLocalTime','scheduleTimezone','scheduledFor','deadline','deadlineAt','publicationDate','publishedAt']);
/** The old importer copied the source observation time into dueAt; it is not a deadline. */
export function isLegacyXObservationDueAt(row:Pick<CalendarRecord,'id'|'data'>){
  const value=row.data;if(!legacyXActionRecordIds.includes(row.id)||value.externalId!==row.id||value.legacyId!==row.id.slice('legacy-x-action-'.length)||value.origin!=='legacy-x'||value.historical!==true||value.accountId!=='legacy-studio-account-x'||value.source!=='https://legacy.example.invalid/x-workbench.html'||value.migrationNote!==legacyXActionOriginalMigrationNote||typeof value.sourceDate!=='string')return false;
  const match=/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})(?::(\d{2}))? CST$/.exec(value.sourceDate),expected=match?`${match[1]}T${match[2]}:${match[3]||'00'}+08:00`:isCalendarDate(value.sourceDate)?value.sourceDate+'T00:00:00+08:00':null;
  return !!expected&&!!calendarDateAt(expected,'Asia/Shanghai')&&value.dueAt===expected;
}
function entryDate(row:CalendarRecord,kind:CalendarKind,zone:string){
  const value=row.data;
  if(kind==='publication'){
    if(value.status==='published'&&isCalendarDate(value.businessDate))return {date:value.businessDate,time:null,dateMeaning:'实际发布业务日'};
    if(value.status==='published'&&calendarDateAt(value.publishedAt,zone))return {date:calendarDateAt(value.publishedAt,zone),time:calendarTimeAt(value.publishedAt,zone),dateMeaning:'实际发布时间'};
    if(calendarDateAt(value.scheduledAt,zone))return {date:calendarDateAt(value.scheduledAt,zone),time:calendarTimeAt(value.scheduledAt,zone),dateMeaning:value.status==='published'?'原排期 · 实际时间未提供':'执行排期'};
    return {date:null,time:null,dateMeaning:value.status==='published'?'实际发布时间未提供':'未提供执行时刻'};
  }
  if(row.kind==='tasks'&&Object.prototype.hasOwnProperty.call(value,'businessDate'))return {date:isCalendarDate(value.businessDate)?value.businessDate:null,time:null,dateMeaning:isCalendarDate(value.businessDate)?'计划业务日':'尚未安排'};
  for(const key of ['businessDate','plannedDate','planDate','targetDate','dueDate'])if(isCalendarDate(value[key]))return {date:value[key],time:null,dateMeaning:'计划业务日'};
  for(const key of ['plannedAt','dueAt','scheduledAt'])if(!(key==='dueAt'&&isLegacyXObservationDueAt(row))&&calendarDateAt(value[key],zone))return {date:calendarDateAt(value[key],zone),time:calendarTimeAt(value[key],zone),dateMeaning:kind==='task'?'待办截止时刻':'计划时刻'};
  return {date:null,time:null,dateMeaning:'尚未安排'};
}
export function buildCalendarEntries(store:CalendarStore,zone:string):CalendarEntry[]{
  if(!isCalendarTimezone(zone))throw new Error('日历时区无效。');const accounts=new Map((store.accounts||[]).map(row=>[row.id,row])),projects=new Map((store.projects||[]).map(row=>[row.id,row])),variants=new Map((store.variants||[]).map(row=>[row.id,row]));
  const result:CalendarEntry[]=[];
  for(const [key,kind]of [['topics','topic'],['projects','project'],['tasks','task']] as const)for(const row of store[key]||[]){
    if(row.data.status==='archived'||row.data.type==='agent-run')continue;
    const actual:CalendarKind=key==='tasks'?row.data.type==='publish'?'publication':row.data.type==='topic-plan'?'topic':row.data.type==='project-plan'?'project':'task':kind,variant=variants.get(text(row.data.variantId)),projectId=key==='projects'?row.id:text(row.data.projectId)||text(variant?.data.projectId),project=projects.get(projectId),topicId=key==='topics'?row.id:text(row.data.topicId)||text(project?.data.topicId);
    const accountIds=IDs([text(row.data.accountId),...IDs(row.data.accountIds),...(actual==='publication'?[]:IDs(project?.data.accountIds))]),configuredZone=text(row.data.timezone)||text(accounts.get(accountIds[0])?.data.timezone),entryZone=isCalendarTimezone(configuredZone)?configuredZone:zone,warnings:string[]=[];
    if(configuredZone&&!isCalendarTimezone(configuredZone))warnings.push('保存的账号或任务时区无效，绝对时刻按日历时区展示。');
    const status=text(row.data.status)||(row.data.done===true?'completed':'pending');
    result.push({id:actual+':'+row.id,kind:actual,record:row,title:text(row.data.title)||text(variant?.data.title)||'未命名内容',...entryDate(row,actual,zone),timezone:entryZone,timezoneExplicit:!!configuredZone&&isCalendarTimezone(configuredZone),accountIds,topicId,projectId,variantId:text(row.data.variantId),status,statusLabel:calendarStatusLabels[status]||status,authorization:actual==='publication'?publicationAuthorization(row):'内容计划 · 未授权发布',done:done(status),editable:key==='tasks'&&actual!=='publication',warnings});
  }
  const planned=result.filter(entry=>entry.record.kind==='tasks'&&entry.date&&!entry.done);
  return result.filter(entry=>entry.date||!['topics','projects'].includes(entry.record.kind||'')||!planned.some(task=>entry.record.kind==='topics'?task.topicId===entry.record.id:task.projectId===entry.record.id)).sort((a,b)=>(a.date||'9999').localeCompare(b.date||'9999')||(a.time||'').localeCompare(b.time||'')||a.title.localeCompare(b.title,'zh-CN'));
}
export function parseWorkflowRule(value:unknown):WorkflowRule|null{
  if(!value||typeof value!=='object'||Array.isArray(value))return null;const row=value as Record<string,unknown>;
  if(row.version!==1||!['manual','daily','weekdays','interval'].includes(text(row.mode)))return null;
  const weekdays=Array.isArray(row.weekdays)?[...new Set(row.weekdays.filter((day):day is number=>typeof day==='number'&&Number.isInteger(day)&&day>=0&&day<=6))]:[];
  const intervalDays=typeof row.intervalDays==='number'?row.intervalDays:2,anchorDate=text(row.anchorDate),mode=text(row.mode) as WorkflowRule['mode'];
  if(mode==='weekdays'&&(!weekdays.length||!Array.isArray(row.weekdays)||row.weekdays.some(day=>typeof day!=='number'||!Number.isInteger(day)||day<0||day>6))||mode==='interval'&&(typeof row.intervalDays!=='number'||!Number.isInteger(intervalDays)||intervalDays<1||intervalDays>366||!isCalendarDate(anchorDate)))return null;
  return {version:1,mode,weekdays,intervalDays,anchorDate,action:text(row.action).trim().slice(0,300)};
}
export function workflowRuleMatches(rule:WorkflowRule,date:string){
  if(!isCalendarDate(date)||rule.mode==='manual')return false;if(rule.mode==='daily')return true;if(rule.mode==='weekdays')return rule.weekdays.includes(new Date(date+'T12:00:00Z').getUTCDay());
  const difference=Math.round((Date.parse(date+'T12:00:00Z')-Date.parse(rule.anchorDate+'T12:00:00Z'))/86400000);return difference>=0&&difference%rule.intervalDays===0;
}
export function workflowSuggestions(store:CalendarStore,days:string[]):CalendarEntry[]{
  const result:CalendarEntry[]=[];
  for(const account of store.accounts||[]){const rule=parseWorkflowRule(account.data.schedulingRule),zone=text(account.data.timezone);if(account.data.enabled===false||account.data.calendarEnabled!==true||!rule||!isCalendarTimezone(zone))continue;
    for(const date of days){if(!workflowRuleMatches(rule,date)||(store.tasks||[]).some(row=>row.data.type!=='publish'&&row.data.origin==='calendar-rule'&&row.data.ruleAccountId===account.id&&row.data.businessDate===date))continue;
      result.push({id:'suggestion:'+account.id+':'+date,kind:'suggestion',record:account,title:rule.action||`${text(account.data.name)||'账号'} · 内容运营`,date,time:null,dateMeaning:'账号频率建议',timezone:zone,timezoneExplicit:true,accountIds:[account.id],topicId:'',projectId:'',variantId:'',status:'planned',statusLabel:'规则建议',authorization:'尚未创建任务',done:false,editable:false,warnings:[]});
    }
  }
  return result;
}
export function ruleTaskData(entry:CalendarEntry){if(entry.kind!=='suggestion'||!entry.date||!isCalendarDate(entry.date)||!isCalendarTimezone(entry.timezone))throw new Error('请选择有效的账号频率建议。');return {title:entry.title,type:'operation',status:'pending',priority:'normal',businessDate:entry.date,timezone:entry.timezone,accountId:entry.record.id,accountIds:[entry.record.id],origin:'calendar-rule',ruleAccountId:entry.record.id,ruleDate:entry.date,ruleVersion:1,notes:'根据账号频率创建的内容运营待办；尚未授权自动发布。'};}
export function ordinaryTaskData(input:Record<string,unknown>,store:CalendarStore,existing?:CalendarRecord){
  if(existing?.data.type==='publish')throw new Error('发布任务只能通过发布专用操作修改。');const title=text(input.title).trim(),type=text(input.type)||'operation',status=text(input.status)||'pending',businessDate=text(input.businessDate),zone=text(input.timezone),accountIds=IDs(input.accountIds),topicId=text(input.topicId),projectId=text(input.projectId);
  if(!title||title.length>1000)throw new Error('请填写1至1000字的任务标题。');if(!['operation','topic-plan','project-plan'].includes(type))throw new Error('请选择普通运营任务、选题计划或项目计划。');if(!['pending','in_progress','completed','cancelled'].includes(status))throw new Error('请选择有效的普通任务状态。');if(businessDate&&!isCalendarDate(businessDate))throw new Error('业务日期无效。');if(!isCalendarTimezone(zone))throw new Error('任务需要有效的 IANA 业务时区。');
  if(accountIds.some(id=>!(store.accounts||[]).some(account=>account.id===id)))throw new Error('关联账号已不存在，请重新选择。');if(topicId&&!(store.topics||[]).some(topic=>topic.id===topicId)||type==='topic-plan'&&!topicId)throw new Error('请选择有效的关联选题。');if(projectId&&!(store.projects||[]).some(project=>project.id===projectId)||type==='project-plan'&&!projectId)throw new Error('请选择有效的关联创作项目。');
  const project=(store.projects||[]).find(row=>row.id===projectId);if(topicId&&project?.data.topicId&&topicId!==project.data.topicId)throw new Error('关联项目与选题不一致，请重新选择。');
  const priority=text(input.priority)||'normal';if(!['low','normal','high'].includes(priority))throw new Error('任务优先级无效。');if(text(input.notes).length>20000)throw new Error('任务备注最多20000字。');
  return {title,type,status,businessDate:businessDate||null,timezone:zone,accountIds,accountId:accountIds[0]||null,topicId:topicId||null,projectId:projectId||null,notes:text(input.notes),priority,done:status==='completed',...(existing?{}:{origin:'manual'}),...(status==='completed'?{completedAt:existing?.data.status==='completed'?existing.data.completedAt||null:new Date().toISOString()}:{completedAt:null})};
}
export function calendarEntryMatches(entry:CalendarEntry,filters:{accountId?:string;kind?:string;status?:string;query?:string;includeDone?:boolean}){return (!filters.accountId||entry.accountIds.includes(filters.accountId))&&(!filters.kind||entry.kind===filters.kind)&&(!filters.status||entry.status===filters.status)&&(filters.includeDone!==false||!entry.done)&&(!filters.query||[entry.title,entry.record.data.notes,entry.record.data.note,entry.statusLabel].some(value=>text(value).toLocaleLowerCase().includes(filters.query!.toLocaleLowerCase())));}
export function calendarBusinessDays(from:string,to:string){if(!isCalendarDate(from)||!isCalendarDate(to)||to<from)throw new Error('业务日期范围无效。');const rows:string[]=[];for(let date=from;date<=to;){if(rows.length>=366)throw new Error('一次最多查看366个业务日。');rows.push(date);if(date===to)break;date=addCalendarDays(date,1);}return rows;}
