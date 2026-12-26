import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {AnalysisEvidence} from '../src/components/workbench/AnalysisEvidence';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {deriveAnalysisAction} from '../src/lib/workbench/analysis-actions';
import {createRecord,getRecord,updateRecord,deleteRecord} from '../src/lib/workbench/records';
import {setupOwner,createAgent} from '../src/lib/workbench/auth';
import {handleWorkbenchMcp} from '../src/lib/workbench/mcp';
import {POST as workbenchPOST} from '../src/app/api/workbench/[...path]/route';
import {previewBackup,restoreBackup} from '../src/lib/workbench/backup';
import {buildCalendarEntries} from '../src/lib/workbench/task-calendar';
import {query} from '../src/lib/db';
import type {Actor,WBRecord,RecordData} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-analysis-actions-'));Object.assign(process.env,{NODE_ENV:'test',APP_URL:'http://127.0.0.1:4177'});
(globalThis as unknown as {React:typeof React}).React=React;
const base='http://127.0.0.1:4177',isCode=(code:string)=>(error:unknown)=>(error as {code:string}).code===code;
const request=(input:RecordData,headers:Record<string,string>={})=>workbenchPOST(new Request(base+'/api/workbench/analysis-action',{method:'POST',headers:{Origin:base,'Content-Type':'application/json',...headers},body:JSON.stringify(input)}),{params:Promise.resolve({path:['analysis-action']})});
const body=(analysis:WBRecord,target:'topic'|'project'|'task',key:string)=>({analysisId:analysis.id,revision:analysis.revision,target,title:'Fixture next '+target,reason:'Fixture evidence supports this next step, not a causal claim.',content:'Explicit next-step requirements.',idempotencyKey:'analysis-fixture-'+key});

