import {test} from 'node:test';
import assert from 'node:assert/strict';
import {accountMetricIdentity,buildAccountMetricSeries,compareAccountMetricValues,metricExactNumber,type ComparableMetricRecord} from '../src/lib/workbench/metric-comparison';
import {buildDashboardMetricSummaries} from '../src/lib/workbench/dashboard-metrics';

const now=new Date('2026-10-28T12:00:00Z'),account={id:'x',data:{name:'X fixture',platform:'x',timezone:'Asia/Shanghai'}};
const row=(id:string,data:Record<string,any>={}):ComparableMetricRecord=>({id,data:{accountId:'x',asOf:'2026-10-28',scope:'account-profile',values:{followers:100},...data}});
const pair=(a:ComparableMetricRecord,b:ComparableMetricRecord,key='followers')=>compareAccountMetricValues(a,b,key,account,now);
test('Dashboard and Analytics share exact point-count contracts and decimal-safe changes',()=>{
  const a=row('a',{asOf:'2026-10-27',period:'2026-10-27账号资料观测时点',values:{followers:95,posts:800}}),b=row('b',{period:'账号资料观测时点',values:{followers:100,posts:810}}),trend=buildAccountMetricSeries([b,a],'followers',account,now),dashboard=buildDashboardMetricSummaries([a,b],[account],now)[0];
  assert.equal(trend.groups.length,1);assert.deepEqual(trend.groups[0].records.map(item=>item.id),['a','b']);assert.equal(pair(a,b).delta,5);assert.equal(pair(a,b,'posts').delta,10);assert.equal(dashboard.values.find(item=>item.key==='followers')?.delta,pair(a,b).delta);
  const revenue=(id:string,date:string,value:number)=>row(id,{asOf:date,values:{revenue:value},metricLevels:{revenue:'account'},metricUnits:{revenue:'CNY'},period:'过去7天'});assert.equal(pair(revenue('r1','2026-10-27',.2),revenue('r2','2026-10-28',.3),'revenue').delta,.1);
});
test('views belonging to different content or an unknown level never enter account trends or account deltas',()=>{
  const a=row('post-a',{asOf:'2026-10-27',values:{views:100},metricLevels:{views:'content'},metricScopes:{views:'全站 · 发布以来'},contentUrl:'https://example.test/a'}),b=row('post-b',{values:{views:200},metricLevels:{views:'content'},metricScopes:{views:'全站 · 发布以来'},contentUrl:'https://example.test/b'}),unknown=row('unknown',{values:{views:300},period:'过去7天'});
  const trend=buildAccountMetricSeries([a,b,unknown],'views',account,now);assert.equal(trend.groups.length,0);assert.equal(trend.excluded.length,3);assert.match(pair(a,b,'views').reason,/内容级/);assert.equal(pair(a,b,'views').delta,null);assert.equal(accountMetricIdentity(unknown,'views',account),null);
});
test('units, windows, platforms, scopes and timezones produce separate groups and cannot cross-compare',()=>{
  const a=row('a',{asOf:'2026-10-27',period:'过去7天',periodFrom:'2026-10-21',periodTo:'2026-10-27',metricUnits:{followers:'人'},timezone:'Asia/Shanghai'});
  for(const patch of [{metricUnits:{followers:'千人'}},{period:'过去30天'},{periodFrom:'2026-10-22'},{scope:'verified-view'},{timezone:'UTC'}]){const b=row('b',{...a.data,asOf:'2026-10-28',...patch});assert.equal(pair(a,b).delta,null,JSON.stringify(patch));assert.equal(buildAccountMetricSeries([a,b],'followers',account,now).groups.length,2);}
  const foreign=row('foreign',{platform:'wechat'});assert.equal(accountMetricIdentity(foreign,'followers',account),null);assert.equal(pair(a,foreign).delta,null);
  const first=row('specific-a',{asOf:'2026-10-27',scope:'all',metricScopes:{followers:'profile'}}),second=row('specific-b',{scope:'verified',metricScopes:{followers:'profile'}});assert.equal(pair(first,second).delta,null);assert.equal(buildAccountMetricSeries([first,second],'followers',account,now).groups.length,2);
});
test('old approximate flags, rounded strings, nulls and unsafe or structured values remain raw without arithmetic',()=>{
  const a=row('a',{asOf:'2026-10-27'}),cases=[{values:{followers:'24.6K'}},{values:{followers:120},approximate:true},{values:{followers:120},metricPrecision:{followers:'approximate'}},{values:{followers:null}},{values:{followers:{display:'24.6K'}}},{values:{followers:Number.MAX_SAFE_INTEGER+1}}];
  for(const data of cases){const b=row('b',data);assert.equal(metricExactNumber(b,'followers'),null);assert.equal(pair(a,b).delta,null);assert.equal(buildAccountMetricSeries([a,b],'followers',account,now).groups[0].records.length,1);}
});
test('unknown, invalid, future and observation-only dates never inherit an upload date or cross a business-date series',()=>{
  const a=row('a',{asOf:'2026-10-27'}),observed=row('observed',{asOf:null,observedAt:'2026-10-28T10:00:00Z'}),unknown=row('unknown',{asOf:null,createdAt:'2026-10-28T12:00:00Z'}),invalid=row('invalid',{asOf:'2026-02-31',observedAt:'2026-10-28T10:00:00Z'}),future=row('future',{asOf:'2026-10-29'});
  const trend=buildAccountMetricSeries([a,observed,unknown,invalid,future],'followers',account,now);assert.equal(trend.groups.length,2);assert.equal(trend.excluded.length,3);assert.match(pair(a,observed).reason,/时间依据不同/);for(const b of [unknown,invalid,future])assert.equal(pair(a,b).delta,null);assert.equal(unknown.data.asOf,null);
});
test('same-day clocks establish real order; missing or duplicate clocks are excluded and cannot imply change',()=>{
  const a=row('a',{observedAt:'2026-10-28T01:00:00Z',values:{followers:95}}),b=row('b',{observedAt:'2026-10-28T10:00:00Z'}),unknown=row('unknown-clock');assert.equal(pair(a,b).delta,5);assert.equal(pair(b,a).delta,null);assert.equal(pair(a,a).delta,null);assert.equal(pair(unknown,b).delta,null);
  const good=buildAccountMetricSeries([b,a],'followers',account,now);assert.deepEqual(good.groups[0].records.map(item=>item.id),['a','b']);
  const bad=buildAccountMetricSeries([a,b,unknown],'followers',account,now);assert.equal(bad.groups.length,0);assert.equal(bad.excluded.length,3);
  const duplicate=buildAccountMetricSeries([a,{...a,id:'duplicate'},b],'followers',account,now);assert.deepEqual(duplicate.groups[0].records.map(item=>item.id),['b']);assert.equal(duplicate.excluded.length,2);
});
test('observation instants are compared to now rather than their source-zone date',()=>{
 const at=new Date('2026-10-30T12:00:00Z'),a=row('zone-a',{asOf:null,observedAt:'2026-10-30T23:00:00+14:00',values:{followers:95}}),b=row('zone-b',{asOf:null,observedAt:'2026-10-31T00:00:00+14:00'}),future=row('zone-future',{asOf:null,observedAt:'2026-10-31T07:00:00+08:00'});
 assert.equal(compareAccountMetricValues(a,b,'followers',account,at).delta,5);assert.match(compareAccountMetricValues(b,future,'followers',account,at).reason,/未来/);
 const trend=buildAccountMetricSeries([a,b,future],'followers',account,at);assert.deepEqual(trend.groups[0].records.map(item=>item.id),['zone-a','zone-b']);assert.equal(trend.excluded.length,1);
});
test('unrecognized structured scope fields and currency or ratio without a unit do not become comparable by equality',()=>{
  for(const patch of [{scope:{kind:'unknown'}},{scope:'未知'},{period:{window:7}},{timezone:'Unknown/Zone'}]){const a=row('a',{asOf:'2026-10-27',...patch}),b=row('b',patch);assert.equal(pair(a,b).delta,null);assert.equal(buildAccountMetricSeries([a,b],'followers',account,now).groups.length,0);}
  const a=row('a',{asOf:'2026-10-27',values:{revenue:10},metricLevels:{revenue:'account'},period:'过去7天'}),b=row('b',{values:{revenue:12},metricLevels:{revenue:'account'},period:'过去7天'});assert.equal(pair(a,b,'revenue').delta,null);
});
test('re-importing historical source data today keeps its business order and a recent same-scope baseline',()=>{
  const a=row('old',{asOf:'2026-10-09',observedAt:'2026-10-28T11:00:00Z',values:{followers:80},historical:true}),b=row('recent',{asOf:'2026-10-27',observedAt:'2026-10-27T08:00:00Z'}),copy=structuredClone([a,b]),trend=buildAccountMetricSeries([b,a],'followers',account,now);assert.deepEqual(trend.groups[0].records.map(item=>item.id),['old','recent']);assert.equal(pair(a,b).delta,20);assert.deepEqual([a,b],copy);
});
