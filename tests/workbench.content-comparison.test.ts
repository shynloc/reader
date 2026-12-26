import {test} from 'node:test';
import assert from 'node:assert/strict';
import {compareContentMetricSnapshots,type CaptureRecord,type CaptureStore} from '../src/lib/workbench/metrics-capture-shared';
import {metricDifference} from '../src/lib/workbench/metric-comparison';

const now=new Date('2026-10-30T12:00:00Z');
const store:CaptureStore={accounts:[{id:'account',data:{platform:'x',timezone:'Asia/Shanghai'}}],tasks:[{id:'task',data:{type:'publish',accountId:'account',variantId:'variant'}}],variants:[{id:'variant',data:{accountId:'account',projectId:'project'}}],projects:[{id:'project',data:{title:'Synthetic project'}}]};
const first=():CaptureRecord=>({id:'before',data:{accountId:'account',taskId:'task',asOf:'2026-10-28',period:'发布以来',scope:'单条内容',timezone:'Asia/Shanghai',values:{views:0},metricLevels:{views:'content'},metricPrecision:{views:'exact'},metricUnits:{views:'次'}}});
const second=():CaptureRecord=>({id:'after',data:{...first().data,asOf:'2026-10-29',values:{views:12}}});
const compare=(a=first(),b=second(),current=store)=>compareContentMetricSnapshots(a,b,current,now);
const row=(change:Record<string,unknown>)=>({...second(),data:{...second().data,...change}});

