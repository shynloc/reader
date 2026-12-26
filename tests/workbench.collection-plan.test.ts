import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {query} from '../src/lib/db';
import {createReadingTheme,updateReadingTheme,archiveReadingTheme,listReadingThemes} from '../src/lib/workbench/reading-themes';
import {getReadingCollectionPlan,readingBusinessDate,readingThemeDue,ensureReadingThemeFrequencySchema} from '../src/lib/workbench/collection-plan';
import {GET as topicsGET} from '../src/app/api/topics/route';
import type {Actor} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-collection-plan-'));Object.assign(process.env,{NODE_ENV:'test'});
const owner:Actor={id:'collection-plan-owner',type:'owner',name:'Collection plan fixture',scopes:['*']};
const isCode=(code:string)=>(error:unknown)=>(error as {code:string}).code===code;
const api=(query='')=>topicsGET(new Request('http://127.0.0.1:4177/api/topics'+query));
async function edition(topicId:number,date:string,options:{status?:string;items?:number;title?:string;generatedAt?:string}={}){
  const row=(await query<{id:number}>("INSERT INTO digests(topic_id,digest_date,status,generated_at) VALUES($1,$2,$3,$4) RETURNING id",[topicId,date,options.status||'ready',options.generatedAt||'2026-10-27T07:45:00+08:00'])).rows[0];
  for(let index=0;index<(options.items??1);index++)await query('INSERT INTO digest_items(digest_id,title) VALUES($1,$2)',[row.id,options.title??'Fixture valid source item']);return row.id;
}
const planned=async(slug:string,date='2026-10-28',force=false)=>(await getReadingCollectionPlan({date,topic:slug,force,includeInactive:true})).topics[0];

