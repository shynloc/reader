import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {schedulerHealth} from '../src/lib/schedulerMeta';
import {maybeSendRenewalReminder} from '../src/lib/renewalNotify';
import {StatusStrip,type PublicStatus} from '../src/components/StatusStrip';
import StatusPage from '../src/app/status/page';
import AboutPage from '../src/app/about/page';
import {GET as statusGET} from '../src/app/api/status/route';
import {query} from '../src/lib/db';

mkdirSync(join(process.cwd(),'var'),{recursive:true});const root=mkdtempSync(join(process.cwd(),'var','wb-public-scheduler-'));process.env.LOCAL_PGLITE_PATH=join(root,'database');Object.assign(process.env,{NODE_ENV:'test'});
// tsx's standalone JSX transform may use the classic runtime; Next uses its own JSX transform.
(globalThis as unknown as {React:typeof React}).React=React;
const now=new Date('2026-10-28T08:00:00+08:00'),at=(offset=0)=>new Date(now.getTime()+offset).toISOString();
const job=(patch:Record<string,unknown>={})=>({jobId:'public-reader-fixture',enabled:true,state:'scheduled',lastStatus:'ok',lastAttemptAt:at(-3600000),lastSuccessAt:at(-3600000),nextRunAt:at(3600000),failureStreak:0,...patch});
const report=(patch:Record<string,unknown>={})=>({version:1,producer:'hermes-cron',observedAt:at(),maxAgeSeconds:900,captureMode:'live',source:{path:'/PRIVATE_SOURCE_PATH',host:'PRIVATE_OWNER_HOST'},jobs:[job()],...patch});
function snapshot(value:unknown){const path=join(root,'PRIVATE_HEALTH_FILE.json');writeFileSync(path,JSON.stringify(value));process.env.WB_HERMES_HEALTH_FILE=path;process.env.WB_PUBLIC_HERMES_JOB_ID='public-reader-fixture';}
const baseStatus:PublicStatus={timezone:'Asia/Shanghai',today:'2026-10-28',any_today_ready:true,last_ready_at:'2026-10-28T07:45:00+08:00',topics:[{slug:'ai',name:'AI 朝闻',enabled:true,has_today:true,latest_date:'2026-10-28',latest_generated_at:'2026-10-28T07:45:00+08:00',latest_item_count:1}],recent_runs:[]};

