import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {extractLegacyRecords,repairLegacyActionDates} from '../src/lib/workbench/import-legacy';
import {createRecord,deleteRecord,getRecord,updateRecord} from '../src/lib/workbench/records';
import {query} from '../src/lib/db';
import {buildCalendarEntries,isLegacyXObservationDueAt,legacyXActionOriginalMigrationNote,type CalendarRecord} from '../src/lib/workbench/task-calendar';
import type {Actor,WBRecord} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','legacy-dates-test-'));
const owner:Actor={id:'legacy-date-owner',name:'Legacy date fixture Owner',type:'owner',scopes:['*']};
const oldDue='2026-10-09T12:05:00+08:00',sourceDate='2026-10-09 12:05 CST',futureDue='2026-11-05T10:00:00+08:00';
const row=(id:string,data:Record<string,unknown>,revision=1):CalendarRecord=>({id,kind:'tasks',revision,data,createdAt:'2026-10-28T00:00:00Z',updatedAt:'2026-10-28T00:00:00Z'});
const recipe=(number=1)=>({title:'Historical action',accountId:'legacy-studio-account-x',origin:'legacy-x',legacyId:'w1009-'+number,externalId:'legacy-x-action-w1009-'+number,sourceDate,historical:true,dueAt:oldDue,source:'https://legacy.example.invalid/x-workbench.html',migrationNote:legacyXActionOriginalMigrationNote,status:'pending',done:false});
after(async()=>{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;});

test('source snapshot update time remains an observation, never an invented action deadline',async()=>{
  const extracted=await extractLegacyRecords(),actions=extracted.filter(item=>item.kind==='tasks');assert.equal(actions.length,7);
  for(const item of actions){assert.equal(item.data.sourceDate,sourceDate);assert.equal(item.data.observedAt,oldDue);assert.equal(item.data.dueAt,null);assert.match(String(item.data.migrationNote),/未提供行动截止日期/);}
  const entries=buildCalendarEntries({tasks:actions.map(item=>row(item.externalId,{...item.data,externalId:item.externalId}))},'Asia/Shanghai');
  assert.equal(entries.length,7);assert.ok(entries.every(entry=>entry.date===null&&entry.dateMeaning==='尚未安排'));
  const observationOnly=row('manual-observation',{title:'Observation only',sourceDate,observedAt:oldDue,createdAt:oldDue});assert.equal(buildCalendarEntries({tasks:[observationOnly]},'Asia/Shanghai')[0].date,null);
});

test('calendar reads ignore the known old observation recipe but preserve explicit user planning',()=>{
  const old=row('legacy-x-action-w1009-1',recipe());assert.equal(isLegacyXObservationDueAt(old),true);
  assert.equal(buildCalendarEntries({tasks:[old]},'Asia/Shanghai')[0].date,null);
  const titleEdited=row(old.id,{...old.data,title:'Owner edited title and checkbox',done:true,status:'completed'},2);assert.equal(buildCalendarEntries({tasks:[titleEdited]},'Asia/Shanghai')[0].date,null);
  const replanned=row(old.id,{...old.data,dueAt:futureDue},2);assert.equal(buildCalendarEntries({tasks:[replanned]},'Asia/Shanghai')[0].date,'2026-11-05');
  const business=row(old.id,{...old.data,businessDate:'2026-11-06'},2);assert.equal(buildCalendarEntries({tasks:[business]},'Asia/Shanghai')[0].date,'2026-11-06');
  const deliberateSameDay=row(old.id,{...old.data,businessDate:'2026-10-09'},2);assert.equal(buildCalendarEntries({tasks:[deliberateSameDay]},'Asia/Shanghai')[0].date,'2026-10-09');
  const cleared=row(old.id,{...old.data,businessDate:null},2);assert.equal(buildCalendarEntries({tasks:[cleared]},'Asia/Shanghai')[0].date,null);
  const scheduled=row(old.id,{...old.data,scheduledAt:futureDue},2);assert.equal(buildCalendarEntries({tasks:[scheduled]},'Asia/Shanghai')[0].date,'2026-11-05');
  const ordinary=row('unrelated-task',{title:'Actual ordinary deadline',dueAt:oldDue});assert.equal(buildCalendarEntries({tasks:[ordinary]},'Asia/Shanghai')[0].date,'2026-10-09');
});