test('analysis-derived topics, new projects and ordinary tasks share exact provenance, permissions and idempotency',async(t)=>{
  const clients:Client[]=[];
  try{
    const setup=await setupOwner(new Request(base+'/api/workbench/auth/setup',{method:'POST',headers:{Origin:base}}),{email:'analysis-owner@example.test',password:'fixture-password-12345',name:'Analysis fixture'}),owner:Actor={id:setup.user.id,name:setup.user.name,type:'owner',scopes:['*']},cookie=setup.cookie.split(';')[0];
    const account=await createRecord('accounts',{name:'Fixture X',platform:'x',handle:'fixture'},owner),original=await createRecord('projects',{title:'Original fixture draft',body:'Keep this original manuscript.'},owner),metric=await createRecord('metrics',{accountId:account.id,asOf:'2026-10-09',observedAt:'2026-10-09T10:00:00Z',period:'3M',scope:'account-profile',source:'Fixture original screenshot',precisionNote:'24.6K is approximate, zero is a known value.',values:{views:'24.6K',followers:0,unknown:null},metricPrecision:{views:'approximate',followers:'exact'},rawSource:{label:'Original fixture evidence'}},owner);
    let analysis=await createRecord('analyses',{title:'Fixture historical analysis',body:'Original conclusions, distinct from raw metrics.',accountId:account.id,projectId:original.id,sourceDate:'2026-10-09',metricIds:[metric.id],metricEvidence:{version:1,basis:'analysis-input',metrics:[{id:metric.id,revision:metric.revision,data:metric.data}]}},owner);let project:WBRecord;
    await t.test('three target kinds retain analysis revision and exact source/precision snapshots without overwriting the old draft',async()=>{
      for(const target of ['topic','project','task'] as const){const response=await request(body(analysis,target,'three-'+target),{Cookie:cookie});assert.equal(response.status,200);const output=await response.json(),item=output.item as WBRecord;assert.equal(item.kind,{topic:'topics',project:'projects',task:'tasks'}[target]);assert.equal(item.data.analysisId,analysis.id);assert.equal(item.data.analysisRevision,analysis.revision);assert.deepEqual(item.data.metricIds,[metric.id]);assert.deepEqual(item.data.accountIds,[account.id]);const snapshot=item.data.analysisSnapshot as any;assert.equal(snapshot.analysis.data.body,analysis.data.body);assert.equal(snapshot.analysis.data.sourceDate,'2026-10-09');assert.deepEqual(snapshot.metrics[0].data,metric.data);assert.equal(snapshot.metrics[0].revision,metric.revision);
        if(target==='project'){project=item;assert.equal(item.data.body,'');assert.match(String(item.data.context),/用户行动理由/);assert.equal(output.destination.page,'create');}
        if(target==='task'){assert.equal(item.data.type,'operation');assert.equal(item.data.status,'pending');for(const field of ['businessDate','scheduledAt','dueAt','executionAuthorized','_publicationTrusted'])assert.equal(item.data[field],undefined);const entry=buildCalendarEntries({accounts:[account],tasks:[item]},'Asia/Shanghai')[0];assert.equal(entry.date,null);assert.match(String(item.data.notes),/修订 1/);}
      }
      assert.equal((await getRecord('projects',original.id,owner)).revision,original.revision);assert.equal((await getRecord('projects',original.id,owner)).data.body,'Keep this original manuscript.');
    });
    await t.test('same request is idempotent even after source edits; changed content/key reuse and stale new actions conflict',async()=>{
      const input=body(analysis,'task','idempotent'),results=await Promise.all([deriveAnalysisAction(owner,input),deriveAnalysisAction(owner,input)]);assert.equal(results[0].item.id,results[1].item.id);analysis=await updateRecord('analyses',analysis.id,{body:'A newer independent conclusion.'},analysis.revision,owner);const replay=await deriveAnalysisAction(owner,input);assert.equal(replay.item.id,results[0].item.id);assert.equal(replay.reused,true);assert.equal((replay.item.data.analysisSnapshot as any).analysis.revision,1);
      await assert.rejects(()=>deriveAnalysisAction(owner,{...input,title:'Changed request'}),isCode('idempotency_conflict'));await assert.rejects(()=>deriveAnalysisAction(owner,{...input,idempotencyKey:'analysis-fixture-new-stale'}),isCode('revision_conflict'));
    });
    await t.test('revision change between the source read and target transaction aborts atomically',async()=>{
      const current=await getRecord('analyses',analysis.id,owner),state=globalThis as unknown as {readerEmbedded:Promise<import('@electric-sql/pglite').PGlite>},db=await state.readerEmbedded,queryOriginal=db.query.bind(db);let armed=true;
      const patched=async(sql:string,params?:unknown[])=>{const result=await queryOriginal(sql,params);if(armed&&sql.includes('FROM wb_records r LEFT JOIN')&&params?.[1]===current.id){armed=false;await updateRecord('analyses',current.id,{body:'A concurrent source revision.'},current.revision,owner);}return result;};
      db.query=patched as typeof db.query;try{await assert.rejects(()=>deriveAnalysisAction(owner,body(current,'project','race')),isCode('revision_conflict'));}finally{db.query=queryOriginal as typeof db.query;}
      assert.equal((await query("SELECT id FROM wb_records WHERE data->'analysisDerivation'->>'requestHash' IS NOT NULL AND data->>'title'='Fixture next project'")).rows.length,1);
    });
    await t.test('legacy analysis with no metricIds preserves old body/date and never borrows today account data',async()=>{
      const legacy=await createRecord('analyses',{title:'Fixture old operations handbook',body:'Historical October 9 strategy.',sourceDate:'2026-10-09',accountId:account.id},owner);await createRecord('metrics',{accountId:account.id,asOf:'2026-10-28',values:{followers:99999},source:'Unrelated newer fixture'},owner);
      const output=await deriveAnalysisAction(owner,body(legacy,'task','legacy')),snapshot=output.item.data.analysisSnapshot as any;assert.deepEqual(output.item.data.metricIds,[]);assert.deepEqual(snapshot.metrics,[]);assert.equal(snapshot.metricsEvidence,'not-linked');assert.equal(snapshot.analysis.data.sourceDate,'2026-10-09');assert.equal(snapshot.analysis.data.body,'Historical October 9 strategy.');assert.match(String(output.item.data.notes),/未逐条关联指标/);assert.doesNotMatch(JSON.stringify(output.item.data),/99999/);assert.equal(output.item.data.businessDate,undefined);
    });
    await t.test('saved input snapshots survive later metric corrections; ID-only legacy analyses honestly label current-linked evidence',async()=>{
      await updateRecord('metrics',metric.id,{values:{views:'25.0K',followers:88,unknown:null}},metric.revision,owner);const current=await getRecord('analyses',analysis.id,owner),derived=await deriveAnalysisAction(owner,body(current,'task','old-input'));
      const evidence=derived.item.data.analysisSnapshot as any;assert.equal(evidence.metricsEvidence,'analysis-input');assert.equal(evidence.metrics[0].revision,1);assert.equal(evidence.metrics[0].data.values.followers,0);assert.equal(evidence.metrics[0].data.values.views,'24.6K');
      const idOnly=await createRecord('analyses',{title:'Fixture original input version not recorded',accountId:account.id,metricIds:[metric.id],sourceDate:'2026-10-09'},owner),linked=await deriveAnalysisAction(owner,body(idOnly,'task','id-only'));
      const linkedEvidence=linked.item.data.analysisSnapshot as any;assert.equal(linkedEvidence.metricsEvidence,'linked-at-action-unverified');assert.equal(linkedEvidence.metrics[0].revision,2);assert.match(String(linked.item.data.notes),/未记录当时版本/);
    });
    await t.test('frozen evidence remains directly inspectable and separately labeled after the source analysis changes',()=>{
      const html=renderToStaticMarkup(React.createElement(AnalysisEvidence,{data:project!.data,navigate:()=>{}}));assert.match(html,/定位原分析/);assert.match(html,/查看已保存的分析与指标依据/);assert.match(html,/Original conclusions, distinct from raw metrics/);assert.match(html,/2026-10-09/);assert.match(html,/24.6K/);assert.match(html,/approximate/);assert.match(html,/输入快照/);assert.doesNotMatch(html,/A concurrent source revision|25.0K/);
      const legacy=renderToStaticMarkup(React.createElement(AnalysisEvidence,{data:{analysisId:'fixture-old',analysisSnapshot:{analysis:{id:'fixture-old',revision:1,data:{body:'Legacy retained body.',sourceDate:'2026-10-09'}},metrics:[],metricsEvidence:'not-linked'}},navigate:()=>{}}));assert.match(legacy,/未逐条关联指标/);assert.match(legacy,/Legacy retained body/);
    });
    await t.test('REST and official MCP enforce source reads plus only the selected target write without adding accounts/target reads',async()=>{
      const current=await getRecord('analyses',analysis.id,owner),agent=await createAgent(owner,{name:'Fixture task-only author',scopes:['mcp:use','analyses:read','metrics:read','tasks:write']}),headers={Authorization:'Bearer '+agent.token};
      const client=new Client({name:'analysis-action-fixture',version:'1'});clients.push(client);await client.connect(new StreamableHTTPClientTransport(new URL(base+'/api/mcp'),{requestInit:{headers},fetch:async(input,init)=>handleWorkbenchMcp(new Request(input,init))}));
      const tools=(await client.listTools()).tools,tool=tools.find(tool=>tool.name==='derive_analysis')!;assert.ok(tool);assert.deepEqual((tool.inputSchema.properties as any).target.enum,['task']);assert.equal(tools.some(tool=>tool.name==='list_accounts'),false);assert.equal(tools.some(tool=>tool.name==='list_tasks'),false);
      const input=body(current,'task','mcp'),first=await client.callTool({name:'derive_analysis',arguments:input}),second=await client.callTool({name:'derive_analysis',arguments:input});assert.equal(first.isError,undefined);assert.equal((first.structuredContent as any).item.id,(second.structuredContent as any).item.id);
      const lacking=await createAgent(owner,{name:'Missing metrics read fixture',scopes:['analyses:read','tasks:write']}),denied=await request(body(current,'task','denied'),{Authorization:'Bearer '+lacking.token});assert.equal(denied.status,403);assert.equal((await request(body(current,'project','wrong-target'),headers)).status,403);assert.equal((await request(body(current,'task','anonymous'))).status,401);
      const forged=await request({...body(current,'task','forged'),type:'publish',scheduledAt:'2026-10-29'},{Cookie:cookie});assert.equal(forged.status,400);
    });
    await t.test('new source relations are validated and business backup restores their exact historical snapshot',async()=>{
      const item={...project!,id:'fixture-restored-analysis-project',revision:1},backup={version:1,records:{projects:[item]}},preview=await previewBackup(owner,backup);assert.equal(preview.canRestore,true);await restoreBackup(owner,{backup,previewHash:preview.previewHash});const restored=await getRecord('projects',item.id,owner);assert.deepEqual(restored.data.analysisSnapshot,item.data.analysisSnapshot);
      const invalid=await previewBackup(owner,{version:1,records:{projects:[{...item,id:'fixture-missing-analysis',data:{...item.data,analysisId:'fixture-missing-source'}}]}});assert.equal(invalid.canRestore,false);
      await assert.rejects(()=>createRecord('tasks',{title:'Invalid source fixture',type:'operation',analysisId:'fixture-missing-source'},owner),isCode('missing_reference'));
      const gone=await createRecord('metrics',{accountId:account.id,values:{followers:1}},owner),source=await createRecord('analyses',{title:'Missing later metric fixture',accountId:account.id,metricIds:[gone.id]},owner);await deleteRecord('metrics',gone.id,gone.revision,owner);await assert.rejects(()=>deriveAnalysisAction(owner,body(source,'topic','missing-metric')),isCode('not_found'));
    });
  }finally{for(const client of clients)await client.close();const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};await(await state.readerEmbedded)?.close();delete state.readerEmbedded;}
});
