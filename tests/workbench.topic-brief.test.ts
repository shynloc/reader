import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {buildTopicProjectContext,topicBriefFields,topicBriefPatch,topicBriefValues} from '../src/lib/workbench/topic-brief';
import {createRecord,getHistory,getRecord,updateRecord} from '../src/lib/workbench/records';
import type {Actor} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-topic-brief-test-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');
const owner:Actor={id:'topic-brief-owner',name:'Topic brief fixture',type:'owner',scopes:['*']};
after(async()=>{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;});

test('unchanged legacy arrays and structured values keep their shape, while explicit edits are narrow patches',()=>{
  const previous={title:'Legacy topic',missingMaterials:['原始截图','实测参数'],recommendationReason:{from:'agent',reason:'待核实'},contentFormat:' X串帖 ',origin:'legacy-studio',requiresMaterials:true,evidenceGrade:'B',sourceSnapshot:{summary:'原始摘要'}};
  const original=structuredClone(previous),values=topicBriefValues(previous);assert.equal(values.missingMaterials,'原始截图\n实测参数');assert.deepEqual(topicBriefPatch(values,previous),{});
  assert.deepEqual(topicBriefPatch({...values,timeliness:' 本周事件窗口 ',userViewpoint:' 保留自己的实测观点 '},previous),{timeliness:'本周事件窗口',userViewpoint:'保留自己的实测观点'});
  assert.deepEqual(topicBriefPatch({...values,missingMaterials:''},previous),{missingMaterials:''});assert.deepEqual(previous,original);
});
test('blank topics gain no invented defaults, and changed oversized fields are rejected without rewriting old records',()=>{
  assert.deepEqual(topicBriefPatch(topicBriefValues({})),{});
  for(const {key,maximum}of topicBriefFields){const values=topicBriefValues({});values[key]='x'.repeat(maximum+1);assert.throws(()=>topicBriefPatch(values),/最多/);const old={[key]:'x'.repeat(maximum+1)};assert.deepEqual(topicBriefPatch(topicBriefValues(old),old),{});}
  const {context,contextSnapshot}=buildTopicProjectContext({id:'blank-topic',revision:1,data:{title:'Only supplied title'}},[]);assert.match(context,/Only supplied title/);assert.equal(context.includes('待讨论'),false);assert.equal(context.includes('推荐理由'),false);assert.equal('recommendationReason' in contextSnapshot,false);
});
test('creation separates original materials, recommendation, user judgment and missing evidence, with immutable revision snapshots',()=>{
  const topic={id:'topic-1',revision:7,data:{title:'原样观察',angle:'需要回答的问题',audience:'创作者',articleIds:['article-1','missing-article','article-1'],contentFormat:'X串帖',recommendationReason:'Agent建议：值得复测',timeliness:'本周发布窗口',missingMaterials:['待补原图','待核实样本'],userViewpoint:'我的判断：先核对再表态',source:'https://example.com/original',origin:'agent',requiresMaterials:true,evidenceGrade:'B',evidenceNote:'来源未独立核实',sourceSnapshot:{title:'原始来源标题',summary:'原始摘录'},analysisId:'analysis-1'}};
  const articles=[{id:'article-1',revision:3,data:{title:'来源标题',url:'https://example.com/article',source:'来源媒体',summary:'原文摘要数值：17',publishedAt:'2026-10-09'}}];
  const {context,contextSnapshot:snapshot}=buildTopicProjectContext(topic,articles);
  for(const value of ['拟用形式：X串帖','本周发布窗口','推荐判断，未经事实核验','Agent建议：值得复测','用户判断，与原文事实分开','我的判断：先核对再表态','尚未获得或证实，不得补造','原文摘要数值：17','missing-article'])assert.ok(context.includes(value),value);
  assert.equal((context.match(/阅读素材 1/g)||[]).length,1);assert.equal(context.includes('阅读素材 2'),false);assert.deepEqual(snapshot.missingArticleIds,['missing-article']);assert.equal(snapshot.topicRevision,7);
  for(const key of ['contentFormat','recommendationReason','timeliness','missingMaterials','userViewpoint','origin','requiresMaterials','evidenceGrade','evidenceNote','sourceSnapshot','analysisId'] as const)assert.deepEqual(snapshot[key],topic.data[key]);
  topic.data.sourceSnapshot.summary='后来来源更新';topic.data.missingMaterials.push('后来新要求');assert.deepEqual(snapshot.sourceSnapshot,{title:'原始来源标题',summary:'原始摘录'});assert.deepEqual(snapshot.missingMaterials,['待补原图','待核实样本']);
});
test('long materials are explicitly excerpted, oversized historical blobs are referenced by revision, and packs stay bounded',()=>{
  const topic={id:'long-topic',revision:4,data:{title:'Large fixture',sourceSnapshot:{old:'S'.repeat(100000)},articleIds:['long-article']}};
  const result=buildTopicProjectContext(topic,[{id:'long-article',revision:2,data:{title:'Long source',body:'X'.repeat(200000)}}]);assert.ok(result.context.length<=24000);assert.equal(result.contextSnapshot.contextTruncated,true);assert.ok((result.contextSnapshot.omittedSnapshotFields as string[]).includes('sourceSnapshot'));assert.match(result.context,/已按长度节选/);assert.match(result.context,/long-topic 修订 4/);assert.equal(topic.data.sourceSnapshot.old.length,100000);
  const many=Array.from({length:100},(_,i)=>({id:'article-'+i,revision:2,data:{title:'题'.repeat(1000),url:'文'.repeat(4000),summary:'摘'.repeat(2000)}})),packed=buildTopicProjectContext({id:'many-topic',revision:1,data:{title:'Many sources',articleIds:many.map(row=>row.id)}},many);assert.ok(JSON.stringify(packed.contextSnapshot).length<180000);assert.ok((packed.contextSnapshot.omittedSnapshotFields as string[]).includes('articles.extendedMetadata'));assert.equal((packed.contextSnapshot.articles as unknown[]).length,100);
});
test('shared records keep the old evidence and revision history, reject stale edits, and allow Agent brief fields without new privileges',async()=>{
  const topic=await createRecord('topics',{title:'Stored fixture',origin:'agent',requiresMaterials:true,evidenceGrade:'B',evidenceNote:'Historical note',sourceSnapshot:{summary:'Historical original'},missingMaterials:['Original photo'],recommendationReason:{reason:'Original judgment'},contentFormat:'X串帖'},owner);
  const patch=topicBriefPatch({...topicBriefValues(topic.data),timeliness:'Only the source event window',userViewpoint:'Owner opinion'},topic.data),updated=await updateRecord('topics',topic.id,{title:'Edited title',...patch},topic.revision,owner);
  for(const key of ['origin','requiresMaterials','evidenceGrade','evidenceNote','sourceSnapshot','missingMaterials','recommendationReason','contentFormat'])assert.deepEqual(updated.data[key],topic.data[key]);assert.equal(updated.data.timeliness,'Only the source event window');
  const history=await getHistory('topics',topic.id,owner),original=history.find(row=>row.revision===1);assert.equal(history.length,2);assert.ok(original);assert.equal(original.data.title,'Stored fixture');assert.equal(original.data.timeliness,undefined);
  await assert.rejects(()=>updateRecord('topics',topic.id,{timeliness:'Stale edit'},topic.revision,owner),(error:any)=>error.code==='revision_conflict');assert.equal((await getRecord('topics',topic.id,owner)).data.timeliness,'Only the source event window');
  const agent:Actor={id:'topic-brief-agent',name:'Fixture agent',type:'agent',scopes:['topics:write']},created=await createRecord('topics',{title:'Agent supplied fixture',contentFormat:'公众号图文',recommendationReason:'Agent opinion',timeliness:'Unverified source window',missingMaterials:['Unverified claim'],userViewpoint:''},agent);
  assert.deepEqual(created.data.missingMaterials,['Unverified claim']);await assert.rejects(()=>getRecord('topics',created.id,agent),(error:any)=>error.code==='insufficient_scope');
  const materials=buildTopicProjectContext(updated,[]),project=await createRecord('projects',{title:updated.data.title,topicId:updated.id,...materials,body:''},owner);assert.equal((project.data.contextSnapshot as any).topicRevision,updated.revision);await updateRecord('topics',updated.id,{timeliness:'Later changed window'},updated.revision,owner);assert.equal(((await getRecord('projects',project.id,owner)).data.contextSnapshot as any).timeliness,'Only the source event window');
});
