import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {query} from '../src/lib/db';
import {defaultExecutionPolicy,finishExecution,getExecutionNotifications,getExecutionPolicy,getExecutionUsage,reserveExecution,updateExecutionNotifications,updateExecutionPolicy,type ExecutionPolicy,type ExecutionReceipt} from '../src/lib/workbench/execution-policy';
import type {Actor} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-execution-policy-'));Object.assign(process.env,{NODE_ENV:'test'});
const owner:Actor={id:'execution-policy-owner',type:'owner',name:'Execution fixture',scopes:['*']},agent:Actor={id:'execution-policy-agent',type:'agent',name:'Execution Agent fixture',scopes:['projects:write']};
let clock=Date.parse('2026-10-28T12:00:00Z');const now=()=>clock,clockOption={now};
const reserve=(maxTokens=50,resourceId='fixture-model',task:'creation'|'summary'|'analysis'|'collection'='creation')=>reserveExecution(owner,{task,resourceId,maxTokens},clockOption);
const finish=(receipt:ExecutionReceipt,input:Parameters<typeof finishExecution>[1])=>finishExecution(receipt,input,clockOption);
async function reset(change?:(policy:ExecutionPolicy)=>void){const current=await getExecutionPolicy(owner),policy=defaultExecutionPolicy();change?.(policy);await updateExecutionPolicy(owner,{revision:current.revision,policy});await query('DELETE FROM wb_execution_usage');await query('DELETE FROM wb_execution_notifications');}
const rejected=(code:string)=>(error:unknown)=>(error as {code:string}).code===code;

