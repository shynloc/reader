import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {correctMetric} from '../src/lib/workbench/metric-correction';
import {editedMetricValues,metricCorrectionPatch,metricEditRows} from '../src/lib/workbench/metric-correction-shared';
import {createRecord,getRecord,getHistory,updateRecord} from '../src/lib/workbench/records';
import {metricReadPrecision} from '../src/lib/workbench/metric-comparison';
import type {Actor} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','metric-correction-test-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');
const owner:Actor={id:'correction-owner',type:'owner',name:'Isolated correction tester',scopes:['*']};
after(async()=>{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;});

test('metric editing preserves zero, approximate strings, unknown and structured values without implicit conversion',()=>{
 const source={values:{followers:0,views:'24.6K',likes:null,breakdown:{direct:2},repliesExcluded:true,includePaid:false},metricPrecision:{views:'approximate',likes:'unknown'},metricScopes:{views:'全站 · 7日'}};
 const rows=metricEditRows(source),edited=editedMetricValues(rows);
 assert.deepEqual(edited.values,source.values);assert.deepEqual(edited.metricPrecision,source.metricPrecision);assert.deepEqual(edited.metricScopes,source.metricScopes);
 assert.throws(()=>editedMetricValues([{...rows[1],type:'number'}]),/完整数字/);
 assert.throws(()=>editedMetricValues([{...rows[0],value:''}]),/完整数字/);
 assert.throws(()=>editedMetricValues([rows[0],rows[0]]),/重复/);
 assert.throws(()=>editedMetricValues([{...rows[0],value:'0.1234567890123456789'}]),/无损/);
 assert.throws(()=>editedMetricValues([{...rows[3],value:'{"n":9007199254740993}'}]),/无损/);
 assert.throws(()=>editedMetricValues([{...rows[3],value:'{"n":1,"n":2}'}]),/重复/);
});

test('business date correction is explicit and never falls back to a hidden old alias or today',()=>{
 const data={accountId:'account',asOf:'2026-10-09',date:'2026-10-09',sourceDate:'2026-10-09',observedAt:'2026-10-28T10:00:00Z',values:{views:0}};
 const patch=metricCorrectionPatch(data,{reason:'原图没有业务日期，保留采集时间',data:{accountId:'account',asOf:'',observedAt:data.observedAt,values:data.values}},1,'2026-10-28T11:00:00Z');
 assert.equal(patch.asOf,null);assert.equal(patch.date,null);assert.equal(patch.sourceDate,null);assert.equal(patch.observedAt,data.observedAt);
 assert.throws(()=>metricCorrectionPatch(data,{reason:'日期无效',data:{accountId:'account',asOf:'2026-02-30',values:data.values}},1,'now'),/业务日期/);
 const invalidLegacy={...data,asOf:'2026-02-30'};const cleared=metricCorrectionPatch(invalidLegacy,{reason:'明确将无效旧日期改为未知',data:{accountId:'account',asOf:'',values:data.values}},1,'now');assert.equal(cleared.asOf,null);assert.equal(cleared.date,null);assert.equal(cleared.sourceDate,null);assert.equal(cleared.observedAt,undefined);
});

test('partial period edits validate against the existing other bound',()=>{
 const current={accountId:'account',values:{views:0},periodFrom:'2026-10-01',periodTo:'2026-10-09'};
 assert.throws(()=>metricCorrectionPatch(current,{reason:'错误的局部起始修改',data:{accountId:'account',values:current.values,periodFrom:'2026-10-20'}},1,'now'),/结束不能早于/);
 assert.throws(()=>metricCorrectionPatch(current,{reason:'错误的局部结束修改',data:{accountId:'account',values:current.values,periodTo:'2026-09-30'}},1,'now'),/结束不能早于/);
 const valid=metricCorrectionPatch(current,{reason:'核对后移动起始日',data:{accountId:'account',values:current.values,periodFrom:'2026-10-02'}},1,'now');assert.equal(valid.periodFrom,'2026-10-02');assert.equal(valid.periodTo,undefined);
 const timestamps={...current,periodFrom:'2026-10-01T10:00:00+08:00',periodTo:'2026-10-09T12:05:00+08:00'};
 const notes=metricCorrectionPatch(timestamps,{reason:'仅补充来源说明',data:{accountId:'account',values:current.values,note:'历史周期时间保持原值'}},1,'now');assert.equal(notes.periodFrom,undefined);assert.equal(notes.periodTo,undefined);
 assert.throws(()=>metricCorrectionPatch(timestamps,{reason:'新起点超过原时间边界',data:{accountId:'account',values:current.values,periodFrom:'2026-10-20'}},1,'now'),/结束不能早于/);
});

