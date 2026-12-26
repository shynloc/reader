import {test} from 'node:test';
import assert from 'node:assert/strict';
import {unzipSync,strFromU8} from 'fflate';
import {prepareMetricExport} from '../src/lib/workbench/metric-export';
import {parseMetricFile} from '../src/lib/workbench/metric-import';
import type {WBRecord} from '../src/components/workbench/api';

const date='2026-10-28T00:00:00.000Z';
const account=(id:string):WBRecord=>({id,kind:'accounts',revision:1,createdAt:date,updatedAt:date,data:{name:id,platform:'x'}});
const record=(n:number,extra:Record<string,unknown>={}):WBRecord=>({id:'metric-'+n,kind:'metrics',revision:1,createdAt:date,updatedAt:date,data:{accountId:n%2?'one':'two',asOf:'2026-10-28',source:'user-fixture',values:{views:n,legacy:'9007199254740993',raw:'24.6K'},...extra},metricInputVerification:{views:{status:'verified',actorType:'owner',actorId:'owner',decimalText:String(n),issuedRevision:1,accountRevision:1}}});
const coverage=(count:number)=>({loaded:count,total:count,hasMore:false,changed:false,cursor:'end'});

test('exports an account-scoped archive whose JSON chunks can pass the actual import preview',async()=>{
 const records=Array.from({length:1002},(_,i)=>record(i));const accounts=[account('one'),account('two')];
 const result=await prepareMetricExport(records,accounts,coverage(records.length),coverage(accounts.length),'all');assert.equal(result.count,1002);assert.deepEqual(result.chunks.map(chunk=>chunk.count),[1000,2]);
 const files=unzipSync(result.zip);assert.match(strFromU8(files['README.txt']),/不是实时事务快照或完整备份/);
 for(const chunk of result.chunks){assert.ok(chunk.bytes<=5_000_000);const body=strFromU8(files[chunk.name]);assert.equal(body,chunk.content);const rows=await parseMetricFile(body,chunk.name,accounts,[]);assert.equal(rows.length,chunk.count);assert.ok(rows.every(row=>!row.error));assert.equal((rows[0].data.values as Record<string,unknown>).legacy,'9007199254740993');assert.equal((rows[0].data.values as Record<string,unknown>).raw,'24.6K');assert.equal(rows[0].data.source,'user-fixture');assert.equal(JSON.parse(body)[0].metricInputVerification.views.decimalText,String(JSON.parse(body)[0].data.values.views));assert.ok(!Object.hasOwn(rows[0].data,'metricInputVerification'));}
 const selected=await prepareMetricExport(records,accounts,coverage(records.length),coverage(accounts.length),'one');assert.equal(selected.count,501);assert.ok(JSON.parse(selected.chunks[0].content).every((row:WBRecord)=>row.data.accountId==='one'));
});

test('splits on encoded bytes and retains multibyte evidence',async()=>{
 const rows=Array.from({length:8},(_,i)=>record(2*i+1,{note:'中'.repeat(220000)})),accounts=[account('one')];
 const result=await prepareMetricExport(rows,accounts,coverage(rows.length),coverage(accounts.length),'all');assert.equal(result.chunks.length,2);for(const chunk of result.chunks){assert.ok(chunk.bytes<=5_000_000);const preview=await parseMetricFile(chunk.content,chunk.name,accounts,[]);assert.equal(preview[0].error,undefined);assert.equal((preview[0].data.note as string).length,220000);}
});

test('refuses partial or stale scans, nonportable content and records that fail import review',async()=>{
 const rows=[record(1)],accounts=[account('one')];
 await assert.rejects(prepareMetricExport(rows,accounts,undefined,coverage(accounts.length),'all'),/尚未完整/);
 await assert.rejects(prepareMetricExport(rows,accounts,{...coverage(1),hasMore:true},coverage(accounts.length),'all'),/尚未完整/);
 await assert.rejects(prepareMetricExport(rows,accounts,{...coverage(1),changed:true},coverage(accounts.length),'all'),/尚未完整/);
 await assert.rejects(prepareMetricExport(rows,accounts,coverage(2),coverage(accounts.length),'all'),/尚未完整/);
 await assert.rejects(prepareMetricExport(rows,accounts,coverage(1),undefined,'all'),/账号列表尚未完整/);
 await assert.rejects(prepareMetricExport(rows,accounts,coverage(1),{...coverage(1),hasMore:true},'all'),/账号列表尚未完整/);
 await assert.rejects(prepareMetricExport(rows,accounts,coverage(1),coverage(accounts.length),'unknown'),/没有可导出/);
 await assert.rejects(prepareMetricExport([record(1,{values:{views:Number.MAX_SAFE_INTEGER+1}})],accounts,coverage(1),coverage(accounts.length),'all'),/无损序列化/);
 await assert.rejects(prepareMetricExport([record(1,{note:'x'.repeat(5_000_000)})],accounts,coverage(1),coverage(accounts.length),'all'),/单条超过/);
 await assert.rejects(prepareMetricExport([record(1,{note:'中'.repeat(260000)})],accounts,coverage(1),coverage(accounts.length),'all'),/导入数据可能超过 1.5 MB/);
 await assert.rejects(prepareMetricExport([record(1,{note:'中'.repeat(340000)})],accounts,coverage(1),coverage(accounts.length),'all'),/请求可能超过 2 MB/);
 const tooMany=Array.from({length:20001},(_,i)=>record(i));await assert.rejects(prepareMetricExport(tooMany,accounts,coverage(tooMany.length),coverage(accounts.length),'all'),/最多导出 20000 条/);
 const tooLarge=Array.from({length:45},(_,i)=>record(2*i+1,{note:'x'.repeat(900000)}));await assert.rejects(prepareMetricExport(tooLarge,accounts,coverage(tooLarge.length),coverage(accounts.length),'all'),/总量超过单次 40 MB/);
 await assert.rejects(prepareMetricExport(rows,[],coverage(1),coverage(0),'all'),/未通过导入预览/);
});
