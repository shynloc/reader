import {test} from 'node:test';
import assert from 'node:assert/strict';
import {scanRecordBatch,scanCoverage,sameScanVersion,canCreateTopicFromArticle,canCreateProjectFromTopic} from '../src/lib/workbench/record-scan';

type Row={id:string;kind:string};
function fixture(count:number){const all=Array.from({length:count},(_,i)=>({id:'r'+String(i).padStart(7,'0'),kind:'articles'}));let requests=0;const fetch=async(after:string,limit:number)=>{requests++;const start=after?Number(after.slice(1))+1:0,items=all.slice(start,start+limit);return {items,nextCursor:items.length===limit?items.at(-1)!.id:null};};return {all,fetch,get requests(){return requests;}};}
test('bounded scan handles 19,999, 20,000 and 20,001 records without silent truncation',async()=>{
  for(const count of [19999,20000,20001]){const f=fixture(count),first=await scanRecordBatch('articles',f.fetch),version={count,fingerprint:'42'},coverage=scanCoverage(first.items.length,first.cursor,first.hasMore,version,version);assert.equal(first.items.length,Math.min(count,20000));assert.equal(first.hasMore,count>20000);assert.equal(coverage.changed,false);if(first.hasMore){const next=await scanRecordBatch('articles',f.fetch,first.cursor,5000);assert.equal(next.items.length,1);assert.equal(next.hasMore,false);assert.deepEqual([...first.items,...next.items],f.all);assert.equal(scanCoverage(first.items.length+next.items.length,next.cursor,next.hasMore,version,version).changed,false);}}
});
test('exact page boundary probes the next record and continues repeatedly through all pages',async()=>{
  for(const count of [0,499,500,1000,25001]){const f=fixture(count),first=await scanRecordBatch('articles',f.fetch,'',count===25001?20000:500);let rows=[...first.items],current=first;while(current.hasMore){current=await scanRecordBatch('articles',f.fetch,current.cursor,5000);rows.push(...current.items);}assert.deepEqual(rows,f.all);assert.equal(new Set(rows.map(x=>x.id)).size,count);if(count===25001){const afterRefresh=await scanRecordBatch('articles',f.fetch,'',rows.length);assert.deepEqual(afterRefresh.items,rows);assert.equal(afterRefresh.hasMore,false);}}
});
test('ordering, cursor, failed request and same-count changes never silently report completeness',async()=>{
  const f=fixture(1000);await assert.rejects(scanRecordBatch('articles',async(after,limit)=>{if(after)throw Error('failed page');return f.fetch(after,limit);}));
  const row={id:'r0000001',kind:'articles'};await assert.rejects(scanRecordBatch('articles',async()=>({items:[row,row],nextCursor:null})));await assert.rejects(scanRecordBatch('articles',async()=>({items:[row],nextCursor:'wrong'})));await assert.rejects(scanRecordBatch('articles',async()=>({items:[{...row,kind:'topics'}],nextCursor:null})));
  const before={count:20001,fingerprint:'123'},sameCountReplaced={count:20001,fingerprint:'124'};assert.equal(sameScanVersion(before,sameCountReplaced),false);assert.equal(scanCoverage(20000,'r0019999',true,before,sameCountReplaced).changed,true);assert.equal(scanCoverage(10,'r0000009',false,{count:11,fingerprint:'8'},{count:11,fingerprint:'8'}).changed,true);
});
test('missing or changed association coverage cannot be interpreted as no existing record',()=>{
  const incomplete={loaded:20000,total:20001,hasMore:true,changed:false,cursor:'r0019999'},complete={loaded:20001,total:20001,hasMore:false,changed:false,cursor:'r0020000'},changed={...complete,changed:true};
  assert.equal(canCreateTopicFromArticle({topics:incomplete},false),false);assert.equal(canCreateTopicFromArticle({topics:incomplete},true),true);assert.equal(canCreateTopicFromArticle({topics:changed},false),false);assert.equal(canCreateTopicFromArticle({topics:complete},false),true);
  assert.equal(canCreateProjectFromTopic({projects:incomplete,articles:complete},false,['r1'],new Set(['r1'])),false);assert.equal(canCreateProjectFromTopic({projects:complete,articles:complete},false,['r1'],new Set()),false);assert.equal(canCreateProjectFromTopic({projects:complete,articles:changed},false,['r1'],new Set(['r1'])),false);assert.equal(canCreateProjectFromTopic({projects:complete,articles:complete},false,['r1'],new Set(['r1'])),true);assert.equal(canCreateProjectFromTopic({projects:incomplete},true,[],new Set()),true);
});
