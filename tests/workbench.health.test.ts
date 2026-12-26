import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {query} from '../src/lib/db';
import {createAgent,setupOwner} from '../src/lib/workbench/auth';
import {createRecord} from '../src/lib/workbench/records';
import {getWorkbenchHealth} from '../src/lib/workbench/health';
import {GET as healthGET} from '../src/app/api/workbench/[...path]/route';
import {GET as publicStatusGET} from '../src/app/api/status/route';
import type {Actor} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});
const root=mkdtempSync(join(process.cwd(),'var','wb-health-test-'));
process.env.LOCAL_PGLITE_PATH=join(root,'database');Object.assign(process.env,{NODE_ENV:'test'});delete process.env.WB_HERMES_HEALTH_FILE;
const owner:Actor={id:'health-fixture-owner',type:'owner',name:'Health fixture',scopes:['*']};
const at=(offset=0)=>new Date(Date.now()+offset).toISOString();
const job=(patch:Record<string,unknown>={})=>({jobId:'fixture-reader-job',enabled:true,state:'scheduled',lastStatus:'ok',lastAttemptAt:at(-3600000),lastSuccessAt:at(-3600000),nextRunAt:at(3600000),failureStreak:0,...patch});
const envelope=(patch:Record<string,unknown>={})=>({version:1,producer:'hermes-cron',observedAt:at(),maxAgeSeconds:900,captureMode:'live',source:{type:'hermes-cron-file',path:'/fixture/.hermes/cron/jobs.json',host:'fixture'},jobs:[job()],...patch});
const snapshot=(value:unknown)=>{const path=join(root,'health.json');writeFileSync(path,JSON.stringify(value));process.env.WB_HERMES_HEALTH_FILE=path;return path;};