test('content snapshots require a known account and a confirmed common publication',()=>{
  assert.equal(compare().rows[0].delta,12);
  assert.match(compare(first(),row({accountId:'other'})).reason,/账号/);
  assert.match(compare({...first(),data:{...first().data,accountId:undefined}},row({accountId:undefined})).reason,/账号/);
  assert.match(compare(first(),second(),{...store,accounts:[]}).reason,/账号/);
  assert.match(compare(first(),row({platform:'wechat'})).reason,/平台/);
  assert.match(compare(first(),second(),{...store,accounts:[{id:'account',data:{}}]}).reason,/平台/);
  assert.match(compare(first(),second(),{...store,accounts:[{id:'account',data:{platform:'x',timezone:'Invalid/Zone'}}]}).reason,/时区/);
  assert.match(compare(first(),row({variantId:'different'})).reason,/内容/);
  assert.match(compare(first(),row({contentUrl:'https://example.test/different'}),{...store,tasks:[{...store.tasks[0],data:{...store.tasks[0].data,resultUrl:'https://example.test/original'}}]}).reason,/内容/);
  const project=(id:string,url?:string)=>({id,data:{...first().data,taskId:undefined,projectId:'project',...(url?{contentUrl:url}:{})}});
  assert.match(compare(project('a'),{...project('b'),data:{...project('b').data,asOf:'2026-10-29'}}).reason,/链接/);
  assert.match(compare(project('a','https://example.test/one'),{...project('b','https://example.test/two'),data:{...project('b','https://example.test/two').data,asOf:'2026-10-29'}}).reason,/内容/);
  assert.equal(compare(project('a','https://example.test/one'),{...project('b','https://example.test/one'),data:{...project('b','https://example.test/one').data,asOf:'2026-10-29',values:{views:12}}}).rows[0].delta,12);
  const variant={...project('v'),data:{...project('v').data,projectId:undefined,variantId:'variant'}};assert.match(compare(variant,{...variant,id:'v2',data:{...variant.data,asOf:'2026-10-29'}}).reason,/链接/);
  const extended={...store,projects:[...store.projects,{id:'other-project',data:{}}],variants:[...store.variants,{id:'other-variant',data:{accountId:'account',projectId:'other-project'}}]};
  const sameURL='https://example.test/shared',linkedProject=project('p',sameURL),linkedVariant={id:'v2',data:{...second().data,taskId:undefined,variantId:'other-variant',contentUrl:sameURL}};assert.match(compare(linkedProject,linkedVariant,extended).reason,/不一致/);
  const hashA=project('ha','https://example.test/#/post/a'),hashB={...project('hb','https://example.test/#/post/b'),data:{...project('hb','https://example.test/#/post/b').data,asOf:'2026-10-29'}};assert.ok(compare(hashA,hashB).reason);
  const legacyA={...project('sa','https://example.test/post'),data:{...project('sa','https://example.test/post').data,origin:'screenshot-confirmed',rawSource:{confirmation:{metrics:[]}}}},legacyB={...project('sb','https://example.test/post'),data:{...project('sb','https://example.test/post').data,origin:'screenshot-confirmed',asOf:'2026-10-29',rawSource:{confirmation:{metrics:[]}}}};assert.ok(compare(legacyA,legacyB).reason,'old screenshot URLs without original-link evidence are not assumed complete');
  assert.ok(compare({...first(),data:{...first().data,contentUrl:'https://example.test/#/post/a'}},row({contentUrl:'https://example.test/#/post/b'})).reason);
  assert.ok(compare(first(),second(),{...store,tasks:[{...store.tasks[0],data:{...store.tasks[0].data,platform:'wechat'}}]}).reason);
  assert.ok(compare(first(),second(),{...store,variants:[{...store.variants[0],data:{...store.variants[0].data,platform:'wechat'}}]}).reason);
  assert.ok(compare(first(),second(),{...store,tasks:[{...store.tasks[0],data:{...store.tasks[0].data,resultUrl:'javascript:bad()'}}]}).reason);
});
test('date basis, order, same day clocks and future dates are shared with account comparisons',()=>{
  for(const b of [first(),row({asOf:'2026-10-27'}),row({asOf:null,observedAt:null}),row({asOf:'2026-02-31'}),row({asOf:'2026-10-31'}),row({asOf:null,observedAt:'2026-10-29T08:00:00Z'}),row({asOf:'2026-10-28'})])assert.ok(compare(first(),b).reason);
  const a={...first(),data:{...first().data,observedAt:'2026-10-28T01:00:00Z'}},b=row({asOf:'2026-10-28',observedAt:'2026-10-28T02:00:00Z'});assert.equal(compare(a,b).rows[0].delta,12);assert.ok(compare(b,a).reason);
  const today={...first(),data:{...first().data,asOf:'2026-10-30',observedAt:'2026-10-30T10:00:00Z'}},future=row({asOf:'2026-10-30',observedAt:'2026-10-31T07:00:00+08:00'});assert.match(compare(today,future).reason,/观测时间在未来/);
  assert.match(compare({...today,data:{...today.data,asOf:null}}, {...future,data:{...future.data,asOf:null}}).reason,/观测时间在未来/);
  const offsetA={...first(),data:{...first().data,asOf:null,observedAt:'2026-10-30T23:00:00+14:00'}},offsetB=row({asOf:null,observedAt:'2026-10-31T00:00:00+14:00'});assert.equal(compare(offsetA,offsetB).rows[0].delta,12);
});
test('per-metric scope, window, units, timezones and precision must be trustworthy',()=>{
  for(const change of [{period:'过去7天'},{window:'rolling'},{periodFrom:'2026-10-01',periodTo:'2026-10-28'},{timezone:'UTC'},{timezone:'Unknown/Zone'},{metricUnits:{views:'千次'}},{metricScopes:{views:'未知'}},{scope:{label:'单条内容'}},{metricPrecision:{views:'approximate'}},{values:{views:'1.2K'}},{values:{views:null}},{values:{views:Number.MAX_SAFE_INTEGER+1}}]){const result=compare(first(),row(change));assert.equal(result.rows[0].delta,null,JSON.stringify(change));assert.ok(result.rows[0].reason);}
  const badRange={periodFrom:'2026-88-88',periodTo:'2026-01-01'};assert.match(compare({...first(),data:{...first().data,...badRange}},row(badRange)).rows[0].reason,/日期无效/);
  const noWindow={period:'',metricScopes:{views:'全站'}};assert.match(compare({...first(),data:{...first().data,...noWindow}},row(noWindow)).rows[0].reason,/周期未明确/);
  const firstGlobal={...first(),data:{...first().data,scope:'all',metricScopes:{views:'per-content'}}};assert.match(compare(firstGlobal,row({scope:'verified',metricScopes:{views:'per-content'}})).rows[0].reason,/口径/);
  const blocked=compare(first(),{...first(),id:'different'});assert.ok(blocked.reason);assert.equal(blocked.rows[0].before,0);assert.equal(blocked.rows[0].after,0);
  const revenue=(id:string,date:string,value:number)=>({id,data:{...first().data,asOf:date,values:{revenue:value},metricLevels:{revenue:'content'},metricPrecision:{revenue:'exact'},metricUnits:{revenue:'CNY'}}});
  assert.equal(compare(revenue('a','2026-10-28',.2),revenue('b','2026-10-29',.3)).rows[0].delta,.1);
  assert.match(compare(revenue('a','2026-10-28',.2),{...revenue('b','2026-10-29',.3),data:{...revenue('b','2026-10-29',.3).data,metricUnits:{}}}).rows[0].reason,/单位/);
  assert.equal(metricDifference(.1,1e-20),null,'a rounded decimal result must not be claimed exact');
  const old=(id:string,date:string,value:number,raw:string)=>({id,data:{...revenue(id,date,value).data,origin:'metric-import',rawSource:{values:{revenue:raw}}}}),oldA=old('old-a','2026-10-28',.1,'0.10000000000000000001'),oldB=old('old-b','2026-10-29',.2,'0.20000000000000000002'),copy=structuredClone([oldA,oldB]);assert.match(compare(oldA,oldB).rows[0].reason,/未核实/);assert.deepEqual([oldA,oldB],copy);
  assert.equal(compare(old('verified-a','2026-10-28',.1,'0.1'),old('verified-b','2026-10-29',.2,'0.2')).rows[0].delta,.1);
  const screenshot=(id:string,date:string,value:number,raw:string)=>({id,data:{...revenue(id,date,value).data,origin:'screenshot-confirmed',rawSource:{confirmation:{metrics:[{key:'revenue',rawValue:raw}]}}}});assert.match(compare(screenshot('s1','2026-10-28',.1,'0.10000000000000000001'),screenshot('s2','2026-10-29',.2,'0.20000000000000000002')).rows[0].reason,/未核实/);
});
