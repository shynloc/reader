import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {applySourceBaseline,canonicalSourceJSON,compareSourceBaseline,createSourceBaseline,sourceSnapshot,withBoundedDraftHistory,type DraftHistoryVersion,type SourceRecord} from '../src/lib/workbench/source-baseline';

const source=(data:Record<string,unknown>={},revision=3):SourceRecord=>({id:'project-source-test',revision,data:{title:'项目源稿',body:'原始正文\n\n参考事实',context:{links:['https://example.org/source'],summary:'真实材料'},messages:[{role:'user',content:'不属于公共资料的对话'}],status:'draft',...data}});
const variant=(extra:Record<string,unknown>={})=>({projectId:'project-source-test',platform:'wechat',title:'公众号独立标题',body:'公众号独立改写正文',cover:'/api/workbench/assets/original-image',theme:'ember',accountId:'account-source-test',summary:'独立摘要',history:[],...extra});
const at='2026-10-28T10:30:00.000Z';

test('baseline captures only public source content and an independently verifiable SHA-256',async()=>{
  const original=source(),baseline=await createSourceBaseline(original,'derived',at);
  assert.equal(baseline.projectRevision,3);assert.equal(baseline.capturedAt,at);assert.equal(baseline.action,'derived');
  assert.deepEqual(Object.keys(baseline.snapshot).sort(),['body','context','title']);
  assert.equal(baseline.fingerprint,'sha256:'+createHash('sha256').update(canonicalSourceJSON(sourceSnapshot(original.data))).digest('hex'));
  (original.data.context as {summary:string}).summary='之后才修改的材料';
  assert.equal((baseline.snapshot.context as {summary:string}).summary,'真实材料');
});

test('chat, operational metadata and revision-only changes do not mark platform content stale',async()=>{
  const baseline=await createSourceBaseline(source());
  const result=await compareSourceBaseline(baseline,source({messages:[{role:'assistant',content:'新对话'}],status:'review',updatedBy:'agent'},19));
  assert.equal(result.status,'current');assert.deepEqual(result.changedFields,[]);assert.equal(result.baseline?.projectRevision,3);
});

test('title, body and material changes identify exactly the affected public fields',async()=>{
  const baseline=await createSourceBaseline(source());
  for(const [field,value] of [['title','新的标题'],['body','新的源稿'],['context',{links:['https://example.org/changed'],summary:'新的材料'}]] as const){
    const result=await compareSourceBaseline(baseline,source({[field]:value},4));
    assert.equal(result.status,'changed');assert.deepEqual(result.changedFields,[field]);
  }
});

test('JSON object order does not create false differences while material array order is preserved',async()=>{
  const baseline=await createSourceBaseline(source({context:{alpha:1,beta:2,links:['one','two']}}));
  assert.equal((await compareSourceBaseline(baseline,source({context:{links:['one','two'],beta:2,alpha:1}},4))).status,'current');
  assert.deepEqual((await compareSourceBaseline(baseline,source({context:{alpha:1,beta:2,links:['two','one']}},4))).changedFields,['context']);
});

test('old, cross-project and corrupted baselines stay unknown instead of assuming current provenance',async()=>{
  assert.equal((await compareSourceBaseline(undefined,source())).status,'missing');
  assert.equal((await compareSourceBaseline({projectRevision:1},source())).status,'invalid');
  const baseline=await createSourceBaseline(source());
  assert.equal((await compareSourceBaseline({...baseline,projectId:'another-project'},source())).status,'invalid');
  assert.equal((await compareSourceBaseline({...baseline,projectRevision:99},source())).status,'invalid');
  const corrupt={...baseline,snapshot:{...baseline.snapshot,body:'伪造的旧正文'}};
  const result=await compareSourceBaseline(corrupt,source());assert.equal(result.status,'invalid');assert.equal(result.baseline,null);
});

test('adopting materials preserves independent platform content and settings without mutating the prior version',async()=>{
  const oldBaseline=await createSourceBaseline(source()),original=variant({sourceBaseline:oldBaseline});
  const originalCopy=structuredClone(original),next=await applySourceBaseline(original,source({title:'更新的项目标题',body:'更新的项目正文'},8),'accept',{at});
  assert.equal(next.title,original.title);assert.equal(next.body,original.body);assert.equal(next.cover,original.cover);assert.equal(next.theme,original.theme);assert.equal(next.summary,original.summary);assert.equal(next.accountId,original.accountId);
  assert.equal((next.sourceBaseline as any).action,'accepted');assert.equal((next.sourceBaseline as any).projectRevision,8);assert.equal((await compareSourceBaseline(next.sourceBaseline,source({title:'更新的项目标题',body:'更新的项目正文'},8))).status,'current');
  assert.deepEqual(original,originalCopy);
});

test('establishing an old variant baseline records a new adoption rather than inventing original provenance',async()=>{
  const next=await applySourceBaseline(variant(),source(),'accept',{at});
  assert.equal((next.sourceBaseline as any).action,'established');assert.equal((next.sourceBaseline as any).capturedAt,at);assert.equal(next.body,'公众号独立改写正文');
});

test('explicit rebuild preserves the old platform text in history and keeps target metadata',async()=>{
  const original=variant(),copy=structuredClone(original),next=await applySourceBaseline(original,source({title:'新项目标题',body:'新项目正文'},6),'rebuild',{at,historyId:'before-rebuild'});
  assert.equal(next.title,'新项目标题');assert.equal(next.body,'新项目正文');assert.equal(next.cover,original.cover);assert.equal(next.platform,'wechat');assert.equal((next.sourceBaseline as any).action,'rebuilt');
  const history=next.history as DraftHistoryVersion[];assert.equal(history.length,1);assert.equal(history[0].body,original.body);assert.equal(history[0].title,original.title);assert.equal(history[0].id,'before-rebuild');assert.equal(history[0].at,at);
  assert.deepEqual(original,copy);
});

test('cross-project adoption is rejected before changing the variant',async()=>{
  const original=variant(),copy=structuredClone(original);
  await assert.rejects(applySourceBaseline(original,{...source(),id:'unrelated-project'},'rebuild'),/不匹配/);assert.deepEqual(original,copy);
});

test('inline history uses UTF-8 byte and count budgets while retaining recent fitting versions',()=>{
  const history:DraftHistoryVersion[]=Array.from({length:55},(_,index)=>({id:String(index),title:'历史',body:'真实长文'.repeat(1000),at,reason:'自动保存'}));
  const next=withBoundedDraftHistory({title:'当前稿',body:'仍需完整保留的当前正文'},history,50_000,40_000);
  assert.ok(next.history.length>0&&next.history.length<40);assert.equal(next.history.at(-1)?.id,'54');assert.ok(Buffer.byteLength(JSON.stringify(next))<50_000);assert.equal(next.body,'仍需完整保留的当前正文');assert.equal(history.length,55);
  const large=withBoundedDraftHistory({body:'中文'.repeat(9000)},history,50_000,40_000);assert.equal(large.history.length,0);assert.equal(large.body.length,18000);
  const small=withBoundedDraftHistory({body:'current'},history.map(item=>({...item,body:'short'})));assert.equal(small.history.length,40);assert.equal(small.history[0].id,'15');
});
