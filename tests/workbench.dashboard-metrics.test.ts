import {test} from 'node:test';
import assert from 'node:assert/strict';
import {buildDashboardMetricSummaries,dashboardMetricDisplay,type DashboardMetricRecord} from '../src/lib/workbench/dashboard-metrics';

const now=new Date('2026-10-28T12:00:00Z'),accounts=[{id:'x',data:{name:'X account',platform:'x',timezone:'Asia/Shanghai'}},{id:'blog',data:{platform:'wordpress',timezone:'Asia/Shanghai'}}];
const row=(id:string,data:Record<string,any>={}):DashboardMetricRecord=>({id,data:{accountId:'x',asOf:'2026-10-28',scope:'account-profile',values:{followers:100},...data}});
const summaries=(records:DashboardMetricRecord[])=>buildDashboardMetricSummaries(records,accounts,now);
const value=(records:DashboardMetricRecord[],key='followers')=>summaries(records)[0].values.find(item=>item.key===key)!;

test('dashboard selects one recent dated snapshot for every account without using upload time',()=>{
  const records=[row('old-upload',{asOf:'2026-10-09',observedAt:'2026-10-28T09:00:00Z',createdAt:'2026-10-28',historical:true}),row('recent',{asOf:'2026-10-27',observedAt:'2026-10-27T08:00:00Z'}),row('no-date',{asOf:null,createdAt:'2027-01-01'}),row('blog',{accountId:'blog',asOf:'2026-10-26',values:{followers:12}})];
  const original=structuredClone(records),result=summaries(records);assert.equal(result.length,2);assert.equal(result[0].record.id,'recent');assert.equal(result[0].undatedCount,1);assert.equal(result[0].historical,true);assert.equal(result[1].record.id,'blog');assert.deepEqual(records,original);
});
test('point account totals compare exact values and retain the actual baseline record and business date',()=>{
  const before=row('before',{asOf:'2026-10-26',period:'2026-10-26账号资料观测时点',values:{followers:95,following:8,posts:120}}),after=row('after',{period:'2026-10-28账号资料观测时点',values:{followers:100,following:0,posts:125}});
  const result=summaries([before,after])[0];assert.equal(result.record.id,'after');assert.equal(result.historical,false);assert.equal(result.values.find(v=>v.key==='followers')?.delta,5);assert.deepEqual(result.values[0].baseline,{id:'before',date:'2026-10-26',value:95});assert.equal(result.values.find(v=>v.key==='following')?.delta,-8);assert.equal(result.values.find(v=>v.key==='following')?.display,'0');assert.equal(result.values.find(v=>v.key==='posts')?.delta,5);
});
test('different scope, aggregation window, unit, timezone, platform and level never produce a dashboard delta',()=>{
  const before=row('before',{asOf:'2026-10-27',period:'过去7天',periodFrom:'2026-10-21',periodTo:'2026-10-27',metricUnits:{followers:'人'},timezone:'Asia/Shanghai',metricLevels:{followers:'account'}});
  const same={period:'过去7天',periodFrom:'2026-10-21',periodTo:'2026-10-27',metricUnits:{followers:'人'},timezone:'Asia/Shanghai',metricLevels:{followers:'account'}};
  for(const patch of [{scope:'verified-view'},{period:'过去30天'},{periodFrom:'2026-10-22'},{metricUnits:{followers:'千人'}},{timezone:'UTC'},{platform:'wechat'},{metricLevels:{followers:'content'}},{metricLevels:{followers:'unknown'}}])assert.equal(value([before,row('after',{...same,...patch})]).delta,null,JSON.stringify(patch));
  assert.equal(value([before,row('after',same)]).delta,0);
});
test('specific metric scope remains authoritative and unknown custom metrics do not become account totals',()=>{
  assert.equal(value([row('a',{asOf:'2026-10-27',metricScopes:{followers:'全站'}}),row('b',{metricScopes:{followers:'认证视图'}})]).delta,null);
  const custom=[row('a',{asOf:'2026-10-27',values:{views:12}}),row('b',{values:{views:20}})];assert.equal(value(custom,'views').delta,null);assert.equal(value(custom,'views').level,'unknown');
  const explicit=custom.map(item=>({...item,data:{...item.data,metricLevels:{views:'account'},period:'过去7天'}}));assert.equal(value(explicit,'views').delta,8);
});
test('approximate strings, declared approximate values, nulls and unsafe numbers retain their reads without invented changes',()=>{
  const before=row('before',{asOf:'2026-10-27',values:{followers:100}});
  for(const patch of [{values:{followers:'24.6K'}},{values:{followers:120},metricPrecision:{followers:'approximate'}},{values:{followers:null}},{values:{followers:120},metricPrecision:{followers:'unknown'}},{values:{followers:Number.MAX_SAFE_INTEGER+1}}])assert.equal(value([before,row('after',patch)]).delta,null);
  assert.equal(value([before,row('after',{values:{followers:'24.6K'}})]).display,'24.6K');assert.equal(value([row('unknown',{values:{followers:null}})]).display,'未知');assert.equal(dashboardMetricDisplay(0),'0');
});
test('business dates and observation fallback do not mix, and missing or future dates never acquire current data status',()=>{
  assert.equal(value([row('before',{asOf:'2026-10-27'}),row('observed',{asOf:null,observedAt:'2026-10-28T10:00:00Z'})]).delta,null);
  const missing=summaries([row('missing',{asOf:null,createdAt:'2026-10-28',values:{followers:0}})])[0];assert.equal(missing.date.kind,'missing');assert.equal(missing.values[0].display,'0');assert.equal(missing.values[0].delta,null);
  const future=summaries([row('future',{asOf:'2026-10-29'})])[0];assert.equal(future.future,true);assert.equal(future.values[0].delta,null);
});
test('same-day ordering uses actual observation clocks and labels ambiguous civil-day observations',()=>{
  const before=row('z-before',{observedAt:'2026-10-28T01:00:00Z',values:{followers:95}}),after=row('a-after',{observedAt:'2026-10-28T10:00:00Z'}),result=summaries([before,after])[0];assert.equal(result.record.id,'a-after');assert.equal(result.orderAmbiguous,false);assert.equal(result.values[0].delta,5);
  const ambiguous=summaries([before,row('a-unknown-clock')])[0];assert.equal(ambiguous.orderAmbiguous,true);assert.equal(ambiguous.values[0].delta,null);
});

