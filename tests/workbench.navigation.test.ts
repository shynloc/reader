import {test} from 'node:test';
import assert from 'node:assert/strict';
import {recordDestination,selectionKinds} from '../src/lib/workbench/navigation';
import {resolveRecordSelection} from '../src/components/workbench/useRecordSelection';
import type {WBRecord} from '../src/components/workbench/api';
const item=(kind:string,id:string,data:Record<string,unknown>={}):WBRecord=>({kind,id,data,revision:2,createdAt:'2026-10-28T00:00:00Z',updatedAt:'2026-10-28T01:00:00Z',secretsConfigured:[]});
function fake(records:WBRecord[],status:Record<string,number>={}){const calls:string[]=[];const fetcher:typeof fetch=async(input)=>{const path=String(input);calls.push(path);const [kind,id]=path.split('/').slice(-2),found=records.find(row=>row.id===decodeURIComponent(id)&&row.kind===kind),code=status[kind+'/'+id]||(!found?404:200);return Response.json(found&&code===200?{item:found}:{error:'fixture response'},{status:code});};return {calls,fetcher};}

test('record destinations always retain the actual matching ID including platform variants',()=>{
  const destinations:Record<string,string>={articles:'read',topics:'topics',projects:'create',variants:'create',tasks:'publish',metrics:'analytics',analyses:'analytics',accounts:'settings',connectors:'settings',models:'settings',search:'settings',sources:'read',assets:'settings'};
  for(const [kind,page]of Object.entries(destinations))assert.deepEqual(recordDestination(item(kind,'matching-record',{projectId:'different-parent-project'})),{page,id:'matching-record'});
  assert.deepEqual(recordDestination(item('topics','archived-topic',{status:'archived'})),{page:'topics',id:'archived-topic'});assert.throws(()=>recordDestination({...item('articles','deleted-record'),deletedAt:'2026-10-28T00:00:00Z'}),/移除/);assert.throws(()=>recordDestination(item('future-kind','unknown-record')),/未知/);for(const id of ['', '../other','id?override=1','a'.repeat(129)])assert.throws(()=>recordDestination(item('articles',id)),/标识/);
});
test('candidate kinds are bounded and Settings tab names do not cause failed record lookups',()=>{
  assert.deepEqual(selectionKinds('create','variant-id'),['variants','projects']);assert.deepEqual(selectionKinds('analytics','metric-id'),['metrics','analyses','accounts','tasks']);assert.equal(selectionKinds('settings','account-id').length,6);assert.deepEqual(selectionKinds('settings','asset-1234'),['assets']);for(const id of ['accounts','audit','data','reading-themes','workflow'])assert.deepEqual(selectionKinds('settings',id),[]);assert.deepEqual(selectionKinds('read','source-id'),['articles','sources']);assert.deepEqual(selectionKinds('read','rss'),[]);assert.deepEqual(selectionKinds('unknown-page','record-id'),[]);assert.deepEqual(selectionKinds('read','../other'),[]);
});
test('a platform variant outside loaded data returns both the exact version and parent project',async()=>{
  const variant=item('variants','outside-variant',{projectId:'outside-project'}),project=item('projects','outside-project'),remote=fake([variant,project]);const result=await resolveRecordSelection({page:'create',selection:variant.id,store:{}},{fetcher:remote.fetcher});assert.equal(result.error,'');assert.deepEqual(result.extraRecords,[variant,project]);assert.deepEqual(remote.calls,['/api/workbench/records/variants/outside-variant','/api/workbench/records/projects/outside-project']);assert.equal(recordDestination(result.extraRecords[0]).id,'outside-variant');
});
test('project fallback stops after the correct kind and never loops',async()=>{
  const project=item('projects','outside-project'),remote=fake([project]);const result=await resolveRecordSelection({page:'create',selection:project.id},{fetcher:remote.fetcher});assert.equal(result.error,'');assert.deepEqual(result.extraRecords,[project]);assert.equal(remote.calls.length,2);
});
test('metric and analysis selections hydrate the associated account once',async()=>{
  for(const kind of ['metrics','analyses']){const target=item(kind,'outside-'+kind,{accountId:'account'}),account=item('accounts','account'),remote=fake([target,account]);const result=await resolveRecordSelection({page:'analytics',selection:target.id},{fetcher:remote.fetcher});assert.equal(result.error,'');assert.deepEqual(result.extraRecords,[target,account]);assert.equal(remote.calls.length,kind==='metrics'?2:3);assert.equal(remote.calls.filter(path=>path.endsWith('/accounts/account')).length,1);}
});
test('already loaded records and Settings tab routes do not refetch or reopen',async()=>{
  const variant=item('variants','loaded-variant',{projectId:'loaded-project'}),project=item('projects','loaded-project'),remote=fake([]);const result=await resolveRecordSelection({page:'create',selection:variant.id,store:{variants:[variant],projects:[project]}},{fetcher:remote.fetcher});assert.deepEqual(result,{extraRecords:[],error:''});assert.equal(remote.calls.length,0);await resolveRecordSelection({page:'settings',selection:'assets'},{fetcher:remote.fetcher});assert.equal(remote.calls.length,0);
});
test('missing and forbidden targets report honest results within the bounded candidate set',async()=>{
  const remote=fake([]),missing=await resolveRecordSelection({page:'settings',selection:'removed-record'},{fetcher:remote.fetcher});assert.equal(remote.calls.length,6);assert.match(missing.error,/移除或不存在/);assert.deepEqual(missing.extraRecords,[]);
  const forbidden=fake([],{['articles/private-record']:403}),denied=await resolveRecordSelection({page:'read',selection:'private-record'},{fetcher:forbidden.fetcher});assert.match(denied.error,/权限/);assert.equal(forbidden.calls.length,2);
  const invalid=fake([]),bad=await resolveRecordSelection({page:'read',selection:'../bad'},{fetcher:invalid.fetcher});assert.match(bad.error,/无效/);assert.equal(invalid.calls.length,0);
});
test('a found target is retained when its parent is missing or unreadable',async()=>{
  const variant=item('variants','variant',{projectId:'missing-parent'}),remote=fake([variant]),result=await resolveRecordSelection({page:'create',selection:variant.id},{fetcher:remote.fetcher});assert.deepEqual(result.extraRecords,[variant]);assert.match(result.error,/关联创作项目/);assert.equal(remote.calls.length,2);
  const incomplete=item('variants','incomplete',{}),second=fake([incomplete]),bad=await resolveRecordSelection({page:'create',selection:incomplete.id},{fetcher:second.fetcher});assert.match(bad.error,/标识缺失/);assert.equal(second.calls.length,1);
});
test('invalid response, expired session and server failure stop immediately without alternate retries',async()=>{
  for(const code of [401,500]){const remote=fake([],{['variants/record']:code}),result=await resolveRecordSelection({page:'create',selection:'record'},{fetcher:remote.fetcher});assert.ok(result.error);assert.equal(remote.calls.length,1);}
  const remote:typeof fetch=async()=>Response.json({item:item('projects','wrong-id')});const malformed=await resolveRecordSelection({page:'create',selection:'record'},{fetcher:remote});assert.match(malformed.error,/格式无效/);
});
test('cancelled selection never starts dependency or subsequent candidate requests',async()=>{
  const controller=new AbortController(),calls:string[]=[];const fetcher:typeof fetch=async(input)=>{calls.push(String(input));controller.abort();return Response.json({item:item('variants','variant',{projectId:'project'})});};await assert.rejects(()=>resolveRecordSelection({page:'create',selection:'variant'},{fetcher,signal:controller.signal}),(error:any)=>error.name==='AbortError');assert.equal(calls.length,1);
});