test('public Reader status uses explicitly selected fresh Hermes evidence and never the old seven-day expiry heuristic',async(t)=>{
  try{
    await t.test('missing evidence remains unverified regardless of historical creation time or current date',()=>{
      delete process.env.WB_HERMES_HEALTH_FILE;delete process.env.WB_PUBLIC_HERMES_JOB_ID;
      for(const time of [new Date('2026-07-28'),now,new Date('2099-01-01')]){const status=schedulerHealth(time);assert.equal(status.status,'unverified');assert.equal(status.label,'调度状态待核验');assert.equal(status.next_run_at,null);assert.equal('remaining_days' in status,false);assert.equal('meta' in status,false);}
      const html=renderToStaticMarkup(React.createElement(StatusStrip,{status:{...baseStatus,scheduler:schedulerHealth(now)}}));assert.match(html,/今日已有日报/);assert.match(html,/调度状态待核验/);assert.doesNotMatch(html,/已过期|续期|调度正常/);
    });
    await t.test('private health file alone and an unmatched public job do not expose any scheduler',()=>{
      snapshot(report());delete process.env.WB_PUBLIC_HERMES_JOB_ID;assert.equal(schedulerHealth(now).status,'unverified');process.env.WB_PUBLIC_HERMES_JOB_ID='other-job';assert.equal(schedulerHealth(now).next_run_at,null);
    });
    await t.test('only fixed coarse fields of the explicitly selected fresh job become public',()=>{
      snapshot(report({jobs:[job(),job({jobId:'PRIVATE_JOB_ID',state:'failed',lastStatus:'failed',failureStreak:3,prompt:'PRIVATE_PROMPT',apiKey:'PRIVATE_KEY',owner:'PRIVATE_OWNER'})]}));const status=schedulerHealth(now);assert.equal(status.status,'scheduled');assert.equal(status.next_run_at,at(3600000));assert.equal(status.observed_at,at());assert.deepEqual(Object.keys(status).sort(),['freshness','label','message','next_run_at','observed_at','source','status']);assert.doesNotMatch(JSON.stringify(status),/PRIVATE_|public-reader-fixture|jobId|sourcePath|actor|owner|apiKey/);
      assert.match(renderToStaticMarkup(React.createElement(StatusStrip,{status:{...baseStatus,scheduler:status}})),/执行源报告已排期/);
    });
    await t.test('stale/historical/invalid/future/duplicate evidence cannot produce a current plan',()=>{
      for(const input of [report({observedAt:at(-901000)}),report({captureMode:'historical'}),report({producer:'unknown'}),report({observedAt:at(301000)}),report({jobs:[job(),job()]}),report({jobs:[job({lastSuccessAt:at(301000)})]})]){snapshot(input);const status=schedulerHealth(now);assert.equal(status.status,'unverified');assert.equal(status.next_run_at,null);assert.equal(status.observed_at,null);}
      writeFileSync(process.env.WB_HERMES_HEALTH_FILE!,'x'.repeat(1_000_001));assert.equal(schedulerHealth(now).freshness,'invalid');writeFileSync(process.env.WB_HERMES_HEALTH_FILE!,'{ broken PRIVATE_ERROR');assert.equal(schedulerHealth(now).status,'unverified');
    });
    await t.test('running/failure/pause are evidence labels; overdue or missing next time is never guessed',()=>{
      for(const [patch,expected] of [[{state:'running',lastStatus:'running'},'running'],[{lastStatus:'failed'},'failed'],[{enabled:false},'paused'],[{nextRunAt:at(-1000)},'overdue'],[{nextRunAt:null},'unverified']] as const){snapshot(report({jobs:[job(patch)]}));const status=schedulerHealth(now);assert.equal(status.status,expected);if(expected!=='running')assert.equal(status.next_run_at,null);assert.doesNotMatch(status.label,/续期|正常|已过期/);}
    });
    await t.test('legacy reminder compatibility exit sends nothing even when SMTP variables exist',async()=>{
      process.env.SMTP_HOST='fixture.invalid';process.env.NOTIFY_EMAIL_TO='fixture@example.test';const result=await maybeSendRenewalReminder();assert.equal(result.sent,false);assert.equal(result.reason,'legacy_renewal_retired');delete process.env.SMTP_HOST;delete process.env.NOTIFY_EMAIL_TO;
    });
    await t.test('public API and status/about pages keep real digest records separate from unverified scheduler state',async()=>{
      delete process.env.WB_HERMES_HEALTH_FILE;delete process.env.WB_PUBLIC_HERMES_JOB_ID;
      await query("CREATE TABLE topics(id SERIAL PRIMARY KEY,name TEXT NOT NULL,slug TEXT NOT NULL,enabled BOOLEAN NOT NULL DEFAULT TRUE,sort_order INT NOT NULL DEFAULT 0,deleted_at TIMESTAMPTZ)");await query("CREATE TABLE digests(id SERIAL PRIMARY KEY,topic_id INT NOT NULL REFERENCES topics(id),digest_date DATE NOT NULL,headline TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'ready',generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");await query('CREATE TABLE digest_items(id SERIAL PRIMARY KEY,digest_id INT NOT NULL REFERENCES digests(id))');await query("CREATE TABLE generation_runs(id SERIAL PRIMARY KEY,status TEXT NOT NULL,started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),finished_at TIMESTAMPTZ,message TEXT NOT NULL DEFAULT '')");
      await query("INSERT INTO topics(name,slug) VALUES('AI 朝闻','ai')");await query("INSERT INTO digests(topic_id,digest_date,headline) VALUES(1,'2026-07-28','Existing public edition')");await query('INSERT INTO digest_items(digest_id) VALUES(1)');
      const payload=await(await statusGET()).json();assert.equal(payload.topics[0].latest_date,'2026-07-28');assert.equal(payload.topics[0].latest_item_count,1);assert.equal(payload.scheduler.status,'unverified');assert.equal(payload.scheduler.next_run_at,null);assert.doesNotMatch(JSON.stringify(payload.scheduler),/PRIVATE_|daily_created_at|expires_hint|meta/);
      const statusHtml=renderToStaticMarkup(await StatusPage()),aboutHtml=renderToStaticMarkup(React.createElement(AboutPage));assert.match(statusHtml,/调度状态待核验/);assert.match(statusHtml,/不代表定时调度当前在线/);assert.match(statusHtml,/\/daily\?topic=ai/);assert.match(statusHtml,/MiMo/);assert.match(aboutHtml,/Hermes/);assert.match(aboutHtml,/RSS/);assert.doesNotMatch(statusHtml+aboutHtml,/Grok|预计剩余寿命|定时任务续期|请续期|\/opt\/reader/);
    });
  }finally{delete process.env.WB_HERMES_HEALTH_FILE;delete process.env.WB_PUBLIC_HERMES_JOB_ID;const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};await(await state.readerEmbedded)?.close();delete state.readerEmbedded;}
});
