import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {query} from '../src/lib/db';
import {setupOwner,requireActor} from '../src/lib/workbench/auth';
import {createRecord,getRecord,updateRecord} from '../src/lib/workbench/records';
import {WorkbenchError} from '../src/lib/workbench/errors';
import {getWorkerHealth,startWorkbenchWorker,tickWorkbenchJobs} from '../src/lib/workbench/worker';
import {register} from '../src/instrumentation';
import type {Actor,RecordData} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});
process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-worker-test-'));
process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');
const origin='http://127.0.0.1:4177';process.env.APP_URL=origin;Object.assign(process.env,{NODE_ENV:'test'});
let clock=Date.parse('2027-01-01T00:00:00.000Z');
const iso=(value=clock)=>new Date(value).toISOString();
const now=()=>clock;
let owner:Actor;
const publication=(patch:RecordData={})=>createRecord('tasks',{title:'Worker fixture publication',type:'publish',action:'publish',status:'scheduled',scheduledAt:iso(clock-1000),executionAuthorized:true,...patch},owner,{allowPublicationMutation:true});
const source=(name:string,patch:RecordData={})=>createRecord('sources',{name,url:'https://example.test/'+encodeURIComponent(name)+'.xml',enabled:true,intervalMinutes:5,...patch},owner);