test('dashboard never chooses an arbitrary same-day baseline or silently falls back past an ambiguous latest baseline day',()=>{
  const older=row('older',{asOf:'2026-10-26',values:{followers:80}}),first=row('a-old',{asOf:'2026-10-27',values:{followers:95}}),second=row('z-old',{asOf:'2026-10-27',values:{followers:200}}),current=row('current',{values:{followers:100}});
  for(const records of [[first,second,current],[older,first,second,current],[second,first,current]]){
    const summary=summaries(records)[0],metric=summary.values.find(item=>item.key==='followers')!;assert.equal(summary.orderAmbiguous,false);assert.equal(metric.delta,null);assert.equal(metric.baseline,null);assert.match(metric.reason,/基期同日.*先后未明确/);
  }
  const known={...first,data:{...first.data,observedAt:'2026-10-27T01:00:00Z'}};assert.equal(value([known,second,current]).delta,null);
  const duplicate={...second,data:{...second.data,observedAt:'2026-10-27T01:00:00Z'}};assert.equal(value([known,duplicate,current]).delta,null);
});

test('explicit baseline clocks select the latest comparable observation and unrelated scopes do not introduce baseline ambiguity',()=>{
  const first=row('z-first',{asOf:'2026-10-27',observedAt:'2026-10-27T01:00:00Z',values:{followers:95}}),second=row('a-second',{asOf:'2026-10-27',observedAt:'2026-10-27T10:00:00Z',values:{followers:200}}),current=row('current',{values:{followers:100}});
  const exact=value([first,second,current]);assert.equal(exact.delta,-100);assert.equal(exact.baseline?.id,'a-second');assert.equal(exact.reason,'');
  const unrelated=row('unrelated',{asOf:'2026-10-27',scope:'different',values:{followers:500}}),single={...first,data:{...first.data,observedAt:undefined}};
  const separate=value([single,unrelated,current]);assert.equal(separate.delta,5);assert.equal(separate.baseline?.id,'z-first');
});
test('decimal deltas do not expose binary subtraction noise and content metrics never imply account attribution',()=>{
  const before=row('a',{asOf:'2026-10-27',values:{revenue:.2},metricLevels:{revenue:'account'},metricUnits:{revenue:'CNY'},period:'过去7天'}),after=row('b',{values:{revenue:.3},metricLevels:{revenue:'account'},metricUnits:{revenue:'CNY'},period:'过去7天'});assert.equal(value([before,after],'revenue').delta,.1);
  const content=[row('a',{asOf:'2026-10-27',values:{views:10},metricLevels:{views:'content'},contentUrl:'https://example.com/post'}),row('b',{values:{views:15},metricLevels:{views:'content'},contentUrl:'https://example.com/post'})];assert.equal(value(content,'views').delta,null);assert.match(value(content,'views').reason,/内容级/);
});
test('same-account rows do not manufacture a bridge across an unrelated account or hide undated evidence',()=>{
  const result=summaries([row('a',{asOf:'2026-10-26',values:{followers:90}}),row('b',{asOf:'2026-10-27',scope:'different',values:{followers:200}}),row('c',{values:{followers:100}}),row('other',{accountId:'blog',values:{followers:500}})]);
  const x=result.find(item=>item.accountId==='x')!;assert.equal(x.values[0].delta,10);assert.equal(x.values[0].baseline?.id,'a');
  const unattached=summaries([row('no-account-a',{accountId:null}),row('no-account-b',{accountId:''})]);assert.equal(unattached.length,2);assert.ok(unattached.every(item=>item.accountId===null));
});
