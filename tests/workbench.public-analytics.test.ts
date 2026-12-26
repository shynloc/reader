import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {publicAnalyticsPath,analyticsReferrerOrigin} from '../src/lib/public-analytics';
import {recordPageView,recordDwell,getAnalyticsSummary} from '../src/lib/analytics';
import {GET as analyticsGET,POST as analyticsPOST} from '../src/app/api/analytics/route';
import {GET as statusGET} from '../src/app/api/status/route';
import StatusPage from '../src/app/status/page';
import {setupOwner,createAgent} from '../src/lib/workbench/auth';
import {query} from '../src/lib/db';
import type {Actor} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});const root=mkdtempSync(join(process.cwd(),'var','wb-public-analytics-'));process.env.LOCAL_PGLITE_PATH=join(root,'database');Object.assign(process.env,{NODE_ENV:'test',APP_URL:'http://127.0.0.1:4177'});
(globalThis as unknown as {React:typeof React}).React=React;
const base='http://127.0.0.1:4177',privatePath='/?page=create&id=PRIVATE_PROJECT_ID&debug=PRIVATE_DEBUG';
const write=(path:string,extra:Record<string,unknown>={})=>analyticsPOST(new Request(base+'/api/analytics',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({path,session_id:'fixture-session',...extra})}));
const count=async()=>Number((await query<{count:string}>('SELECT COUNT(*)::text AS count FROM page_views')).rows[0].count);