test('durable worker schedules only authorized jobs, preserves uncertainty and backs RSS off',async(t)=>{
  const executed:string[]=[],synced:string[]=[];
  const execute=async(id:string,actor:Actor)=>{assert.equal(actor.id,owner.id);assert.match(actor.name,/定时执行器/);executed.push(id);const task=await getRecord('tasks',id,actor);return updateRecord('tasks',id,{status:'published'},task.revision,actor,{allowPublicationMutation:true});};
  const sync=async(actor:Actor,id:string)=>{assert.equal(actor.id,owner.id);synced.push(id);return {created:0};};
  await t.test('test/build instrumentation does not start a timer or pretend a heartbeat exists',async()=>{
    assert.equal(getWorkerHealth().lastTickAt,null);assert.equal(startWorkbenchWorker().running,false);
    process.env.NEXT_RUNTIME='nodejs';await register();assert.equal(getWorkerHealth().running,false);
    Object.assign(process.env,{NODE_ENV:'production',NEXT_PHASE:'phase-production-build'});assert.equal(startWorkbenchWorker().running,false);
    Object.assign(process.env,{NODE_ENV:'test'});delete process.env.NEXT_PHASE;
  });
  await t.test('without an initialized owner no external task can execute',async()=>{
    const result=await tickWorkbenchJobs({now,executePublicationTask:async()=>{throw new Error('must not execute');},syncRSS:async()=>{throw new Error('must not fetch');}});assert.equal(result.ownerFound,false);assert.equal(result.errors.length,0);
    const setup=await setupOwner(new Request(origin+'/api/workbench/auth/setup',{method:'POST',headers:{origin}}),{email:'worker-owner@example.test',name:'Worker Fixture',password:'Local worker fixture password!'});
    owner=await requireActor(new Request(origin+'/api/workbench/bootstrap',{headers:{cookie:setup.cookie.split(';')[0]}}));
  });
  await t.test('due trusted tasks execute once, while future, restored and unauthorized tasks never execute',async()=>{
    const due=await publication(),future=await publication({scheduledAt:iso(clock+7*24*60*60_000)}),disabled=await publication({executionDisabled:true});
    const untrusted=await publication();await updateRecord('tasks',untrusted.id,{_publicationTrusted:false},untrusted.revision,owner,{allowPublicationMutation:true});
    const unauthorized=await publication({executionAuthorized:false}),manual=await publication({action:'manual'});
    const first=await tickWorkbenchJobs({now,executePublicationTask:execute,syncRSS:sync});assert.equal(first.publicationsAttempted,1);assert.deepEqual(executed,[due.id]);
    const second=await tickWorkbenchJobs({now,executePublicationTask:execute,syncRSS:sync});assert.equal(second.publicationsAttempted,0);assert.equal(executed.length,1);
    for(const task of [future,disabled,untrusted,unauthorized,manual])assert.equal((await getRecord('tasks',task.id,owner)).data.status,'scheduled');
  });
  await t.test('an abandoned running task becomes uncertain and is never resent; recent progress stays running',async()=>{
    const stale=await publication({status:'running',startedAt:iso(clock-31*60_000)}),recent=await publication({status:'running',startedAt:iso(clock-40*60_000)});
    await query('UPDATE wb_records SET updated_at=$2 WHERE id=$1',[stale.id,iso(clock-31*60_000)]);await query('UPDATE wb_records SET updated_at=$2 WHERE id=$1',[recent.id,iso(clock-3*60_000)]);
    const result=await tickWorkbenchJobs({now,executePublicationTask:execute,syncRSS:sync});assert.equal(result.stalePublicationsMarked,1);assert.equal((await getRecord('tasks',stale.id,owner)).data.status,'uncertain');assert.equal((await getRecord('tasks',stale.id,owner)).data.requiresVerification,true);assert.equal((await getRecord('tasks',recent.id,owner)).data.status,'running');
    assert.equal(executed.includes(stale.id),false);await tickWorkbenchJobs({now,executePublicationTask:execute,syncRSS:sync});assert.equal(executed.includes(stale.id),false);
  });
  await t.test('concurrent in-process ticks share one scan and do not execute a queued task twice',async()=>{
    const queued=await publication({status:'queued',scheduledAt:null});let entered!:()=>void,release!:()=>void;
    const reached=new Promise<void>(resolve=>entered=resolve),gate=new Promise<void>(resolve=>release=resolve);let calls=0;
    const held=async(id:string,actor:Actor)=>{calls++;const task=await getRecord('tasks',id,actor);const running=await updateRecord('tasks',id,{status:'running',startedAt:iso()},task.revision,actor,{allowPublicationMutation:true});entered();await gate;return updateRecord('tasks',id,{status:'published'},running.revision,actor,{allowPublicationMutation:true});};
    const first=tickWorkbenchJobs({now,executePublicationTask:held,syncRSS:sync}),second=tickWorkbenchJobs({now,executePublicationTask:held,syncRSS:sync});assert.equal(first,second);await reached;assert.equal(getWorkerHealth().status,'running');release();await Promise.all([first,second]);assert.equal(calls,1);assert.equal((await getRecord('tasks',queued.id,owner)).data.status,'published');
  });
  await t.test('enabled due RSS syncs on its persisted interval; disabled or leased sources do not fetch',async()=>{
    const due=await source('RSS due',{lastSyncedAt:iso(clock-6*60_000)}),disabled=await source('RSS disabled',{enabled:false}),future=await source('RSS future',{lastSyncedAt:iso()}),leased=await source('RSS leased',{workerLeaseUntil:iso(clock+60*60_000)});
    const before=synced.length,result=await tickWorkbenchJobs({now,executePublicationTask:execute,syncRSS:sync});assert.equal(result.sourcesSynced,1);assert.deepEqual(synced.slice(before),[due.id]);
    const refreshed=await getRecord('sources',due.id,owner);assert.equal(refreshed.data.lastSyncedAt,iso());assert.equal(refreshed.data.nextSyncAt,iso(clock+5*60_000));assert.equal(refreshed.data.workerLeaseUntil,null);assert.equal(refreshed.data.failureStreak,0);
    await tickWorkbenchJobs({now,executePublicationTask:execute,syncRSS:sync});assert.equal(synced.length,before+1);for(const candidate of [disabled,future,leased])assert.equal(synced.includes(candidate.id),false);
  });
  await t.test('RSS failures preserve the last success and use persisted exponential backoff',async()=>{
    const previous=iso(clock-24*60*60_000),failing=await source('RSS failing',{lastSyncedAt:previous});let failures=0;
    const fail=async(actor:Actor,id:string)=>{if(id!==failing.id)return sync(actor,id);failures++;throw new WorkbenchError(502,'RSS fixture unavailable.','rss_fixture_failure');};
    const first=await tickWorkbenchJobs({now,executePublicationTask:execute,syncRSS:fail});assert.equal(first.sourcesFailed,1);let saved=await getRecord('sources',failing.id,owner);assert.equal(saved.data.failureStreak,1);assert.equal(saved.data.lastSyncedAt,previous);assert.equal(saved.data.nextSyncAt,iso(clock+5*60_000));
    clock+=10_000;await tickWorkbenchJobs({now,executePublicationTask:execute,syncRSS:fail});assert.equal(failures,1);
    clock+=5*60_000;await tickWorkbenchJobs({now,executePublicationTask:execute,syncRSS:fail});assert.equal(failures,2);saved=await getRecord('sources',failing.id,owner);assert.equal(saved.data.failureStreak,2);assert.equal(saved.data.lastSyncedAt,previous);assert.equal(saved.data.nextSyncAt,iso(clock+10*60_000));
  });
  await t.test('worker bookkeeping preserves a source disabled during collection and sanitizes unknown failures',async()=>{
    const changed=await source('RSS paused mid-flight'),unknown=await source('RSS unknown failure');
    const injected=async(actor:Actor,id:string)=>{
      if(id===changed.id){const current=await getRecord('sources',id,actor);await updateRecord('sources',id,{enabled:false},current.revision,actor);return;}
      if(id===unknown.id)throw new Error('DO_NOT_EXPOSE_FIXTURE_SECRET');return sync(actor,id);
    };
    const result=await tickWorkbenchJobs({now,executePublicationTask:execute,syncRSS:injected});assert.equal((await getRecord('sources',changed.id,owner)).data.enabled,false);assert.equal(result.sourcesFailed,1);assert.equal(JSON.stringify(result).includes('DO_NOT_EXPOSE_FIXTURE_SECRET'),false);assert.equal(JSON.stringify(getWorkerHealth()).includes('DO_NOT_EXPOSE_FIXTURE_SECRET'),false);
    const health=getWorkerHealth();assert.equal(health.running,false);assert.ok(health.tickCount>=8);assert.equal(health.lastCompletedAt,iso());assert.equal('hermes' in health,false);
  });
  const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};await (await state.readerEmbedded)?.close();state.readerEmbedded=undefined;
});
