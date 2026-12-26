import {listenFetchFixture} from './helpers/fetch-fixture';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {createRecord,getRecord,updateRecord} from '../src/lib/workbench/records';
import {preparePublicationBatch,getPublicationBatch,listPublicationBatches,startPublicationBatchRow,reconcilePublicationBatchRow} from '../src/lib/workbench/publication-batches';
import {executePublicationTask,preparePublication} from '../src/lib/workbench/publishing';
import {possibleInstants} from '../src/lib/workbench/zoned-time';
import type {Actor} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});
process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','batch-publication-test-'));
process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');Object.assign(process.env,{NODE_ENV:'test'});
const owner:Actor={id:'batch-owner',type:'owner',name:'Batch fixture',scopes:['*']};
const agent:Actor={id:'batch-agent',type:'agent',name:'Agent',scopes:['*']};

test('batch preparation is local-only, durable, bounded and explicitly claimed before any write',async t=>{
  let requests=0,writes=0,drop=false,onCapability:(()=>Promise<void>)|undefined;
  const server=createServer(async(req,res)=>{requests++;if(req.url==='/capabilities'){if(onCapability){const action=onCapability;onCapability=undefined;await action();}res.setHeader('Content-Type','application/json');res.end(JSON.stringify({protocol:'reader-publisher-v1',platforms:['wordpress'],actions:['draft','publish']}));return;}if(req.method==='POST'&&req.url==='/publications'){writes++;if(drop){req.socket.destroy();return;}res.setHeader('Content-Type','application/json');res.end(JSON.stringify({id:'fixture-'+writes,status:'published'}));return;}res.writeHead(404);res.end();});
  await listenFetchFixture(server);const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
  try{
    const connector=await createRecord('connectors',{name:'Fixture publisher',transport:'http',baseUrl:base,timeoutMs:1000},owner);
    const account=await createRecord('accounts',{name:'Fixture account',platform:'wordpress',connectorId:connector.id,timezone:'Asia/Shanghai'},owner);
    const project=await createRecord('projects',{title:'Fixture project'},owner);
    const v1=await createRecord('variants',{projectId:project.id,platform:'wordpress',title:'First',body:'First body'},owner);
    const v2=await createRecord('variants',{projectId:project.id,platform:'wordpress',title:'Second',body:'Second body'},owner);
    const input={projectId:project.id,idempotencyKey:'batch-fixture-0001',rows:[{variantId:v1.id,revision:v1.revision,accountId:account.id,action:'publish'},{variantId:v2.id,revision:v2.revision,accountId:account.id,action:'draft'}]};
    const first=await preparePublicationBatch(owner,input),b=first.batch;
    await t.test('preview freezes real selected records without touching connector and replays idempotently',async()=>{
      assert.equal(requests,0);assert.equal(writes,0);assert.equal(b.rows.length,2);assert.equal(b.rows[0].snapshot.body,'First body');assert.equal(b.rows[0].status,'prepared');
      const same=await preparePublicationBatch(owner,input);assert.equal(same.batch.id,b.id);
      await assert.rejects(()=>preparePublicationBatch(owner,{...input,rows:[input.rows[1]]}),(e:any)=>e.code==='idempotency_conflict');
      const listed=(await listPublicationBatches(owner,project.id)).batches[0];assert.equal(listed.id,b.id);assert.equal('snapshot' in listed.rows[0],false);
      await assert.rejects(()=>preparePublicationBatch(agent,input),(e:any)=>e.code==='owner_required');
      await assert.rejects(()=>getPublicationBatch(agent,b.id),(e:any)=>e.code==='owner_required');
      await assert.rejects(()=>executePublicationTask(b.id,owner));
      assert.equal(requests,0);
    });
    await t.test('generic manual variants support explicit Douyin and Xiaohongshu manual tasks only',async()=>{
      const variant=await createRecord('variants',{projectId:project.id,platform:'manual',title:'Manual fixture',body:'Text'},owner),a=await createRecord('accounts',{name:'Douyin',platform:'douyin'},owner),b=await createRecord('accounts',{name:'Xiaohongshu',platform:'xiaohongshu'},owner);
      const request={projectId:project.id,idempotencyKey:'batch-manual-platforms',rows:[a,b].map(account=>({variantId:variant.id,revision:variant.revision,accountId:account.id,action:'manual'}))};const before=requests;
      const plan=(await preparePublicationBatch(owner,request)).batch,first=await startPublicationBatchRow(owner,plan.id,'row-1',{batchRevision:plan.revision,confirmed:true}),second=await startPublicationBatchRow(owner,plan.id,'row-2',{batchRevision:first.batch.revision,confirmed:true});
      assert.equal(first.batch.rows[0].taskStatus,'manual');assert.equal(second.batch.rows[1].taskStatus,'manual');assert.equal(requests,before);
      await assert.rejects(()=>preparePublicationBatch(owner,{...request,idempotencyKey:'batch-invalid-direct-manual',rows:[{...request.rows[0],action:'publish'}]}),(e:any)=>e.code==='platform_mismatch');
      await assert.rejects(()=>preparePublication(owner,{variantId:variant.id,revision:variant.revision,accountId:a.id,action:'publish'}),(e:any)=>e.code==='platform_mismatch');assert.equal(requests,before);
    });
    await t.test('unreviewed imported materials are blocked locally except for a manual task',async()=>{
      const variant=await createRecord('variants',{projectId:project.id,platform:'wordpress',title:'Imported',body:'Fixture',editorImport:{requiresMaterials:true}},owner);const before=requests;
      const item={variantId:variant.id,revision:variant.revision,accountId:account.id};
      await assert.rejects(()=>preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'batch-import-unreviewed',rows:[{...item,action:'draft'}]}),(e:any)=>e.code==='publication_materials_required');
      const plan=(await preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'batch-import-manual',rows:[{...item,action:'manual'}]})).batch;const result=await startPublicationBatchRow(owner,plan.id,'row-1',{batchRevision:plan.revision,confirmed:true});assert.equal(result.batch.rows[0].taskStatus,'manual');assert.equal(requests,before);
    });
    await t.test('explicit row CAS allows only one concurrent external publication',async()=>{
      const settled=await Promise.allSettled([startPublicationBatchRow(owner,b.id,'row-1',{batchRevision:b.revision,confirmed:true}),startPublicationBatchRow(owner,b.id,'row-1',{batchRevision:b.revision,confirmed:true})]);
      assert.equal(settled.filter(x=>x.status==='fulfilled').length,1);assert.equal(writes,1);
      const current=(await getPublicationBatch(owner,b.id)).batch;assert.equal(current.rows[0].status,'complete');assert.equal(current.rows[0].taskStatus,'published');assert.equal(current.rows[1].status,'prepared');
      await assert.rejects(()=>startPublicationBatchRow(owner,b.id,'row-1',{batchRevision:current.revision,confirmed:true}),(e:any)=>e.code==='batch_row_not_startable');assert.equal(writes,1);
    });
    await t.test('another batch returns the existing task without contacting or executing the connector again',async()=>{
      const duplicate=(await preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'batch-fixture-duplicate',rows:[input.rows[0]]})).batch;const before=requests;
      const result=await startPublicationBatchRow(owner,duplicate.id,'row-1',{batchRevision:duplicate.revision,confirmed:true});
      assert.match(String(result.message),/已有相同发布任务/);assert.equal(result.batch.rows[0].taskStatus,'published');assert.equal(requests,before);assert.equal(writes,1);
    });
    await t.test('existing queued or partially failed tasks remain uncertain and are never restarted',async()=>{
      let task=await getRecord('tasks',b.rows[0].taskId,owner);task=await updateRecord('tasks',task.id,{status:'queued'},task.revision,owner,{allowPublicationMutation:true});
      const pending=(await preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'batch-existing-queued',rows:[input.rows[0]]})).batch;const before=requests;
      const first=await startPublicationBatchRow(owner,pending.id,'row-1',{batchRevision:pending.revision,confirmed:true});assert.equal(first.batch.rows[0].status,'uncertain');assert.equal(first.batch.rows[0].taskStatus,'queued');assert.equal(requests,before);assert.equal(writes,1);
      task=await updateRecord('tasks',task.id,{status:'failed',partialResults:[{remoteId:'fixture-partial'}]},task.revision,owner,{allowPublicationMutation:true});
      const partial=(await preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'batch-existing-partial',rows:[input.rows[0]]})).batch;const second=await startPublicationBatchRow(owner,partial.id,'row-1',{batchRevision:partial.revision,confirmed:true});assert.equal(second.batch.rows[0].status,'uncertain');assert.equal(second.batch.rows[0].taskStatus,'failed');assert.equal(requests,before);assert.equal(writes,1);
    });
    await t.test('a source revision changed during connector preflight prevents task creation and external write',async()=>{
      const account3=await createRecord('accounts',{name:'Concurrent account',platform:'wordpress',connectorId:connector.id},owner),variant3=await createRecord('variants',{projectId:project.id,platform:'wordpress',title:'Concurrent',body:'Original'},owner);
      const plan=(await preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'batch-fixture-concurrent',rows:[{variantId:variant3.id,revision:variant3.revision,accountId:account3.id,action:'publish'}]})).batch;
      onCapability=async()=>{await updateRecord('accounts',account3.id,{name:'Changed during preflight'},account3.revision,owner);};const before=writes;
      const result=await startPublicationBatchRow(owner,plan.id,'row-1',{batchRevision:plan.revision,confirmed:true});assert.equal(result.batch.rows[0].status,'uncertain');assert.equal(writes,before);
      await assert.rejects(()=>getRecord('tasks',plan.rows[0].taskId,owner),(e:any)=>e.status===404);
    });
    await t.test('explicit reconciliation retires an unclaimed row and prevents a late start with the old revision',async()=>{
      const plan=(await preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'batch-unclaimed-response',rows:[{variantId:v2.id,revision:v2.revision,accountId:account.id,action:'manual'}]})).batch;const before=requests;
      const checked=await reconcilePublicationBatchRow(owner,plan.id,'row-1',{batchRevision:plan.revision,confirmed:true});assert.equal(checked.batch.rows[0].status,'uncertain');assert.match(checked.message,/仍可能继续/);
      await assert.rejects(()=>startPublicationBatchRow(owner,plan.id,'row-1',{batchRevision:plan.revision,confirmed:true}),(e:any)=>e.code==='revision_conflict');assert.equal(requests,before);
    });
    await t.test('reconciliation never resends a still-running request and releases other rows only after explicit confirmation',async()=>{
      const firstVariant=await createRecord('variants',{projectId:project.id,platform:'wordpress',title:'Delayed',body:'Approved'},owner),secondVariant=await createRecord('variants',{projectId:project.id,platform:'wordpress',title:'Manual',body:'Manual'},owner);
      const plan=(await preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'batch-delayed-request',rows:[{variantId:firstVariant.id,revision:firstVariant.revision,accountId:account.id,action:'publish'},{variantId:secondVariant.id,revision:secondVariant.revision,accountId:account.id,action:'manual'}]})).batch;
      let entered!:()=>void,release!:()=>void;const observed=new Promise<void>(resolve=>{entered=resolve;}),barrier=new Promise<void>(resolve=>{release=resolve;});onCapability=async()=>{entered();await barrier;};
      const delayed=startPublicationBatchRow(owner,plan.id,'row-1',{batchRevision:plan.revision,confirmed:true}).catch(e=>e);await observed;
      try{
        const inFlight=(await getPublicationBatch(owner,plan.id)).batch;assert.equal(inFlight.rows[0].status,'starting');const before=requests;
        const checked=await reconcilePublicationBatchRow(owner,plan.id,'row-1',{batchRevision:inFlight.revision,confirmed:true});assert.equal(checked.batch.rows[0].status,'uncertain');assert.match(checked.message,/仍可能继续/);assert.equal(requests,before);
        const other=await startPublicationBatchRow(owner,plan.id,'row-2',{batchRevision:checked.batch.revision,confirmed:true});assert.equal(other.batch.rows[1].status,'complete');assert.equal(other.batch.rows[1].taskStatus,'manual');assert.equal(requests,before);
      }finally{release();}
      const late=await delayed;assert.equal((late as any).code,'batch_result_unknown');const beforeRecheck=requests,latest=(await getPublicationBatch(owner,plan.id)).batch;
      const checkedAgain=await reconcilePublicationBatchRow(owner,plan.id,'row-1',{batchRevision:latest.revision,confirmed:true});assert.equal(checkedAgain.batch.rows[0].status,'complete');assert.equal(checkedAgain.batch.rows[0].taskStatus,'published');assert.equal(requests,beforeRecheck);
    });
    await t.test('editing a variant after creating a scheduled task leaves its approved frozen body intact',async()=>{
      const variant4=await createRecord('variants',{projectId:project.id,platform:'wordpress',title:'Scheduled',body:'Approved original'},owner),scheduledAt=new Date(Date.now()+120000).toISOString();
      const plan=(await preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'batch-fixture-schedule',rows:[{variantId:variant4.id,revision:variant4.revision,accountId:account.id,action:'schedule',scheduledAt}]})).batch;
      const result=await startPublicationBatchRow(owner,plan.id,'row-1',{batchRevision:plan.revision,confirmed:true});assert.equal(result.batch.rows[0].taskStatus,'scheduled');
      await updateRecord('variants',variant4.id,{body:'Later edit'},variant4.revision,owner);const task=await getRecord('tasks',plan.rows[0].taskId,owner);assert.equal((task.data.snapshot as any).body,'Approved original');assert.equal(task.data.status,'scheduled');
    });
    await t.test('ambiguous local schedules require and preserve the selected DST occurrence',async()=>{
      const year=new Date().getUTCFullYear()+1,firstSunday=1+(7-new Date(Date.UTC(year,10,1)).getUTCDay())%7,local=`${year}-11-${String(firstSunday).padStart(2,'0')}T01:30`,instants=possibleInstants(local,'America/New_York');assert.equal(instants.length,2);
      const variant=await createRecord('variants',{projectId:project.id,platform:'wordpress',title:'DST',body:'Scheduled'},owner),target=await createRecord('accounts',{name:'DST fixture',platform:'wordpress',connectorId:connector.id,timezone:'America/New_York'},owner);
      const item={variantId:variant.id,revision:variant.revision,accountId:target.id,action:'schedule',scheduledAt:instants[0],scheduleLocalTime:local};
      await assert.rejects(()=>preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'batch-dst-missing-choice',rows:[item]}),(e:any)=>e.code==='invalid_schedule');
      const plan=(await preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'batch-dst-choices',rows:[{...item,scheduleDisambiguation:'earlier'},{...item,scheduledAt:instants[1],scheduleDisambiguation:'later'}]})).batch;
      const first=await startPublicationBatchRow(owner,plan.id,'row-1',{batchRevision:plan.revision,confirmed:true}),second=await startPublicationBatchRow(owner,plan.id,'row-2',{batchRevision:first.batch.revision,confirmed:true});
      assert.equal(first.batch.rows[0].taskStatus,'scheduled');assert.equal(second.batch.rows[1].taskStatus,'scheduled');assert.equal(first.batch.rows[0].scheduledAt,instants[0]);assert.equal(second.batch.rows[1].scheduledAt,instants[1]);
    });
    await t.test('changed account is blocked before contacting the new connector',async()=>{
      const c2=await createRecord('connectors',{name:'Different connector',transport:'http',baseUrl:base},owner);await updateRecord('accounts',account.id,{connectorId:c2.id},account.revision,owner);const before=requests,beforeWrites=writes;
      const current=(await getPublicationBatch(owner,b.id)).batch;const attempt=await startPublicationBatchRow(owner,b.id,'row-2',{batchRevision:current.revision,confirmed:true});
      assert.equal(attempt.batch.rows[1].status,'failed');assert.match(String(attempt.message),/已变化/);assert.equal(requests,before);assert.equal(writes,beforeWrites);
      const changedTarget=(await preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'batch-changed-target',rows:[input.rows[0]]})).batch;
      const existing=await startPublicationBatchRow(owner,changedTarget.id,'row-1',{batchRevision:changedTarget.revision,confirmed:true});assert.equal(existing.batch.rows[0].status,'uncertain');assert.match(String(existing.message),/连接器/);assert.equal(requests,before);assert.equal(writes,beforeWrites);
      const recheck=await reconcilePublicationBatchRow(owner,changedTarget.id,'row-1',{batchRevision:existing.batch.revision,confirmed:true});assert.equal(recheck.batch.rows[0].status,'uncertain');assert.equal(requests,before);
    });
    await t.test('a lost remote response leaves an uncertain task and never retries automatically',async()=>{
      const account2=await createRecord('accounts',{name:'Other fixture',platform:'wordpress',connectorId:connector.id},owner);
      const plan=(await preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'batch-fixture-0002',rows:[{variantId:v2.id,revision:v2.revision,accountId:account2.id,action:'publish'}]})).batch;
      drop=true;const result=await startPublicationBatchRow(owner,plan.id,'row-1',{batchRevision:plan.revision,confirmed:true});assert.equal(result.batch.rows[0].status,'uncertain');const after=writes;
      const latest=(await getPublicationBatch(owner,plan.id)).batch;await assert.rejects(()=>startPublicationBatchRow(owner,plan.id,'row-1',{batchRevision:latest.revision,confirmed:true}),(e:any)=>e.code==='batch_row_not_startable');assert.equal(writes,after);
      const persisted=await getRecord('tasks',latest.rows[0].taskId,owner);assert.equal(persisted.data.status,'uncertain');
    });
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
