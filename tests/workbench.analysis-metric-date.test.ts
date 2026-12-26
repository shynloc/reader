import {listenFetchFixture} from './helpers/fetch-fixture';
import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {createServer,type Server} from 'node:http';
import {modelCompletion} from '../src/lib/workbench/actions';
import {createRecord} from '../src/lib/workbench/records';
import {compareContentMetricDates,contentMetricMatchesBusinessRange} from '../src/lib/workbench/content-performance-dates';
import {metricDateLabel} from '../src/lib/workbench/metrics-date';
import type {Actor} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});
process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-analysis-dates-test-'));
const owner:Actor={id:'analysis-dates-fixture-owner',name:'Analysis dates fixture',type:'owner',scopes:['*']};
let server:Server|undefined;
after(async()=>{
  if(server)await new Promise<void>(resolve=>{server!.close(()=>resolve());server!.closeAllConnections();});
  const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};
  if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;
});

test('actual model context selects the latest business data when the material budget trims old screenshots',async(t)=>{
  const requests:any[]=[];
  server=createServer(async(req,res)=>{const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));requests.push(JSON.parse(Buffer.concat(chunks).toString()));res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{message:{content:'Date ordering fixture reply'}}],usage:{prompt_tokens:3,completion_tokens:2,total_tokens:5}}));});
  await listenFetchFixture(server!);
  const model=await createRecord('models',{name:'Date ordering fixture',baseUrl:'http://127.0.0.1:'+(server.address() as any).port,model:'fixture',enabled:true},owner);
  const context=()=>JSON.parse(requests.at(-1).messages[0].content.split('以下为项目上下文：\n')[1]);
  const old={id:'old-screenshot-collected-today',asOf:'2025-12-31',observedAt:'2026-10-28T10:00:00Z',values:{views:'24.6K'},precisionNote:'原始近似读数',evidence:'x'.repeat(3500)};
  const missing={id:'undated-imported-today',createdAt:'2027-01-01T00:00:00Z',updatedAt:'2027-01-02T00:00:00Z',evidence:'x'.repeat(3500)};
  const fresh=Array.from({length:9},(_,index)=>({id:'business-'+(index+1),asOf:'2026-01-'+String(index+1).padStart(2,'0'),observedAt:'2026-01-'+String(index+1).padStart(2,'0')+'T10:00:00Z',evidence:'x'.repeat(3500)}));
  const input=[fresh[8],old,...fresh.slice(0,8),missing],copy=structuredClone(input);
  const result=await modelCompletion(owner,{modelId:model.id,task:'analysis',context:input,instruction:'Use the most recent supplied business snapshots'});
  const snapshots=context().snapshots;
  assert.equal(result.contextTruncated,true);assert.equal(result.contextInputCount,11);assert.ok(snapshots.length>1&&snapshots.length<11);
  assert.equal(snapshots.at(-1).id,'business-9');assert.equal(snapshots.some((row:any)=>row.id===old.id||row.id===missing.id),false);
  assert.deepEqual(snapshots.map((row:any)=>row.asOf),snapshots.map((row:any)=>row.asOf).sort());assert.deepEqual(input,copy);
  await t.test('creation material packs share the same business-day rule without changing original evidence',async()=>{
    const earlier={id:'earlier-source-day',sourceDate:'2026-01-01 12:05 CST',observedAt:'2026-10-28T12:00:00Z',values:{views:'24.6K'}},later={id:'later-source-day',date:'2026-01-02',observedAt:'2026-01-02T00:00:00Z'};
    await modelCompletion(owner,{modelId:model.id,context:{currentDraft:{title:'Draft fixture',body:'Keep this working body'},materials:[later,earlier]},instruction:'Use this material'});
    const received=context();assert.equal(received.currentDraft.body,'Keep this working body');assert.deepEqual(received.materials.map((row:any)=>row.id),[earlier.id,later.id]);assert.equal(received.materials[0].observedAt,earlier.observedAt);assert.equal(received.materials[0].values.views,'24.6K');
  });
});

test('content business-day filters exclude observation fallback, missing and invalid dates while unfiltered lists remain honest',()=>{
  const old={id:'old',data:{asOf:'2025-12-31',observedAt:'2026-10-28T10:00:00Z'}},recent={id:'recent',data:{date:'2026-01-02'}},observed={id:'observed',data:{observedAt:'2026-10-28T10:00:00Z'}},invalid={id:'invalid',data:{asOf:'2026-02-31',observedAt:'2026-10-28T10:00:00Z'}},missing={id:'missing',data:{createdAt:'2027-01-01T00:00:00Z'}};
  for(const row of [observed,invalid,missing]){assert.equal(contentMetricMatchesBusinessRange(row.data,'2026-10-28','2026-10-28'),false);assert.equal(contentMetricMatchesBusinessRange(row.data),true);}
  assert.equal(contentMetricMatchesBusinessRange(old.data,'2025-12-31','2025-12-31'),true);assert.equal(contentMetricMatchesBusinessRange(old.data,'2026-10-28','2026-10-28'),false);
  assert.deepEqual([old,recent,missing,invalid].sort(compareContentMetricDates).map(row=>row.id),['recent','old','invalid','missing']);
  assert.match(metricDateLabel(observed.data),/仅观测回退/);assert.match(metricDateLabel(missing.data),/未提供/);assert.match(metricDateLabel(invalid.data),/业务日期无效/);
});