test('public analytics writes project only public reading identity and historical details remain Owner-only',async(t)=>{
  try{
    await query("CREATE TABLE page_views(id BIGSERIAL PRIMARY KEY,session_id TEXT NOT NULL DEFAULT '',path TEXT NOT NULL DEFAULT '/',referrer TEXT NOT NULL DEFAULT '',referrer_host TEXT NOT NULL DEFAULT '',utm_source TEXT NOT NULL DEFAULT '',utm_medium TEXT NOT NULL DEFAULT '',utm_campaign TEXT NOT NULL DEFAULT '',user_agent TEXT NOT NULL DEFAULT '',ip_hash TEXT NOT NULL DEFAULT '',created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
    await query("CREATE TABLE page_dwells(id BIGSERIAL PRIMARY KEY,session_id TEXT NOT NULL DEFAULT '',path TEXT NOT NULL DEFAULT '/',duration_ms INT NOT NULL DEFAULT 0,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
    await query('INSERT INTO page_views(session_id,path,referrer_host) VALUES($1,$2,$3)',['historical-fixture',privatePath,'PRIVATE_INTERNAL_HOST']);
    const setup=await setupOwner(new Request(base+'/api/workbench/auth/setup',{method:'POST',headers:{Origin:base}}),{email:'analytics-owner@example.test',password:'fixture-local-password-123',name:'Analytics fixture Owner'}),owner:Actor={id:setup.user.id,type:'owner',name:setup.user.name,scopes:['*']},cookie=setup.cookie.split(';')[0],agent=await createAgent(owner,{name:'Analytics read fixture',scopes:['mcp:use','tasks:read']});
    await t.test('anonymous, legacy admin tokens and Agent scopes cannot read historical details',async()=>{
      for(const headers of [{},{Authorization:'Bearer obsolete-admin-token'},{Authorization:'Bearer '+agent.token}] as Record<string,string>[]){const response=await analyticsGET(new Request(base+'/api/analytics',{headers}));assert.equal(response.status,headers.Authorization?.endsWith(agent.token)?403:401);const text=await response.text();assert.doesNotMatch(text,/PRIVATE_|top_paths|total_views/);}
      await assert.rejects(()=>getAnalyticsSummary({id:agent.id,type:'agent',name:agent.name,scopes:['*']}),error=>(error as {code:string}).code==='owner_required');
    });
    await t.test('Owner can still read unchanged historical totals and private paths through the authenticated endpoint',async()=>{
      const response=await analyticsGET(new Request(base+'/api/analytics?days=14',{headers:{Cookie:cookie}})),summary=await response.json();assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'private, no-store');assert.equal(summary.total_views,1);assert.equal(summary.top_paths[0].path,privatePath);assert.equal(await count(),1);assert.equal((await getAnalyticsSummary(owner,Number.NaN)).window_days,7);
    });
    await t.test('client/server shared projection keeps valid topic/date/numeric anchors and discards arbitrary query fields',()=>{
      assert.equal(publicAnalyticsPath('/daily?topic=ai&date=2026-07-28&id=PRIVATE&debug=PRIVATE#item-21'),'/daily?topic=ai&date=2026-07-28#item-21');assert.equal(publicAnalyticsPath('/?topic=ai&date=2026-07-28#item-21'),'/daily?topic=ai&date=2026-07-28#item-21');
      for(const path of [privatePath,'/?page=settings&id=PRIVATE','/create?id=PRIVATE','/api/workbench/records/projects/PRIVATE','//evil.test/daily','/daily?date=2026-02-30','/daily?topic=../PRIVATE','/daily\\PRIVATE'])assert.equal(publicAnalyticsPath(path),null);
      assert.equal(publicAnalyticsPath('/daily?topic=ai#PRIVATE_FRAGMENT'),'/daily?topic=ai');assert.equal(publicAnalyticsPath('/status?debug=PRIVATE'),'/status');assert.equal(analyticsReferrerOrigin(base+privatePath),base);
    });
    await t.test('direct POST bypassing the beacon still cannot persist a private path or referrer query',async()=>{
      const before=await count();assert.equal((await(await write(privatePath)).json()).recorded,false);assert.equal(await count(),before);
      assert.equal((await recordPageView({session_id:'direct-fixture',path:privatePath,referrer:'',user_agent:'fixture',ip_hash:'fixture'})).recorded,false);
      const response=await write('/daily?topic=ai&date=2026-07-28&id=PRIVATE_NEW#item-21',{referrer:base+'/?page=settings&id=PRIVATE_NEW'});assert.equal((await response.json()).recorded,true);
      const added=(await query<{path:string;referrer:string}>('SELECT path,referrer FROM page_views ORDER BY id DESC LIMIT 1')).rows[0];assert.equal(added.path,'/daily?topic=ai&date=2026-07-28#item-21');assert.equal(added.referrer,base);assert.doesNotMatch(JSON.stringify(added),/PRIVATE_/);assert.equal(await count(),before+1);
      assert.equal((await(await write(privatePath,{type:'dwell',duration_ms:3000})).json()).recorded,false);assert.equal((await recordDwell({session_id:'fixture',path:'/daily?topic=ai&id=PRIVATE#item-21',duration_ms:3000})).recorded,true);assert.equal((await query('SELECT path FROM page_dwells')).rows[0].path,'/daily?topic=ai#item-21');
    });
    await t.test('public status page/API reveal neither retained old private analytics nor raw execution messages',async()=>{
      await query("CREATE TABLE topics(id SERIAL PRIMARY KEY,name TEXT NOT NULL,slug TEXT NOT NULL,enabled BOOLEAN NOT NULL DEFAULT TRUE,sort_order INT NOT NULL DEFAULT 0,deleted_at TIMESTAMPTZ)");await query("CREATE TABLE digests(id SERIAL PRIMARY KEY,topic_id INT NOT NULL REFERENCES topics(id),digest_date DATE NOT NULL,headline TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'ready',generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");await query('CREATE TABLE digest_items(id SERIAL PRIMARY KEY,digest_id INT NOT NULL REFERENCES digests(id))');await query("CREATE TABLE generation_runs(id SERIAL PRIMARY KEY,status TEXT NOT NULL,started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),finished_at TIMESTAMPTZ,message TEXT NOT NULL DEFAULT '')");
      await query("INSERT INTO topics(name,slug) VALUES('AI 朝闻','ai')");await query("INSERT INTO digests(topic_id,digest_date,headline) VALUES(1,'2026-07-28','Public source edition')");await query("INSERT INTO generation_runs(status,message) VALUES('failed','PRIVATE_INTERNAL_LOG /fixture/private/path')");
      const payload=await(await statusGET()).json();assert.equal(payload.topics[0].latest_date,'2026-07-28');assert.equal(payload.recent_runs[0].status,'failed');assert.equal(payload.recent_runs[0].message,'');assert.doesNotMatch(JSON.stringify(payload),/PRIVATE_|top_paths|referrer|PRIVATE_INTERNAL_LOG/);
      const html=renderToStaticMarkup(await StatusPage());assert.doesNotMatch(html,/PRIVATE_|热门路径|来源域名|UTM source|最近生成任务/);assert.match(html,/日报调度证据/);
      // Both historical analytics and original execution records survive unchanged for authorized use.
      assert.equal((await query('SELECT path FROM page_views ORDER BY id LIMIT 1')).rows[0].path,privatePath);assert.match((await query('SELECT message FROM generation_runs')).rows[0].message,/PRIVATE_INTERNAL_LOG/);
    });
  }finally{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};await(await state.readerEmbedded)?.close();delete state.readerEmbedded;}
});