test('parsed correction numbers without original tokens remain unverified across later edits',()=>{
 const current={accountId:'account',values:{views:0}},data=JSON.parse('{"accountId":"account","values":{"views":0.10000000000000000001}}'),patch=metricCorrectionPatch(current,{reason:'fixture correction',data},1,'2026-01-01T00:00:00Z'),corrected={...current,...patch};
 assert.equal(metricReadPrecision({id:'fixture',data:corrected},'views'),'unverified');
 const next=metricCorrectionPatch(corrected,{reason:'fixture note',data:{accountId:'account',values:data.values,note:'later'}},2,'2026-01-02T00:00:00Z');assert.equal(metricReadPrecision({id:'fixture',data:{...corrected,...next}},'views'),'unverified');
 assert.throws(()=>metricCorrectionPatch(current,{reason:'declared token',data:{accountId:'account',values:{views:0.1}},numericTokens:{views:'0.1'}},1,'now'),/暂不支持/);
 assert.equal(metricReadPrecision({id:'forged',data:{...current,values:{views:0.1},correction:{numericTokens:{views:'0.1'},numericUnverified:false}}},'views'),'unverified');
});

test('stored metrics correct one record with revision history, provenance and conflict protection',async t=>{
 const account=await createRecord('accounts',{name:'Local account A',platform:'x'},owner),other=await createRecord('accounts',{name:'Local account B',platform:'x'},owner);
 const project=await createRecord('projects',{title:'Correction relationship fixture'},owner),variant=await createRecord('variants',{projectId:project.id,platform:'x_post',accountId:account.id},owner);
 const task=await createRecord('tasks',{title:'Frozen local fixture',type:'publish',accountId:account.id,variantId:variant.id,status:'manual',snapshot:{title:'Frozen',body:'Never sent'}},owner,{allowPublicationMutation:true});
 const evidence={type:'original-test-evidence',display:'24.6K',capturedAt:'2026-10-28T10:00:00Z'},original=await createRecord('metrics',{accountId:account.id,asOf:'2026-10-09',observedAt:'2026-10-28T10:00:00Z',values:{views:'24.6K',likes:null,followers:0},metricPrecision:{views:'approximate'},taskId:task.id,variantId:variant.id,projectId:project.id,rawSource:evidence,importFingerprint:'immutable-original-fingerprint'},owner);
 const request=(extra:Record<string,unknown>={})=>({id:original.id,revision:1,reason:'核对原始显示，补充真实统计周期',data:{accountId:account.id,asOf:'2026-10-09',values:original.data.values,period:'过去7天'},...extra});
 await t.test('generic updates cannot forge provenance and changed numeric values lose unverifiable precision',async()=>{
  for(const change of [{origin:'manual'},{rawSource:{values:{views:'0'}}},{importFingerprintVersion:2},{correction:{numericTokens:{views:'0.1'},numericUnverified:false}}])await assert.rejects(updateRecord('metrics',original.id,change,1,owner),error=>(error as any).code==='metric_evidence_immutable');
  const separate=await createRecord('metrics',{accountId:account.id,values:{views:0.1}},owner),updated=await updateRecord('metrics',separate.id,{values:{views:0.2}},1,owner);assert.equal(metricReadPrecision(updated,'views'),'unverified');await assert.rejects(updateRecord('metrics',separate.id,{metricUnverifiedAfterUpdate:false},updated.revision,owner),error=>(error as any).code==='metric_evidence_immutable');
  const same=await createRecord('metrics',{accountId:account.id,values:{views:0.1}},owner),rounded=await updateRecord('metrics',same.id,JSON.parse('{"values":{"views":0.10000000000000000001}}'),same.revision,owner);assert.equal(metricReadPrecision(rounded,'views'),'unverified');
  await assert.rejects(updateRecord('metrics',same.id,{values:{views:-0}},rounded.revision,owner),error=>(error as any).code==='invalid_metric_number');await assert.rejects(createRecord('metrics',{accountId:account.id,values:{views:-0}},owner),error=>(error as any).code==='invalid_metric_number');
  for(const value of [0,false,'']){const old=await createRecord('metrics',{accountId:account.id,values:value,metrics:{views:0.1}},owner),changed=await updateRecord('metrics',old.id,{metrics:{views:0.2}},old.revision,owner);assert.equal(metricReadPrecision(changed,'views'),'unverified');}
  for(const input of [{metricPrecision:{views:'unknown'}},{approximate:true}]){const old=await createRecord('metrics',{accountId:account.id,values:{views:0.1},...input},owner),changed=await updateRecord('metrics',old.id,input.approximate?{approximate:false}:{metricPrecision:{views:'exact'}},old.revision,owner);assert.equal(metricReadPrecision(changed,'views'),'unverified');}
  for(const marker of [true,'legacy']){const old=await createRecord('metrics',{accountId:account.id,values:{views:0.1},metricUnverifiedAfterUpdate:marker},owner),changed=await updateRecord('metrics',old.id,{accountId:account.id,values:{views:0.1}},old.revision,owner,{replace:true});assert.equal(metricReadPrecision(changed,'views'),'unverified');}
  for(const correction of ['legacy',0,false])assert.equal(metricReadPrecision({id:'legacy',data:{values:{views:1},correction}},'views'),'unverified');
 });
 await t.test('reason, finite values and provenance whitelist reject invalid corrections atomically',async()=>{
  for(const input of [request({reason:''}),request({data:{accountId:account.id,values:{views:Infinity}}}),request({data:{accountId:account.id,values:{views:1},rawSource:{forged:true}}})])await assert.rejects(correctMetric(owner,input),error=>(error as any).code==='invalid_metric_correction');
  assert.equal((await getRecord('metrics',original.id,owner)).revision,1);assert.equal((await getHistory('metrics',original.id,owner)).length,1);
 });
 await t.test('read and write scopes both required; an account switch cannot break content attribution',async()=>{
  await assert.rejects(correctMetric({...owner,type:'agent',scopes:['metrics:write']},request()),error=>(error as any).status===403);
  await assert.rejects(correctMetric({...owner,type:'agent',scopes:['metrics:read']},request()),error=>(error as any).status===403);
  await assert.rejects(correctMetric(owner,request({data:{accountId:other.id,values:{views:0}}})),error=>(error as any).code==='reference_account_mismatch');
  assert.equal((await getRecord('metrics',original.id,owner)).revision,1);
 });
 await t.test('correcting keeps the same id and unchanged evidence, associations and approximate precision',async()=>{
  const {item}=await correctMetric(owner,request());assert.equal(item.id,original.id);assert.equal(item.revision,2);assert.equal(item.data.period,'过去7天');assert.deepEqual(item.data.rawSource,evidence);assert.equal(item.data.importFingerprint,original.data.importFingerprint);assert.equal(item.data.observedAt,original.data.observedAt);assert.equal(item.data.taskId,task.id);assert.deepEqual(item.data.metricPrecision,original.data.metricPrecision);
  const history=await getHistory('metrics',original.id,owner);assert.equal(history.length,2);assert.deepEqual(history.find(row=>row.revision===1)?.data,original.data);assert.equal((item.data.correction as any).fromRevision,1);assert.equal((item.data.correction as any).reason,'核对原始显示，补充真实统计周期');assert.deepEqual((item.data.correction as any).changedFields,['period']);
 });
 await t.test('stale saves, missing historical revisions and no-ops do not create another version',async()=>{
  await assert.rejects(correctMetric(owner,request()),error=>(error as any).status===409);
  await assert.rejects(correctMetric(owner,request({revision:2,restoredFromRevision:99})),error=>(error as any).code==='history_not_found');
  await assert.rejects(correctMetric(owner,request({revision:2})),/尚未修改/);
  assert.equal((await getHistory('metrics',original.id,owner)).length,2);
 });
 await t.test('loading a real historical revision is a reviewed new correction, never destructive history replacement',async()=>{
  const {item}=await correctMetric(owner,request({revision:2,restoredFromRevision:1,reason:'回看修订1后发现周期未能确认，撤回周期说明',data:{accountId:account.id,values:original.data.values,period:''}}));
  assert.equal(item.revision,3);assert.equal((item.data.correction as any).loadedFromRevision,1);assert.equal((await getHistory('metrics',original.id,owner)).length,3);assert.deepEqual(item.data.rawSource,evidence);
 });
});
