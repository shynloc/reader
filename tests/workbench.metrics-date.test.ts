import {test} from 'node:test';
import assert from 'node:assert/strict';
import {compareMetricRecords,dashboardTaskDate,metricDateInfo,metricDateLabel,metricDateSortTime,metricImportDates} from '../src/lib/workbench/metrics-date';
import {legacyXActionOriginalMigrationNote} from '../src/lib/workbench/task-calendar';

test('an old screenshot uploaded in a new year remains ordered by its original business day',()=>{
  const old={id:'old-image-uploaded-today',data:{asOf:'2025-12-31',observedAt:'2026-01-08T10:00:00Z',origin:'screenshot-confirmed',values:{views:'24.6K'},metricPrecision:{views:'approximate'}}};
  const recent={id:'recent-business-data',data:{asOf:'2026-01-02',observedAt:'2026-01-02T10:00:00Z',values:{views:0}}},missing={id:'missing-time',data:{createdAt:'2027-01-01T00:00:00Z',updatedAt:'2027-01-02T00:00:00Z'}};
  const copy=structuredClone(old);assert.deepEqual([recent,old,missing].sort(compareMetricRecords).map(row=>row.id),['missing-time','old-image-uploaded-today','recent-business-data']);
  const latest=[old,missing,recent].filter(row=>Number.isFinite(metricDateSortTime(row.data))).sort((a,b)=>compareMetricRecords(b,a))[0];assert.equal(latest.id,recent.id);
  const info=metricDateInfo(old.data);assert.equal(info.kind,'business');assert.equal(info.date,'2025-12-31');assert.equal(info.observedAt,'2026-01-08T10:00:00Z');assert.deepEqual(old,copy);assert.equal(old.data.values.views,'24.6K');
});
test('business fields use asOf, date, sourceDate priority without changing their civil day',()=>{
  const fields={asOf:'2025-12-31',date:'2026-01-01',sourceDate:'2026-01-02',observedAt:'2026-01-09T00:00:00Z'};
  assert.equal(metricDateInfo(fields).source,'asOf');assert.equal(metricDateInfo({...fields,asOf:null}).source,'date');assert.equal(metricDateInfo({...fields,asOf:'',date:null}).source,'sourceDate');
  const offset=metricDateInfo({asOf:'2025-12-31T23:30:00-08:00',observedAt:'2026-01-09T00:00:00Z'});assert.equal(offset.date,'2025-12-31');assert.ok(offset.sortTime<metricDateSortTime({asOf:'2026-01-01'}));
  const legacy=metricDateInfo({sourceDate:'2026-10-09 12:05 CST'});assert.equal(legacy.kind,'business');assert.equal(legacy.date,'2026-10-09');
  const localClock=metricDateInfo({asOf:'2026-10-09T23:15:00'});assert.equal(localClock.date,'2026-10-09');
});
test('observation-only fallback stays explicitly labelled and never invents asOf',()=>{
  const original={observedAt:'2026-01-08T23:00:00-08:00',values:{views:0}},dates=metricImportDates(original);
  assert.equal(dates.info.kind,'observation');assert.equal(dates.info.value,original.observedAt);assert.equal(dates.error,null);assert.deepEqual(dates.patch,{});assert.equal(Object.hasOwn({...original,...dates.patch},'asOf'),false);assert.match(dates.info.label,/未提供业务日/);assert.match(metricDateLabel(original),/观测回退/);
  assert.equal(metricDateInfo({observedAt:'2026-01-08'}).label,'观测日期回退（未提供业务日）');
});
test('import normalization preserves true business source and separate recorded time',()=>{
  const data={date:'2025-12-31',observedAt:'2026-01-08T12:00:00Z',values:{views:'24.6K'},metricPrecision:{views:'approximate'}},copy=structuredClone(data),dates=metricImportDates(data);
  assert.deepEqual(dates.patch,{asOf:'2025-12-31'});assert.equal({...data,...dates.patch}.observedAt,'2026-01-08T12:00:00Z');assert.equal(data.values.views,'24.6K');assert.deepEqual(data,copy);
});
test('missing timestamps never fall back to creation, collection, import or the current clock',()=>{
  const noDate={createdAt:'2027-01-01T00:00:00Z',updatedAt:'2027-01-02T00:00:00Z',collectedAt:'2027-01-03T00:00:00Z',importedAt:'2027-01-04T00:00:00Z',values:{likes:0}};
  assert.equal(metricDateInfo(noDate).kind,'missing');assert.equal(metricDateSortTime(noDate),Number.NEGATIVE_INFINITY);assert.match(metricImportDates(noDate).error||'',/不会使用上传时间/);
  assert.equal(compareMetricRecords({id:'a',data:noDate},{id:'b',data:{}}),-1);
});
test('invalid explicit business dates do not silently fall back to a valid capture time',()=>{
  for(const asOf of ['2026-02-31','2025-02-29','2026-10-28T24:00:00Z',42]){const dates=metricImportDates({asOf,observedAt:'2026-10-28T10:00:00Z'});assert.equal(dates.info.kind,'invalid');assert.ok(dates.error);assert.deepEqual(dates.patch,{});}
  assert.equal(metricDateInfo({asOf:'2024-02-29'}).kind,'business');assert.equal(metricDateInfo({observedAt:'2026-10-28T10:00:00'}).kind,'invalid');assert.equal(metricDateInfo({observedAt:'2026-10-28 10:00 CST'}).kind,'invalid');
});
test('ordinary task business dates retain the exact day in every display timezone',()=>{
  const task={id:'new-year-civil-task',data:{businessDate:'2026-01-01',dueAt:'2025-12-31T23:30:00Z'}};
  for(const zone of ['Asia/Shanghai','America/Los_Angeles','Pacific/Kiritimati','UTC']){const date=dashboardTaskDate(task,zone);assert.equal(date.kind,'business');assert.equal(date.date,'2026-01-01');assert.equal(date.time,null);assert.equal(date.sortKey,'2026-01-01T00:00');assert.equal(date.display,'计划业务日 2026-01-01');}
});
test('absolute task deadlines use the explicit timezone and sort across the year correctly',()=>{
  const date=dashboardTaskDate({id:'absolute',data:{dueAt:'2026-01-01T01:00:00Z'}},'America/Los_Angeles');assert.equal(date.date,'2025-12-31');assert.equal(date.time,'17:00');assert.match(date.display,/America\/Los_Angeles/);assert.ok(date.sortKey!<dashboardTaskDate({id:'civil',data:{businessDate:'2026-01-01'}},'America/Los_Angeles').sortKey!);
  assert.equal(dashboardTaskDate({id:'invalid-zone',data:{dueAt:'2026-01-01T01:00:00Z'}},'No/Timezone').kind,'invalid');
});
test('cleared and undated tasks cannot regain a deadline from source or import metadata',()=>{
  assert.equal(dashboardTaskDate({id:'cleared',data:{businessDate:null,dueAt:'2026-01-01T01:00:00Z'}}).kind,'missing');
  assert.equal(dashboardTaskDate({id:'undated',data:{sourceDate:'2026-10-09',observedAt:'2026-10-28T00:00:00Z',createdAt:'2026-10-28T00:00:00Z'}}).display,'未排期');
  const legacy={id:'legacy-x-action-w1009-1',data:{externalId:'legacy-x-action-w1009-1',legacyId:'w1009-1',origin:'legacy-x',historical:true,accountId:'legacy-studio-account-x',source:'https://legacy.example.invalid/x-workbench.html',migrationNote:legacyXActionOriginalMigrationNote,sourceDate:'2026-10-09 12:05 CST',dueAt:'2026-10-09T12:05:00+08:00'}};
  assert.equal(dashboardTaskDate(legacy).display,'未排期');assert.equal(dashboardTaskDate({...legacy,data:{...legacy.data,businessDate:'2026-11-05'}}).date,'2026-11-05');
});
test('publication actual business dates and pending schedules remain distinct',()=>{
  const published={id:'published',data:{type:'publish',status:'published',businessDate:'2026-01-01',scheduledAt:'2025-12-30T10:00:00Z'}};assert.equal(dashboardTaskDate(published,'America/Los_Angeles').display,'实际发布业务日 2026-01-01');
  const scheduled={id:'scheduled',data:{type:'publish',status:'scheduled',scheduledAt:'2026-01-01T01:00:00Z'}};assert.equal(dashboardTaskDate(scheduled,'America/Los_Angeles').date,'2025-12-31');assert.match(dashboardTaskDate(scheduled).label,/执行排期/);
});
