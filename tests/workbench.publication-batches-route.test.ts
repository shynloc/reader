import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {GET,POST} from '../src/app/api/workbench/[...path]/route';
import {createAgent,requireActor,setupOwner} from '../src/lib/workbench/auth';
import {createRecord} from '../src/lib/workbench/records';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','batch-owner-test-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');Object.assign(process.env,{NODE_ENV:'test',APP_URL:'http://127.0.0.1:4177'});
test('batch HTTP requires the currently authenticated owner for reads and each mutation',async()=>{
  const origin='http://127.0.0.1:4177';const setup=await setupOwner(new Request(origin+'/api/workbench/auth/setup',{method:'POST',headers:{origin}}),{email:'batch-owner@example.test',name:'Fixture',password:'Only fixture password 2026!'}),cookie=setup.cookie.split(';')[0],owner=await requireActor(new Request(origin+'/api/workbench/bootstrap',{headers:{cookie}}));
  const agent=await createAgent(owner,{name:'Agent fixture',scopes:['tasks:read','variants:read','accounts:read']});
  const project=await createRecord('projects',{title:'Fixture project'},owner),account=await createRecord('accounts',{name:'Fixture account',platform:'wordpress'},owner),variant=await createRecord('variants',{projectId:project.id,platform:'wordpress',title:'Fixture',body:'Fixture body'},owner);
  const payload={projectId:project.id,idempotencyKey:'route-fixture-key-0001',rows:[{variantId:variant.id,revision:variant.revision,accountId:account.id,action:'manual'}]},path=['publication-batches'];
  const post=(headers:Record<string,string>)=>POST(new Request(origin+'/api/workbench/publication-batches',{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(payload)}),{params:Promise.resolve({path})});
  const list=(headers:Record<string,string>)=>GET(new Request(origin+'/api/workbench/publication-batches?projectId='+project.id,{headers}),{params:Promise.resolve({path})});
  try{
    assert.equal((await post({cookie,origin})).status,409);assert.equal((await list({cookie})).status,409);
    assert.equal((await post({authorization:'Bearer '+agent.token,'x-workbench-expected-owner':owner.id})).status,409);
    assert.equal((await list({authorization:'Bearer '+agent.token,'x-workbench-expected-owner':owner.id})).status,409);
    const headers={cookie,origin,'x-workbench-expected-owner':owner.id};const made=await post(headers);assert.equal(made.status,200);const result=await made.json();assert.equal(result.batch.rows[0].status,'prepared');
    const listing=await list(headers);assert.equal(listing.status,200);assert.equal((await listing.json()).batches[0].id,result.batch.id);
    const rowPath=['publication-batches',result.batch.id,'rows','row-1','start'];const started=await POST(new Request(origin+'/api/workbench/publication-batches/'+result.batch.id+'/rows/row-1/start',{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify({batchRevision:result.batch.revision,confirmed:true})}),{params:Promise.resolve({path:rowPath})});assert.equal(started.status,200);const taskId=(await started.json()).batch.rows[0].taskId,taskPath=['records','tasks',taskId];
    const taskGet=(taskHeaders:Record<string,string>)=>GET(new Request(origin+'/api/workbench/records/tasks/'+taskId,{headers:taskHeaders}),{params:Promise.resolve({path:taskPath})});
    assert.equal((await taskGet({authorization:'Bearer '+agent.token,'x-workbench-expected-owner':owner.id})).status,409);assert.equal((await taskGet({cookie,'x-workbench-expected-owner':'other-owner'})).status,409);assert.equal((await taskGet({cookie,'x-workbench-expected-owner':owner.id})).status,200);assert.equal((await taskGet({cookie})).status,200);
    const second=await POST(new Request(origin+'/api/workbench/publication-batches',{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify({...payload,idempotencyKey:'route-fixture-key-0002'})}),{params:Promise.resolve({path})});const prepared=(await second.json()).batch,reconcilePath=['publication-batches',prepared.id,'rows','row-1','reconcile'];
    const reconcile=(reconcileHeaders:Record<string,string>)=>POST(new Request(origin+'/api/workbench/publication-batches/'+prepared.id+'/rows/row-1/reconcile',{method:'POST',headers:{'content-type':'application/json',...reconcileHeaders},body:JSON.stringify({batchRevision:prepared.revision,confirmed:true})}),{params:Promise.resolve({path:reconcilePath})});
    assert.equal((await reconcile({authorization:'Bearer '+agent.token,'x-workbench-expected-owner':owner.id})).status,409);const checked=await reconcile(headers);assert.equal(checked.status,200);assert.equal((await checked.json()).batch.rows[0].status,'complete');
  }finally{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;}
});