test('workbench health separates real generation, task, scheduler and worker evidence',async(t)=>{
  try{
    await query('CREATE TABLE topics(id SERIAL PRIMARY KEY,name TEXT NOT NULL,slug TEXT NOT NULL UNIQUE,enabled BOOLEAN NOT NULL DEFAULT TRUE,sort_order INT NOT NULL DEFAULT 0,deleted_at TIMESTAMPTZ)');
    await query("CREATE TABLE digests(id SERIAL PRIMARY KEY,topic_id INT NOT NULL REFERENCES topics(id),digest_date DATE NOT NULL,headline TEXT NOT NULL DEFAULT '',status TEXT NOT NULL,generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
    await query('CREATE TABLE digest_items(id SERIAL PRIMARY KEY,digest_id INT NOT NULL REFERENCES digests(id))');
    await query('CREATE TABLE generation_runs(id SERIAL PRIMARY KEY,status TEXT NOT NULL,started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),finished_at TIMESTAMPTZ,digest_date DATE,message TEXT,stats JSONB)');
    await t.test('without scheduler evidence, no next run or healthy Agent is fabricated',async()=>{
      const health=await getWorkbenchHealth(owner);assert.equal(health.database.status,'healthy');assert.equal(health.reader.status,'empty');assert.equal(health.hermes.status,'not_connected');assert.equal(health.hermes.nextRunAt,null);
      assert.equal(health.maintenanceAgents.reports.length,0);assert.ok(health.maintenanceAgents.roles.every(role=>role.status==='not_connected'));assert.equal(health.worker.status,'not_started');
      await assert.rejects(()=>getWorkbenchHealth({id:'fixture-no-scope',type:'agent',name:'No health scope',scopes:['articles:read']}),e=>(e as {code:string}).code==='insufficient_scope');
    });
    await t.test('per-topic business dates and generation attempts do not become import dates',async()=>{
      await query("INSERT INTO topics(name,slug,enabled,sort_order) VALUES('Fixture AI','fixture-ai',TRUE,0),('Fixture paused theme','fixture-paused',FALSE,1)");
      await query("INSERT INTO digests(topic_id,digest_date,status) VALUES(1,'2026-10-08','ready'),(1,'2026-10-09','ready'),(2,'2026-10-10','ready')");
      await query('INSERT INTO digest_items(digest_id) VALUES(2),(2)');
      await query("INSERT INTO generation_runs(status,started_at,finished_at,digest_date,message,stats) VALUES('ok',$1,$2,'2026-10-09',$3,$4::jsonb),('running',$5,NULL,'2026-10-28','working','{}'::jsonb)",[at(-86400000),at(-86300000),'fixture-secret-never-display',JSON.stringify({prompt:'fixture-prompt-never-display',apiKey:'fixture-key-never-display'}),at(-100000)]);
      const health=await getWorkbenchHealth(owner);assert.equal(health.reader.status,'running');assert.equal(health.reader.lastSuccess?.businessDate,'2026-10-09');assert.equal(health.reader.latestBusinessDate,'2026-10-09');assert.equal(health.reader.topics[0].businessDate,'2026-10-09');assert.equal(health.reader.topics[0].itemCount,2);assert.equal(health.reader.topics[1].enabled,false);
      assert.equal(health.hermes.nextRunAt,null);assert.equal(health.worker.status,'not_started');assert.equal(JSON.stringify(health).includes('never-display'),false);
      await query("INSERT INTO generation_runs(status,started_at,finished_at,digest_date) VALUES('failed',$1,$2,'2026-10-28')",[at(-1000),at()]);
      const failed=await getWorkbenchHealth(owner);assert.equal(failed.reader.status,'failed');assert.equal(failed.reader.lastSuccess?.businessDate,'2026-10-09');
    });
    await t.test('fresh Hermes evidence distinguishes scheduled, running, failure and paused',async()=>{
      snapshot(envelope());const scheduled=await getWorkbenchHealth(owner);assert.equal(scheduled.hermes.status,'scheduled');assert.ok(scheduled.hermes.nextRunAt);assert.equal(scheduled.hermes.evidence?.type,'file');assert.equal(scheduled.worker.status,'not_started');
      snapshot(envelope({jobs:[job({state:'running',lastStatus:'running'})]}));assert.equal((await getWorkbenchHealth(owner)).hermes.status,'running');
      snapshot(envelope({jobs:[job({lastStatus:'failed',failureStreak:2,reasonCode:'quota_exceeded',last_error:'fixture-secret-not-returned'})]}));const failure=await getWorkbenchHealth(owner);assert.equal(failure.hermes.status,'failed');assert.equal(failure.hermes.jobs[0].reasonCode,'quota_exceeded');assert.equal(JSON.stringify(failure).includes('fixture-secret-not-returned'),false);
      snapshot(envelope({jobs:[job({enabled:false,state:'paused'})]}));const paused=await getWorkbenchHealth(owner);assert.equal(paused.hermes.status,'paused');assert.equal(paused.hermes.nextRunAt,null);assert.ok(paused.hermes.jobs[0].observedNextRunAt);
    });
    await t.test('stale and historical snapshots never become current schedule evidence',async()=>{
      snapshot(envelope({observedAt:at(-3600000)}));const stale=await getWorkbenchHealth(owner);assert.equal(stale.hermes.status,'stale');assert.equal(stale.hermes.freshness,'stale');assert.equal(stale.hermes.nextRunAt,null);
      snapshot(envelope({captureMode:'historical'}));const historical=await getWorkbenchHealth(owner);assert.equal(historical.hermes.status,'stale');assert.equal(historical.hermes.nextRunAt,null);assert.ok(historical.hermes.jobs[0].observedNextRunAt);
      snapshot(envelope({jobs:[job({nextRunAt:at(-1000)})]}));const overdue=await getWorkbenchHealth(owner);assert.equal(overdue.hermes.status,'overdue');assert.ok(overdue.hermes.nextRunAt);
    });
    await t.test('invalid producer, job ID, timestamps and missing files never yield a next run',async()=>{
      for(const value of [envelope({producer:'old-grok-metadata'}),envelope({observedAt:'yesterday'}),envelope({observedAt:at(86400000)}),envelope({jobs:[job({jobId:'../not-a-job'})]}),envelope({jobs:[job(),job()]})]){snapshot(value);const invalid=await getWorkbenchHealth(owner);assert.equal(invalid.hermes.status,'invalid');assert.equal(invalid.hermes.nextRunAt,null);}
      process.env.WB_HERMES_HEALTH_FILE=join(root,'missing.json');const absent=await getWorkbenchHealth(owner);assert.equal(absent.hermes.status,'unavailable');assert.equal(absent.hermes.nextRunAt,null);
    });
    await t.test('authenticated task reports can supply Hermes evidence but updatedAt is not observedAt',async()=>{
      delete process.env.WB_HERMES_HEALTH_FILE;
      const credential=await createAgent(owner,{name:'Fixture actual maintenance actor',scopes:['tasks:read','tasks:write']});const reporter:Actor={id:credential.id,type:'agent',name:credential.name,scopes:credential.scopes};
      const report=await createRecord('tasks',{title:'Fixture real report',type:'agent-run',role:'reader-digest',producer:'hermes-cron',observedAt:at(),status:'completed',...job(),reportedBy:'forged-other-actor',reportedByName:'Not the registered identity'},reporter);
      const connected=await getWorkbenchHealth(reporter);assert.equal(connected.hermes.status,'scheduled');assert.equal(connected.hermes.evidence?.type,'task-report');assert.equal(connected.hermes.evidence?.taskId,report.id);assert.equal(connected.maintenanceAgents.reports[0].actorId,credential.id);assert.equal(connected.maintenanceAgents.reports[0].actorName,'Fixture actual maintenance actor');assert.equal(connected.worker.status,'not_started');
      await createRecord('tasks',{title:'Fixture stale operation',type:'agent-run',role:'content-ops',producer:'content-maintenance',observedAt:at(-3600000),status:'failed',reasonCode:'source_unavailable'},reporter);
      await createRecord('tasks',{title:'Fixture missing observation',type:'agent-run',role:'x-ops',status:'completed'},reporter);
      const health=await getWorkbenchHealth(owner);assert.equal(health.maintenanceAgents.roles.find(role=>role.id==='content-ops')?.status,'stale');assert.equal(health.maintenanceAgents.roles.find(role=>role.id==='x-ops')?.status,'invalid');assert.equal(health.hermes.status,'scheduled');
    });
    await t.test('private health preserves maintenance details while anonymous/public and unscoped reads cannot see them',async()=>{
      const base='http://127.0.0.1:4177',setup=await setupOwner(new Request(base+'/api/workbench/auth/setup',{method:'POST',headers:{Origin:base}}),{email:'health-owner@example.test',password:'fixture-health-password-123',name:'Health actual fixture Owner'}),cookie=setup.cookie.split(';')[0];
      const report=await createRecord('tasks',{title:'PRIVATE_MAINTENANCE_TITLE',type:'agent-run',role:'content-ops',observedAt:at(),status:'blocked',reasonCode:'authentication_required',message:'PRIVATE_MAINTENANCE_MESSAGE',lastSuccessAt:at(-3600000),lastAttemptAt:at(-100000),startedAt:at(-100000),finishedAt:at(-50000),nextRunAt:at(3600000),retryCount:2,failureStreak:3,range:'PRIVATE_ACCOUNT_COVERAGE',trigger:'actual fixture trigger',outputSummary:'PRIVATE_OUTPUT_SUMMARY',outputs:[{kind:'topics',id:'PRIVATE_TOPIC_ID'}]},{...owner,id:setup.user.id,name:setup.user.name});
      const context={params:Promise.resolve({path:['health']})};
      const anonymous=await healthGET(new Request(base+'/api/workbench/health'),context);assert.equal(anonymous.status,401);assert.doesNotMatch(await anonymous.text(),/PRIVATE_/);
      const noScope=await createAgent(owner,{name:'Fixture without task read',scopes:['articles:read']});const denied=await healthGET(new Request(base+'/api/workbench/health',{headers:{Authorization:'Bearer '+noScope.token}}),context);assert.equal(denied.status,403);assert.doesNotMatch(await denied.text(),/PRIVATE_/);
      const response=await healthGET(new Request(base+'/api/workbench/health',{headers:{Cookie:cookie}}),context),health=await response.json();assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');const actual=health.maintenanceAgents.roles.find((role:any)=>role.id==='content-ops').report;assert.equal(actual.taskId,report.id);assert.equal(actual.message,'PRIVATE_MAINTENANCE_MESSAGE');assert.equal(actual.status,'failed');assert.equal(actual.retryCount,2);assert.equal(actual.outputs[0].id,'PRIVATE_TOPIC_ID');assert.ok(actual.lastSuccessAt);assert.ok(actual.nextRunAt);assert.equal(actual.actorName,setup.user.name);
      const publicResponse=await publicStatusGET();assert.equal(publicResponse.status,200);assert.doesNotMatch(await publicResponse.text(),/PRIVATE_|maintenanceAgents|outputSummary|taskId/);
    });
    await t.test('missing original Reader tables are explicit unavailable evidence',async()=>{
      await query('DROP TABLE generation_runs');const health=await getWorkbenchHealth(owner);assert.equal(health.reader.status,'unavailable');assert.ok(health.reader.errors.includes('generation_history_unavailable'));assert.equal(health.database.status,'healthy');
    });
    await t.test('Python exporter selects exact jobs, strips secrets and never rewrites source config',async()=>{
      const file=join(root,'hermes-jobs.json'),output=join(root,'exported-health.json'),script=resolve('scripts/export-hermes-health.py');
      const fixture={jobs:[{id:'fixture-reader-job',enabled:true,state:'scheduled',last_status:'ok',last_run_at:at(-100000),next_run_at:at(3600000),failure_streak:0,schedule:{kind:'cron',expr:'25 7 * * *'},prompt:'fixture-prompt-SECRET',provider_snapshot:{api_key:'fixture-key-SECRET'},last_error:'fixture-error-SECRET'},{id:'other-job',enabled:true,prompt:'not-selected-SECRET'}]};writeFileSync(file,JSON.stringify(fixture));const original=readFileSync(file,'utf8');
      const result=spawnSync(process.env.PYTHON||'python',[script,'--jobs-file',file,'--job-id','fixture-reader-job','--host-label','fixture','--historical','--output',output],{encoding:'utf8'});assert.equal(result.status,0,result.stderr);assert.equal(result.stdout,'');assert.equal(readFileSync(file,'utf8'),original);
      const exported=JSON.parse(readFileSync(output,'utf8'));assert.equal(exported.producer,'hermes-cron');assert.equal(exported.captureMode,'historical');assert.equal(exported.jobs.length,1);assert.equal(exported.jobs[0].jobId,'fixture-reader-job');assert.equal(exported.jobs[0].lastSuccessAt,exported.jobs[0].lastAttemptAt);assert.equal(exported.jobs[0].evidence.lastSuccessBasis,'last_status=ok at last_run_at');assert.equal(JSON.stringify(exported).includes('SECRET'),false);
      process.env.WB_HERMES_HEALTH_FILE=output;assert.equal((await getWorkbenchHealth(owner)).hermes.status,'stale');
      const denied=spawnSync(process.env.PYTHON||'python',[script,'--jobs-file',file,'--job-id','missing-job'],{encoding:'utf8'});assert.notEqual(denied.status,0);assert.equal(denied.stdout,'');assert.equal(denied.stderr.includes('SECRET'),false);assert.equal(readFileSync(file,'utf8'),original);
      const overwrite=spawnSync(process.env.PYTHON||'python',[script,'--jobs-file',file,'--job-id','fixture-reader-job','--output',file],{encoding:'utf8'});assert.notEqual(overwrite.status,0);assert.equal(readFileSync(file,'utf8'),original);
    });
  }finally{delete process.env.WB_HERMES_HEALTH_FILE;const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};await(await state.readerEmbedded)?.close();state.readerEmbedded=undefined;}
});