test('persistent execution policy reserves atomically and keeps usage distinct from estimates and notifications',async(t)=>{
  try{
    await t.test('default is unlimited; settings are Owner-only and revision protected',async()=>{
      const initial=await getExecutionPolicy(owner);assert.equal(initial.timezone,'UTC');assert.equal(initial.policy.tasks.creation.day.tokens,null);assert.equal(initial.policy.tasks.collection.month.calls,null);
      for(const operation of [()=>getExecutionPolicy(agent),()=>getExecutionUsage(agent),()=>getExecutionNotifications(agent),()=>updateExecutionPolicy(agent,{revision:initial.revision,policy:initial.policy})])await assert.rejects(operation,rejected('owner_required'));
      const bad=structuredClone(initial.policy);bad.tasks.creation.day.calls=-1;await assert.rejects(()=>updateExecutionPolicy(owner,{revision:initial.revision,policy:bad}),rejected('execution_policy_invalid'));
      await updateExecutionPolicy(owner,{revision:initial.revision,policy:initial.policy});await assert.rejects(()=>updateExecutionPolicy(owner,{revision:initial.revision,policy:initial.policy}),rejected('revision_conflict'));
      const receipt=await reserveExecution(agent,{task:'creation',resourceId:'fixture-model',maxTokens:100},clockOption),saved=await finish(receipt,{status:'succeeded',usage:{prompt_tokens:11,completion_tokens:9,total_tokens:20}});assert.equal(saved.actualTokens,20);assert.equal(saved.reservedTokens,100);assert.equal(saved.actorId,agent.id);assert.equal(saved.usageStatus,'reported');
      assert.equal(JSON.stringify(await getExecutionUsage(owner,{},clockOption)).includes(receipt.token),false);
    });
    await t.test('single limits block before the remote boundary and persist blocked attempts without consuming calls',async()=>{
      await reset(policy=>{policy.tasks.creation.single.tokens=50;});let remoteCalls=0;
      try{await reserve(51);remoteCalls++;}catch(error){assert.equal((error as {code:string}).code,'execution_budget_exceeded');}assert.equal(remoteCalls,0);
      await assert.rejects(()=>reserveExecution(owner,{task:'creation',resourceId:'fixture-model'},clockOption),rejected('execution_token_bound_required'));
      let usage=await getExecutionUsage(owner,{},clockOption);assert.equal(usage.items.length,2);assert.ok(usage.items.every(item=>item.status==='blocked'));assert.equal(usage.summary.day.byTask.creation.calls,0);
      const r=await reserve(40);await finish(r,{status:'succeeded',usage:{input_tokens:10,output_tokens:10}});usage=await getExecutionUsage(owner,{},clockOption);assert.equal(usage.summary.day.byTask.creation.actualTokens,20);
      await reset(policy=>{policy.tasks.collection.single.calls=0;});await assert.rejects(()=>reserve(0,'fixture-feed','collection'),rejected('execution_budget_exceeded'));
    });
    await t.test('independent concurrent reservations cannot oversubscribe daily call or token capacity',async()=>{
      await reset(policy=>{policy.tasks.creation.day.calls=2;policy.tasks.creation.day.tokens=100;});
      const attempts=await Promise.allSettled([reserve(60),reserve(60)]);const allowed=attempts.filter((item):item is PromiseFulfilledResult<ExecutionReceipt>=>item.status==='fulfilled');assert.equal(allowed.length,1);assert.equal(attempts.filter(item=>item.status==='rejected').length,1);
      let summary=(await getExecutionUsage(owner,{},clockOption)).summary.day.byTask.creation;assert.equal(summary.calls,1);assert.equal(summary.reservedTokens,60);assert.equal(summary.actualTokens,0);
      await finish(allowed[0].value,{status:'succeeded',usage:{total_tokens:20}});const second=await reserve(60);await assert.rejects(()=>reserve(1),rejected('execution_budget_exceeded'));
      await finish(second,{status:'succeeded',usage:{total_tokens:30}});summary=(await getExecutionUsage(owner,{},clockOption)).summary.day.byTask.creation;assert.equal(summary.calls,2);assert.equal(summary.actualTokens,50);assert.equal(summary.reservedTokens,0);
    });
    await t.test('UTC daily and monthly windows count execution starts rather than late finish time',async()=>{
      await reset(policy=>{policy.tasks.analysis.day.calls=1;policy.tasks.analysis.month.calls=2;});clock=Date.parse('2026-10-29T23:59:00Z');const first=await reserve(10,'fixture-analysis','analysis');clock+=120000;await finish(first,{status:'succeeded',usage:{total_tokens:5}});
      const dayTwo=await reserve(10,'fixture-analysis','analysis');await assert.rejects(()=>reserve(10,'fixture-analysis','analysis'),rejected('execution_budget_exceeded'));await finish(dayTwo,{status:'succeeded',usage:{total_tokens:5}});
      clock=Date.parse('2026-10-31T23:00:00Z');await assert.rejects(()=>reserve(10,'fixture-analysis','analysis'),error=>(error as {details:{period:string}}).details.period==='month');clock=Date.parse('2026-11-01T00:00:00Z');assert.ok((await reserve(10,'fixture-analysis','analysis')).id);
      const summary=(await getExecutionUsage(owner,{},clockOption)).summary;assert.equal(summary.day.key,'2026-11-01');assert.equal(summary.month.key,'2026-11-01');assert.equal(summary.month.byTask.analysis.calls,1);
      await reset(policy=>{policy.tasks.summary.month.tokens=100;});await finish(await reserve(60,'fixture-monthly-tokens','summary'),{status:'succeeded',usage:{total_tokens:40}});clock=Date.parse('2026-11-02T00:00:00Z');await assert.rejects(()=>reserve(70,'fixture-monthly-tokens','summary'),error=>{const details=(error as {details:{period:string;metric:string}}).details;return details.period==='month'&&details.metric==='tokens';});clock=Date.parse('2026-12-01T00:00:00Z');assert.ok((await reserve(70,'fixture-monthly-tokens','summary')).id);
    });
    await t.test('missing usage remains unreported and holds the declared upper bound without fabricating actual spend',async()=>{
      await reset(policy=>{policy.tasks.summary.day.tokens=100;});const unknown=await reserve(60,'fixture-summary','summary');const finished=await finish(unknown,{status:'succeeded'});assert.equal(finished.actualTokens,null);assert.equal(finished.usageStatus,'unreported');assert.equal(finished.reservedTokens,60);
      await assert.rejects(()=>reserve(50,'fixture-summary','summary'),rejected('execution_budget_exceeded'));const summary=(await getExecutionUsage(owner,{},clockOption)).summary.day.byTask.summary;assert.equal(summary.actualTokens,0);assert.equal(summary.unreportedHeldTokens,60);assert.equal(summary.unreportedExecutions,1);
      const collection=await reserve(0,'fixture-rss','collection');assert.equal((await finish(collection,{status:'succeeded'})).usageStatus,'not_applicable');
    });
    await t.test('finish validates receipts and usage; duplicates cannot double-account or alter settled facts',async()=>{
      await reset();const r=await reserve(100);await assert.rejects(()=>finish({...r,token:'not-the-real-receipt'},{status:'succeeded',usage:{total_tokens:20}}),rejected('execution_receipt_invalid'));
      await assert.rejects(()=>finish(r,{status:'succeeded',usage:{total_tokens:-1}}),rejected('execution_usage_invalid'));await assert.rejects(()=>finish(r,{status:'succeeded',usage:{total_tokens:5,input_tokens:5,output_tokens:5}}),rejected('execution_usage_invalid'));
      const complete=await finish(r,{status:'succeeded',usage:{total_tokens:20}}),repeat=await finish(r,{status:'succeeded',usage:{total_tokens:20}});assert.deepEqual(repeat,complete);await assert.rejects(()=>finish(r,{status:'failed',errorCode:'upstream_failed'}),rejected('execution_already_finished'));
      assert.equal((await getExecutionUsage(owner,{},clockOption)).summary.day.byTask.creation.actualTokens,20);
    });
    await t.test('same fault merges, read state survives repeats, and a real success recovers the original incident',async()=>{
      await reset();for(let i=0;i<2;i++)await finish(await reserve(50),{status:'failed',errorCode:'upstream_failed',message:'SECRET_PROVIDER_DIAGNOSTIC'});
      let notices=await getExecutionNotifications(owner);assert.equal(notices.items.length,1);assert.equal(notices.items[0].failureCount,2);assert.equal(notices.unreadCount,1);assert.equal(JSON.stringify(notices).includes('SECRET'),false);
      const id=notices.items[0].id;await updateExecutionNotifications(owner,{id,read:true});await finish(await reserve(50),{status:'failed',errorCode:'upstream_failed'});notices=await getExecutionNotifications(owner);assert.equal(notices.unreadCount,0);assert.equal(notices.items[0].failureCount,3);
      await finish(await reserve(50),{status:'succeeded',usage:{total_tokens:10}});notices=await getExecutionNotifications(owner);assert.equal(notices.items[0].id,id);assert.equal(notices.items[0].status,'recovered');assert.equal(notices.unreadCount,1);
      await finish(await reserve(50),{status:'failed',errorCode:'upstream_failed'});notices=await getExecutionNotifications(owner);assert.equal(notices.items[0].episode,2);assert.equal(notices.items[0].failureCount,4);assert.equal(notices.items[0].status,'open');
    });
    await t.test('failure/recovery/in-app switches retain real history without unsolicited external notification',async()=>{
      await reset(policy=>{policy.notifications.failure=false;policy.notifications.recovery=false;});await finish(await reserve(50),{status:'failed',errorCode:'muted_failure'});let notices=await getExecutionNotifications(owner);assert.equal(notices.items.length,1);assert.equal(notices.unreadCount,0);await finish(await reserve(50),{status:'succeeded',usage:{total_tokens:10}});assert.equal((await getExecutionNotifications(owner)).unreadCount,0);
      let current=await getExecutionPolicy(owner);current.policy.notifications.failure=true;current.policy.notifications.inApp=false;await updateExecutionPolicy(owner,{revision:current.revision,policy:current.policy});await finish(await reserve(50),{status:'failed',errorCode:'muted_failure'});notices=await getExecutionNotifications(owner);assert.equal(notices.unreadCount,0);assert.equal(notices.items[0].status,'open');
      current=await getExecutionPolicy(owner);current.policy.notifications.inApp=true;await updateExecutionPolicy(owner,{revision:current.revision,policy:current.policy});await finish(await reserve(50),{status:'failed',errorCode:'muted_failure'});assert.equal((await getExecutionNotifications(owner)).unreadCount,1);
    });
    await t.test('provider overrun is honestly recorded and future reservations use reported totals',async()=>{
      await reset(policy=>{policy.tasks.creation.day.tokens=100;});const recorded=await finish(await reserve(50),{status:'succeeded',usage:{total_tokens:80,apiKey:'SECRET_NOT_STORED'},message:'SECRET_NOT_STORED'});assert.equal(recorded.overrun,true);assert.equal(recorded.actualTokens,80);await assert.rejects(()=>reserve(30),rejected('execution_budget_exceeded'));
      const notices=await getExecutionNotifications(owner);assert.ok(notices.items.some(item=>item.errorCode==='execution_token_overrun'));const usage=await getExecutionUsage(owner,{},clockOption);assert.equal(usage.summary.day.byTask.creation.actualTokens,80);assert.equal(JSON.stringify(usage).includes('SECRET'),false);
    });
  }finally{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};await(await state.readerEmbedded)?.close();state.readerEmbedded=undefined;}
});