test('business-day collection frequency is consumed by the public due-plan and candidate morning Prompt',async(t)=>{
  try{
    await query("CREATE TABLE topics(id SERIAL PRIMARY KEY,name TEXT NOT NULL,slug TEXT NOT NULL UNIQUE,description TEXT NOT NULL DEFAULT '',query_hints TEXT NOT NULL DEFAULT '',enabled BOOLEAN NOT NULL DEFAULT TRUE,sort_order INT NOT NULL DEFAULT 0,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),deleted_at TIMESTAMPTZ)");
    await query("CREATE TABLE digests(id SERIAL PRIMARY KEY,topic_id INT NOT NULL REFERENCES topics(id),digest_date DATE NOT NULL,status TEXT NOT NULL DEFAULT 'ready',generated_at TIMESTAMPTZ NOT NULL,UNIQUE(topic_id,digest_date))");
    await query('CREATE TABLE digest_items(id SERIAL PRIMARY KEY,digest_id INT NOT NULL REFERENCES digests(id),title TEXT NOT NULL)');
    let dailyId=0,periodicId=0;
    await t.test('new themes default daily and validated frequency survives partial edits and repeated migration',async()=>{
      const daily=await createReadingTheme(owner,{name:'Fixture daily',slug:'fixture-daily',query_hints:'Source keywords'});dailyId=daily.id;assert.equal(daily.collection_interval_days,1);let plan=await planned(daily.slug);assert.equal(plan.eligible,true);assert.equal(plan.lastReadyDate,null);assert.equal(plan.nextEligibleDate,'2026-10-28');assert.equal(plan.reason,'no_ready_history');
      const periodic=await createReadingTheme(owner,{name:'Fixture periodic',slug:'fixture-periodic',collection_interval_days:3});periodicId=periodic.id;const edited=await updateReadingTheme(owner,periodic.id,{query_hints:'A changed keyword'});assert.equal(edited.collection_interval_days,3);
      for(const value of [0,366,1.5,'2',null])await assert.rejects(()=>updateReadingTheme(owner,periodic.id,{collection_interval_days:value}),isCode('invalid_collection_interval'));
      await updateReadingTheme(owner,periodic.id,{collection_interval_days:365});await updateReadingTheme(owner,periodic.id,{collection_interval_days:3});await ensureReadingThemeFrequencySchema();await ensureReadingThemeFrequencySchema();assert.equal((await planned(periodic.slug)).collection_interval_days,3);
      await assert.rejects(()=>query('UPDATE topics SET collection_interval_days=0 WHERE id=$1',[periodic.id]),error=>(error as {code:string}).code==='23514');
    });
    await t.test('yesterday 07:45 completion is due today 07:25 and generated_at never shifts the day',async()=>{
      await edition(dailyId,'2026-10-27',{generatedAt:'2026-10-27T07:45:00+08:00'});const date=readingBusinessDate(new Date('2026-10-28T07:25:00+08:00'));assert.equal(date,'2026-10-28');let plan=await planned('fixture-daily',date);assert.equal(plan.eligible,true);assert.equal(plan.nextEligibleDate,'2026-10-28');
      await query("UPDATE digests SET generated_at='2099-01-01T00:00:00Z' WHERE topic_id=$1",[dailyId]);plan=await planned('fixture-daily',date);assert.equal(plan.eligible,true);assert.equal(plan.lastReadyDate,'2026-10-27');
      await edition(periodicId,'2026-10-27');const periodic=await planned('fixture-periodic');assert.equal(periodic.eligible,false);assert.equal(periodic.nextEligibleDate,'2026-10-30');assert.equal(periodic.reason,'interval_not_due');
      await updateReadingTheme(owner,periodicId,{collection_interval_days:1});assert.equal((await planned('fixture-periodic')).eligible,true);await updateReadingTheme(owner,periodicId,{collection_interval_days:3});
    });
    await t.test('calendar arithmetic covers month/year/leap days, weekends and Shanghai timezone boundaries',async()=>{
      const theme={enabled:true,collection_interval_days:1};assert.equal(readingThemeDue(theme,'2026-01-31','2026-02-01').nextEligibleDate,'2026-02-01');assert.equal(readingThemeDue(theme,'2026-12-31','2027-01-01').eligible,true);assert.equal(readingThemeDue({...theme,collection_interval_days:2},'2028-02-28','2028-03-01').nextEligibleDate,'2028-03-01');assert.equal(readingThemeDue({...theme,collection_interval_days:2},'2026-10-30','2026-11-01').eligible,true);
      const previous=process.env.TZ;try{process.env.TZ='America/Los_Angeles';assert.equal(readingBusinessDate(new Date('2026-10-31T16:01:00Z')),'2026-11-01');assert.equal(readingBusinessDate(new Date('2026-10-31T15:59:00Z')),'2026-10-31');}finally{previous===undefined?delete process.env.TZ:process.env.TZ=previous;}
      assert.throws(()=>readingThemeDue(theme,null,'2026-02-30'),isCode('invalid_collection_date'));
    });
    await t.test('failed, future and empty/blank ready editions never postpone the next valid collection',async()=>{
      const theme=await createReadingTheme(owner,{name:'Fixture incomplete history',slug:'fixture-incomplete',collection_interval_days:2});await edition(theme.id,'2026-10-26');await edition(theme.id,'2026-10-27',{items:0});await edition(theme.id,'2026-10-28',{status:'failed'});await edition(theme.id,'2026-10-29');await edition(theme.id,'2026-10-25',{title:'   '});
      const plan=await planned(theme.slug);assert.equal(plan.lastReadyDate,'2026-10-26');assert.equal(plan.eligible,true);assert.equal(plan.nextEligibleDate,'2026-10-28');assert.equal(plan.invalidReadyCount,3);
    });
    await t.test('a successful business day is skipped on every repeat even when its completion timestamp changes',async()=>{
      await edition(dailyId,'2026-10-28');let plan=await planned('fixture-daily');assert.equal(plan.eligible,false);assert.equal(plan.reason,'already_ready_today');assert.equal(plan.nextEligibleDate,'2026-10-29');
      await query("UPDATE digests SET generated_at='2030-05-01T12:00:00Z' WHERE topic_id=$1 AND digest_date='2026-10-28'",[dailyId]);plan=await planned('fixture-daily');assert.equal(plan.eligible,false);
      await assert.rejects(()=>edition(dailyId,'2026-10-28'),error=>(error as {code:string}).code==='23505');assert.equal((await planned('fixture-daily')).eligible,false);
    });
    await t.test('pause/resume retains the last ready date; force cannot revive paused or archived themes',async()=>{
      await updateReadingTheme(owner,periodicId,{enabled:false});let plan=await planned('fixture-periodic','2026-10-30',true);assert.equal(plan.eligible,false);assert.equal(plan.reason,'paused');assert.equal(plan.nextEligibleDate,null);assert.equal(plan.lastReadyDate,'2026-10-27');
      assert.equal((await api('?collectionDue=1&date=2026-10-30&force=1&topic=fixture-periodic')).status,404);await updateReadingTheme(owner,periodicId,{enabled:true});assert.equal((await planned('fixture-periodic','2026-10-28')).eligible,false);assert.equal((await planned('fixture-periodic','2026-10-30')).eligible,true);
      const archived=await createReadingTheme(owner,{name:'Fixture archived',slug:'fixture-archived'});await archiveReadingTheme(owner,archived.id);assert.equal((await api('?collectionDue=1&date=2026-10-28&force=1&topic=fixture-archived')).status,404);assert.ok((await query('SELECT deleted_at FROM topics WHERE id=$1',[archived.id])).rows[0].deleted_at);
    });
    await t.test('default topics API stays all-enabled; due mode filters and explicit force is a read-only plan',async()=>{
      const defaults=await(await api()).json(),direct=await(await api('?collectionDue=0')).json();assert.deepEqual(Object.keys(defaults),['topics']);assert.deepEqual(defaults,direct);assert.ok(defaults.topics.some((topic:any)=>topic.slug==='fixture-daily'));assert.ok(defaults.topics.some((topic:any)=>topic.slug==='fixture-periodic'));assert.equal(defaults.topics.some((topic:any)=>topic.slug==='fixture-archived'),false);
      const response=await api('?collectionDue=1&date=2026-10-28'),due=await response.json();assert.equal(response.headers.get('cache-control'),'no-store');assert.equal(due.date,'2026-10-28');assert.equal(due.timezone,'Asia/Shanghai');assert.equal(due.force,false);assert.equal(due.topics.some((topic:any)=>topic.slug==='fixture-periodic'),false);assert.ok(due.plan.some((topic:any)=>topic.slug==='fixture-periodic'&&!topic.eligible));
      const count=(await query('SELECT COUNT(*)::text AS count FROM digests')).rows[0].count,forced=await(await api('?collectionDue=1&date=2026-10-28&force=1&topic=fixture-periodic')).json();assert.equal(forced.topics.length,1);assert.equal(forced.topics[0].eligible,true);assert.equal(forced.topics[0].reason,'manual_force');assert.equal(forced.topics[0].nextEligibleDate,'2026-10-30');assert.equal((await query('SELECT COUNT(*)::text AS count FROM digests')).rows[0].count,count);
      for(const suffix of ['?collectionDue=1&date=2026-02-30','?collectionDue=1&force=true','?collectionDue=1&topic=../bad'])assert.equal((await api(suffix)).status,400);
      const settings=await listReadingThemes(owner);assert.ok(settings.find(theme=>theme.id===periodicId)?.collection);assert.equal(settings.find(theme=>theme.id===periodicId)?.collection_interval_days,3);
    });
    await t.test('candidate Prompt actually consumes the due endpoint, rechecks eligibility and keeps the original engine constraints',async()=>{
      const prompt=readFileSync(join(process.cwd(),'docs','DAILY_TASK_PROMPT.md'),'utf8');assert.match(prompt,/api\/topics\?collectionDue=1&date=YYYY-MM-DD/);assert.match(prompt,/eligible=true/);assert.match(prompt,/写入前再次读取/);assert.match(prompt,/正常每日任务禁止自行设置 force/);assert.match(prompt,/不要.*generated_at\+24h/);assert.match(prompt,/mimo_web_search\.py/);assert.match(prompt,/禁止 x_search/);
    });
  }finally{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};await(await state.readerEmbedded)?.close();state.readerEmbedded=undefined;}
});
