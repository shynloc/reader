import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {addCalendarDays,calendarDateAt,calendarRange,calendarTimeAt,calendarToday,isCalendarDate,isCalendarTimezone,shiftCalendarAnchor} from '../src/lib/workbench/calendar-dates';
import {buildCalendarEntries,calendarBusinessDays,calendarEntryMatches,ordinaryTaskData,parseWorkflowRule,publicationAuthorization,ruleTaskData,workflowRuleMatches,workflowSuggestions,type CalendarRecord,type CalendarStore} from '../src/lib/workbench/task-calendar';
import {createRecord,deleteRecord,getRecord,updateRecord} from '../src/lib/workbench/records';
import {query} from '../src/lib/db';
import type {Actor} from '../src/lib/workbench/types';

const row=(id:string,data:Record<string,any>,kind='tasks'):CalendarRecord=>({id,kind,data,revision:1,createdAt:'2026-10-28T00:00:00Z',updatedAt:'2026-10-28T01:00:00Z'});
const zone='Asia/Shanghai';
test('calendar dates use civil-date arithmetic across month, year and leap boundaries',()=>{
  assert.equal(isCalendarDate('2024-02-29'),true);for(const date of ['2026-02-29','2026-02-30','2026-13-01','2026-1-01','0000-01-01','not-a-date'])assert.equal(isCalendarDate(date),false);
  assert.equal(addCalendarDays('2024-02-28',1),'2024-02-29');assert.equal(addCalendarDays('2026-12-31',1),'2027-01-01');assert.equal(addCalendarDays('2026-03-01',-1),'2026-02-28');
  assert.equal(shiftCalendarAnchor('2024-01-31','month',1),'2024-02-29');assert.equal(shiftCalendarAnchor('2026-01-31','month',1),'2026-02-28');assert.equal(shiftCalendarAnchor('2026-03-31','month',-1),'2026-02-28');assert.equal(shiftCalendarAnchor('2026-12-31','month',1),'2027-01-31');assert.equal(shiftCalendarAnchor('2026-12-28','week',1),'2027-01-04');
  assert.throws(()=>addCalendarDays('2026-02-30',1));assert.throws(()=>shiftCalendarAnchor('2026-01-01','day',1.5));
});
test('Monday week and complete month grids cover every day exactly once',()=>{
  const week=calendarRange('2027-01-01','week');assert.equal(week.from,'2026-12-28');assert.equal(week.to,'2027-01-03');assert.equal(week.days.length,7);
  for(const [anchor,size]of [['2021-02-19',28],['2026-09-01',35],['2026-11-30',42]] as const){const range=calendarRange(anchor,'month');assert.equal(range.days.length,size);assert.equal(new Set(range.days).size,size);assert.equal(new Date(range.from+'T12:00:00Z').getUTCDay(),1);assert.equal(new Date(range.to+'T12:00:00Z').getUTCDay(),0);assert.ok(range.days.includes(anchor));}
  assert.deepEqual(calendarRange('2026-10-28','day'),{from:'2026-10-28',to:'2026-10-28',days:['2026-10-28']});
});
test('absolute instants cross account dates and DST without using the computer timezone',()=>{
  assert.equal(calendarDateAt('2026-01-01T00:30:00Z','America/Los_Angeles'),'2025-12-31');assert.equal(calendarDateAt('2026-01-01T00:30:00Z','Asia/Shanghai'),'2026-01-01');
  assert.equal(calendarTimeAt('2026-03-08T06:59:00Z','America/New_York'),'01:59');assert.equal(calendarTimeAt('2026-03-08T07:00:00Z','America/New_York'),'03:00');
  assert.equal(calendarTimeAt('2026-11-01T05:30:00Z','America/New_York'),'01:30');assert.equal(calendarTimeAt('2026-11-01T06:30:00Z','America/New_York'),'01:30');assert.equal(calendarDateAt('2026-11-01T06:30:00Z','America/New_York'),'2026-11-01');
  assert.equal(calendarToday('America/Los_Angeles',new Date('2026-01-01T01:00:00Z')),'2025-12-31');for(const value of ['2026-10-28','2026-10-28T08:30','2026-02-30T08:00:00Z','wrong',undefined])assert.equal(calendarDateAt(value,zone),null);
  assert.equal(isCalendarTimezone('Asia/Shanghai'),true);assert.equal(isCalendarTimezone('not/a-zone'),false);assert.throws(()=>calendarDateAt(new Date(),'not/a-zone'));
});
test('source and edit timestamps never become a content plan',()=>{
  const store:CalendarStore={topics:[row('topic',{title:'Unplanned',sourceDate:'2026-10-28',publishedAt:'2026-10-28T01:00:00Z',status:'selected'},'topics')],projects:[row('project',{title:'Working draft',status:'draft'},'projects')],tasks:[row('health',{title:'Health report',type:'agent-run',businessDate:'2026-10-28'})]};
  const entries=buildCalendarEntries(store,zone);assert.equal(entries.length,2);assert.equal(entries[0].date,null);assert.equal(entries[1].date,null);assert.equal(entries.every(entry=>entry.authorization==='内容计划 · 未授权发布'),true);
});
test('publication authorization labels distinguish trusted publishing, drafts, restored and manual records',()=>{
  const trusted={type:'publish',_publicationTrusted:true,executionAuthorized:true};
  assert.equal(publicationAuthorization(row('publish',{...trusted,action:'publish'})),'已授权发布');assert.equal(publicationAuthorization(row('draft',{...trusted,action:'draft'})),'已授权保存草稿');assert.equal(publicationAuthorization(row('manual',{...trusted,action:'manual'})),'人工发布待办');assert.equal(publicationAuthorization(row('restored',{...trusted,action:'publish',executionDisabled:true})),'执行已禁用');assert.equal(publicationAuthorization(row('untrusted',{type:'publish',action:'publish',status:'scheduled'})),'未获执行授权');
});
test('publication actual date uses explicit evidence, not completion time or the old schedule',()=>{
  const store:CalendarStore={accounts:[row('account',{name:'LA account',timezone:'America/Los_Angeles'},'accounts')],projects:[row('project',{title:'Project',topicId:'topic'},'projects')],variants:[row('variant',{projectId:'project'},'variants')],tasks:[row('scheduled',{type:'publish',title:'Scheduled',accountId:'account',variantId:'variant',scheduledAt:'2026-01-01T00:30:00Z',status:'scheduled',action:'publish',_publicationTrusted:true,executionAuthorized:true}),row('actual',{type:'publish',title:'Actual',accountId:'account',status:'published',scheduledAt:'2026-01-01T00:30:00Z',publishedAt:'2026-01-02T02:30:00Z'}),row('unknown',{type:'publish',title:'Unknown time',status:'published',finishedAt:'2026-10-28T00:00:00Z'}),row('manual',{type:'publish',title:'Manual actual date',status:'published',businessDate:'2026-10-27',verificationSource:'manual'})]};
  const entries=buildCalendarEntries(store,'America/Los_Angeles'),scheduled=entries.find(entry=>entry.record.id==='scheduled')!,actual=entries.find(entry=>entry.record.id==='actual')!;
  assert.equal(scheduled.date,'2025-12-31');assert.equal(scheduled.time,'16:30');assert.equal(scheduled.projectId,'project');assert.equal(scheduled.topicId,'topic');assert.equal(scheduled.authorization,'已授权发布');assert.equal(actual.date,'2026-01-01');assert.equal(actual.dateMeaning,'实际发布时间');assert.equal(entries.find(entry=>entry.record.id==='unknown')?.date,null);assert.equal(entries.find(entry=>entry.record.id==='manual')?.date,'2026-10-27');assert.equal(entries.every(entry=>!entry.editable),true);
});
test('date-only plans retain their business dates while legacy absolute deadlines convert',()=>{
  const store={accounts:[row('account',{timezone:'America/Los_Angeles'},'accounts')],tasks:[row('civil',{title:'Civil date',businessDate:'2026-01-01',timezone:'America/Los_Angeles',accountIds:['account']}),row('deadline',{title:'Absolute deadline',dueAt:'2026-01-01T01:00:00Z'}),row('cleared',{title:'Explicitly cleared date',businessDate:null,dueAt:'2026-01-01T01:00:00Z'})]};
  const entries=buildCalendarEntries(store,'America/Los_Angeles');assert.equal(entries.find(entry=>entry.record.id==='civil')?.date,'2026-01-01');assert.equal(entries.find(entry=>entry.record.id==='deadline')?.date,'2025-12-31');assert.equal(entries.find(entry=>entry.record.id==='cleared')?.date,null);
});
test('interval rules use an anchor across months, leap days and DST; historical parity is not reinterpreted',()=>{
  assert.equal(parseWorkflowRule({mode:'parity',action:'Old rule'}),null);assert.equal(parseWorkflowRule({mode:'daily',weekdays:[0,1,2,3,4,5,6]}),null);
  const rule=parseWorkflowRule({version:1,mode:'interval',intervalDays:2,anchorDate:'2026-01-31',action:'Produce one draft'})!;assert.ok(rule);assert.equal(workflowRuleMatches(rule,'2026-02-02'),true);assert.equal(workflowRuleMatches(rule,'2026-02-01'),false);assert.equal(workflowRuleMatches(rule,'2026-01-29'),false);
  const dst={...rule,anchorDate:'2026-03-07'};assert.equal(workflowRuleMatches(dst,'2026-03-09'),true);assert.equal(workflowRuleMatches(dst,'2026-03-08'),false);const leap={...rule,anchorDate:'2024-02-28'};assert.equal(workflowRuleMatches(leap,'2024-03-01'),true);
  assert.equal(parseWorkflowRule({...rule,intervalDays:0}),null);assert.equal(parseWorkflowRule({...rule,intervalDays:1.2}),null);assert.equal(parseWorkflowRule({...rule,intervalDays:'2'}),null);assert.equal(parseWorkflowRule({version:1,mode:'weekdays',weekdays:[8,1]}),null);const weekdays=parseWorkflowRule({version:1,mode:'weekdays',weekdays:[1,5]})!;assert.equal(workflowRuleMatches(weekdays,'2026-10-26'),true);assert.equal(workflowRuleMatches(weekdays,'2026-10-27'),false);
});
test('frequency suggestions are explicit, unsaved and suppressed once their ordinary task exists',()=>{
  const account=row('account',{name:'Fixture account',enabled:true,calendarEnabled:true,timezone:zone,schedulingRule:{version:1,mode:'daily',action:'Prepare a content draft'}},'accounts'),store={accounts:[account],tasks:[] as CalendarRecord[]},snapshot=JSON.stringify(store);
  const suggested=workflowSuggestions(store,['2026-10-28','2026-10-29']);assert.equal(suggested.length,2);assert.equal(suggested[0].authorization,'尚未创建任务');assert.equal(JSON.stringify(store),snapshot);const task=ruleTaskData(suggested[0]);assert.equal(task.type,'operation');assert.equal('executionAuthorized' in task,false);assert.equal(task.status,'pending');assert.equal(task.businessDate,'2026-10-28');
  store.tasks.push(row('saved',task));assert.equal(workflowSuggestions(store,['2026-10-28','2026-10-29']).length,1);account.data.calendarEnabled=false;assert.equal(workflowSuggestions(store,['2026-10-29']).length,0);assert.equal(buildCalendarEntries(store,zone).length,1);
});
test('ordinary forms validate references and can never create or edit executable publications',()=>{
  const store={accounts:[row('account',{name:'Account'},'accounts')],topics:[row('topic',{title:'Topic'},'topics')],projects:[row('project',{title:'Project',topicId:'topic'},'projects')]},input={title:'Plan task',type:'topic-plan',status:'pending',businessDate:'2026-10-28',timezone:zone,accountIds:['account'],topicId:'topic'};
  const data=ordinaryTaskData(input,store);assert.equal(data.type,'topic-plan');assert.equal(data.topicId,'topic');assert.equal(data.done,false);assert.equal(data.origin,'manual');assert.equal('executionAuthorized' in data,false);assert.equal('_publicationTrusted' in data,false);
  assert.throws(()=>ordinaryTaskData({...input,type:'publish'},store),/普通运营/);assert.throws(()=>ordinaryTaskData(input,store,row('publish',{type:'publish'})),/专用/);assert.throws(()=>ordinaryTaskData({...input,businessDate:'2026-02-30'},store));assert.throws(()=>ordinaryTaskData({...input,accountIds:['missing']},store));assert.throws(()=>ordinaryTaskData({...input,topicId:'missing'},store));assert.throws(()=>ordinaryTaskData({...input,timezone:'invalid'},store));assert.throws(()=>ordinaryTaskData({...input,status:'published'},store));
});
test('calendar filtering follows real status, references and text',()=>{
  const entries=buildCalendarEntries({tasks:[row('a',{title:'Completed operation',status:'completed',businessDate:'2026-10-28',accountId:'account'}),row('b',{title:'Pending operation',status:'pending',businessDate:'2026-10-28',notes:'Topic evidence'})]},zone);
  assert.equal(entries.filter(entry=>calendarEntryMatches(entry,{includeDone:false})).length,1);assert.equal(entries.filter(entry=>calendarEntryMatches(entry,{accountId:'account'})).length,1);assert.equal(entries.filter(entry=>calendarEntryMatches(entry,{query:'EVIDENCE'})).length,1);assert.equal(entries.filter(entry=>calendarEntryMatches(entry,{status:'published'})).length,0);assert.equal(calendarBusinessDays('2026-12-30','2027-01-02').length,4);assert.throws(()=>calendarBusinessDays('2026-01-01','2027-01-03'));
});
test('linked topic and project plans remain editable tasks and replace duplicate undated placeholders',()=>{
  const store={topics:[row('topic',{title:'Topic native',status:'selected'},'topics')],projects:[row('project',{title:'Project native',topicId:'topic'},'projects')],tasks:[row('plan',{title:'Project planning task',type:'project-plan',projectId:'project',topicId:'topic',businessDate:'2026-10-28',status:'pending'})]};const entries=buildCalendarEntries(store,zone);assert.equal(entries.length,1);assert.equal(entries[0].kind,'project');assert.equal(entries[0].editable,true);assert.equal(entries[0].projectId,'project');assert.equal(entries[0].topicId,'topic');assert.equal(calendarEntryMatches(entries[0],{kind:'project'}),true);
});

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-calendar-test-'));
const owner:Actor={id:'calendar-test-owner',name:'Calendar fixture owner',type:'owner',scopes:['*']};
after(async()=>{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;});
test('ordinary calendar tasks persist, complete, reject stale revisions and soft-delete through shared services',async()=>{
  const store:CalendarStore={},data=ordinaryTaskData({title:'Actual isolated task fixture',type:'operation',status:'pending',businessDate:'2026-10-28',timezone:zone,notes:'Operational work'},store);
  const created=await createRecord('tasks',data,owner,{idempotencyKey:'calendar-fixture-stable-key'});assert.equal(created.revision,1);assert.equal((await getRecord('tasks',created.id,owner)).data.businessDate,'2026-10-28');
  const completed=await updateRecord('tasks',created.id,{status:'completed',done:true},created.revision,owner);assert.equal(completed.data.done,true);assert.equal(completed.revision,2);await assert.rejects(()=>updateRecord('tasks',created.id,{title:'Overwrite stale edit'},created.revision,owner),(error:any)=>error.code==='revision_conflict');assert.equal((await getRecord('tasks',created.id,owner)).data.title,data.title);
  const reopened=await updateRecord('tasks',created.id,{status:'pending',done:false,businessDate:null},completed.revision,owner);assert.equal(buildCalendarEntries({tasks:[reopened]},zone)[0].date,null);await assert.rejects(()=>deleteRecord('tasks',created.id,created.revision,owner),(error:any)=>error.code==='revision_conflict');await deleteRecord('tasks',created.id,reopened.revision,owner);await assert.rejects(()=>getRecord('tasks',created.id,owner),(error:any)=>error.status===404);assert.ok((await query('SELECT deleted_at FROM wb_records WHERE id=$1',[created.id])).rows[0].deleted_at);
});
