import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { extractLegacyRecords, importLegacyRecords } from '../src/lib/workbench/import-legacy';
import { getRecord, updateRecord } from '../src/lib/workbench/records';
import { query } from '../src/lib/db';
import type { Actor } from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});
process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-legacy-test-'));
const owner:Actor={id:'legacy-import-test-owner',name:'Legacy import test',type:'owner',scopes:['*']};
after(async()=>{
  const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};
  const pending=state.readerEmbedded;if(pending)await (await pending).close();delete state.readerEmbedded;
});

test('public source extraction retains real counts, relationships, dates and precision',async()=>{
  const records=await extractLegacyRecords();
  const counts=records.reduce((out,r)=>{out[r.kind]=(out[r.kind]||0)+1;return out;},{} as Record<string,number>);
  assert.deepEqual(counts,{accounts:9,topics:66,metrics:12,analyses:1,tasks:7});
  assert.equal(new Set(records.map(r=>r.externalId)).size,records.length);
  const accounts=new Set(records.filter(r=>r.kind==='accounts').map(r=>r.externalId));
  for(const record of records.filter(r=>r.kind==='topics'))for(const id of record.data.accountIds as string[])assert.ok(accounts.has(id));
  for(const record of records.filter(r=>r.kind==='metrics')){assert.ok(accounts.has(String(record.data.accountId)));assert.equal(record.data.historical,true);assert.match(String(record.data.observedAt),/^2026-/);}
  const latest=records.find(r=>r.externalId==='legacy-x-snapshot-v1.4.10')!;
  assert.equal(latest.data.asOf,'2026-10-09');assert.equal(latest.data.htImpressions90d,'24.6K');assert.equal((latest.data.values as Record<string,unknown>).followers,2992);
  const x=records.find(r=>r.externalId==='legacy-studio-account-x')!;
  assert.equal(x.data.metricsAsOf,null);assert.equal(x.data.rawFans,'2720 关注');assert.equal(x.data.status,'unconnected');
  assert.equal(records.filter(r=>r.kind==='topics'&&r.data.requiresMaterials).length,8);
  const original=records.find(r=>r.kind==='topics')!;
  assert.equal((await extractLegacyRecords()).find(r=>r.externalId===original.externalId)?.data.title,original.data.title);
});

test('legacy import is previewable, idempotent and preserves owner revisions',async(t)=>{
  await t.test('preview performs no content writes',async()=>{
    const report=await importLegacyRecords(owner,{dryRun:true});assert.equal(report.created,95);assert.equal(report.skipped,0);
    assert.equal((await query<{count:string}>('SELECT COUNT(*)::text AS count FROM wb_records')).rows[0].count,'0');
  });
  await t.test('first import uses shared records, linked IDs and audit history',async()=>{
    const report=await importLegacyRecords(owner);assert.equal(report.created,95);assert.equal(report.skipped,0);
    const metric=await getRecord('metrics','legacy-x-snapshot-v1.4.10',owner);assert.equal(metric.data.accountId,'legacy-studio-account-x');
    assert.equal((await query<{count:string}>('SELECT COUNT(*)::text AS count FROM wb_records')).rows[0].count,'95');
    assert.equal((await query<{count:string}>('SELECT COUNT(*)::text AS count FROM wb_audit')).rows[0].count,'95');
  });
  await t.test('reimport skips records instead of resetting current state',async()=>{
    const records=await extractLegacyRecords(),topicId=records.find(r=>r.kind==='topics')!.externalId;
    const topic=await getRecord('topics',topicId,owner);
    await updateRecord('topics',topicId,{title:'Owner revised title',status:'selected',angle:'Actual owner angle'},topic.revision,owner);
    const report=await importLegacyRecords(owner);assert.equal(report.created,0);assert.equal(report.skipped,95);
    const current=await getRecord('topics',topicId,owner);assert.equal(current.data.title,'Owner revised title');assert.equal(current.data.status,'selected');assert.equal(current.revision,2);
    assert.equal((await query<{count:string}>('SELECT COUNT(*)::text AS count FROM wb_records')).rows[0].count,'95');
    assert.equal((await query<{count:string}>('SELECT COUNT(*)::text AS count FROM wb_audit')).rows[0].count,'96');
  });
  await t.test('Agent cannot run a migration and browser action overrides remain explicit',async()=>{
    await assert.rejects(importLegacyRecords({...owner,type:'agent'}),/Owner/);
    const records=await extractLegacyRecords({actionOverrides:{'w1009-1':true,'w1009-7':false}});
    assert.equal(records.find(r=>r.externalId==='legacy-x-action-w1009-1')?.data.done,true);
    assert.equal(records.find(r=>r.externalId==='legacy-x-action-w1009-7')?.data.done,false);
  });
});