test('Owner repair is conservative, previewable and preserves exact history and Owner changes',async t=>{
  const records:WBRecord[]=[];let before:WBRecord[]=[];
  await t.test('only Owner may scan or repair known action records',async()=>{
    await assert.rejects(repairLegacyActionDates({...owner,type:'agent'},{dryRun:false}),(error:any)=>error.status===403&&error.code==='owner_required');
    await createRecord('accounts',{name:'Legacy X fixture',platform:'x'},owner,{id:'legacy-studio-account-x'});
    for(let number=1;number<=7;number++){
      const data:Record<string,unknown>=recipe(number);
      if(number===2){data.done=true;data.status='completed';data.observedAt='2026-10-10T08:00:00+08:00';}
      if(number===5)data.businessDate='2026-11-06';
      if(number===6)data.migrationNote='User supplied migration description';
      if(number===7)data.dueAt=null;
      records.push(await createRecord('tasks',data,owner,{id:'legacy-x-action-w1009-'+number}));
    }
    records[2]=await updateRecord('tasks',records[2].id,{title:'Owner modified title',done:true,status:'completed'},1,owner);
    records[3]=await updateRecord('tasks',records[3].id,{dueAt:futureDue},1,owner);
    await createRecord('tasks',{...recipe(8),externalId:'legacy-x-action-w1009-8'},owner,{id:'legacy-x-action-w1009-8'});
    before=await Promise.all(records.map(item=>getRecord('tasks',item.id,owner)));
  });
  await t.test('preview reports actual eligible, suspicious and preserved counts without writing',async()=>{
    const auditBefore=Number((await query<{count:string}>('SELECT COUNT(*)::text AS count FROM wb_audit')).rows[0].count);
    const report=await repairLegacyActionDates(owner);
    assert.equal(report.dryRun,true);assert.equal(report.scanned,7);assert.equal(report.found,7);assert.equal(report.eligible,2);assert.equal(report.wouldRepair,2);assert.equal(report.repaired,0);assert.equal(report.suspicious,2);assert.equal(report.skipped,3);assert.equal(report.missing,0);assert.equal(report.failed,0);
    assert.deepEqual(await Promise.all(records.map(item=>getRecord('tasks',item.id,owner))),before);
    assert.equal(Number((await query<{count:string}>('SELECT COUNT(*)::text AS count FROM wb_audit')).rows[0].count),auditBefore);
    assert.equal(report.items.find(item=>item.id===records[2].id)?.reason,'edited-revision-preserved');
  });
  await t.test('apply clears only eligible v1 deadlines and appends traceable correction without resetting content or checks',async()=>{
    const report=await repairLegacyActionDates(owner,{dryRun:false});assert.equal(report.repaired,2);assert.equal(report.suspicious,2);assert.equal(report.failed,0);
    for(const index of [0,1]){const current=await getRecord('tasks',records[index].id,owner);assert.equal(current.revision,2);assert.equal(current.data.dueAt,null);assert.equal(current.data.sourceDate,sourceDate);assert.equal(current.data.title,before[index].data.title);assert.equal(current.data.done,before[index].data.done);assert.equal(current.data.status,before[index].data.status);assert.match(String(current.data.migrationNote),/日期修正/);assert.equal((current.data.legacyDateCorrection as any).previousDueAt,oldDue);}
    assert.equal((await getRecord('tasks',records[0].id,owner)).data.observedAt,oldDue);
    assert.equal((await getRecord('tasks',records[1].id,owner)).data.observedAt,'2026-10-10T08:00:00+08:00');
    for(const index of [2,3,4,5,6])assert.deepEqual(await getRecord('tasks',records[index].id,owner),before[index]);
    const history=await query<{data:Record<string,unknown>}>('SELECT data FROM wb_record_versions WHERE record_id=$1 AND revision=1',[records[0].id]);assert.equal(history.rows[0].data.dueAt,oldDue);
    assert.equal((await getRecord('tasks','legacy-x-action-w1009-8',owner)).data.dueAt,oldDue);
  });
  await t.test('repeat runs are idempotent and missing records are counted rather than guessed',async()=>{
    const again=await repairLegacyActionDates(owner,{dryRun:false});assert.equal(again.repaired,0);assert.equal(again.eligible,0);assert.equal(again.suspicious,2);assert.equal(again.skipped,5);
    await deleteRecord('tasks',records[6].id,records[6].revision,owner);const missing=await repairLegacyActionDates(owner,{dryRun:true});assert.equal(missing.scanned,7);assert.equal(missing.found,6);assert.equal(missing.missing,1);assert.equal(missing.wouldRepair,0);assert.equal(missing.suspicious,2);
  });
});
