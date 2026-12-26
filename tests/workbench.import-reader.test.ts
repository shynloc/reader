import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {query} from '../src/lib/db';
import {getDigestItems,getTopicBySlug,listDigestDates,loadDigestBundle} from '../src/lib/data';
import {GET as digestsGET} from '../src/app/api/digests/route';
import {GET as rssGET} from '../src/app/rss.xml/route';
import {importReaderBundle,migrateReadingState,readerArticleId,type ReaderBundle} from '../src/lib/workbench/import-reader';
import {createRecord,getRecord,updateRecord} from '../src/lib/workbench/records';
import type {Actor} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-import-reader-test-'));
const owner:Actor={id:'reader-import-owner',name:'Reader import test owner',type:'owner',scopes:['*']},agent:Actor={...owner,id:'reader-import-agent',type:'agent'};
after(async()=>{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;});
const bundle:ReaderBundle={schemaVersion:1,source:{id:'https://reader.jintao.co.uk',scope:'database-business-export',complete:true,exportedAt:'2026-10-28T08:00:00Z',counts:{topics:2,digests:2,items:3}},topics:[{id:1,slug:'ai',name:'AI & research',description:'Fixture topic',query_hints:'fixture only',enabled:true,sort_order:0},{id:9,slug:'tools',name:'Original tools',enabled:true,sort_order:1}],digests:[{id:21,topic_id:1,digest_date:'2026-09-01',headline:'Fixture <news>',overview:'Real exported fixture',generated_at:'2026-09-01T01:00:00Z',status:'ready',meta:{hot_count:1}},{id:22,topic_id:9,digest_date:'2026-09-02',headline:'Source headline',generated_at:'2026-09-02T01:00:00Z',status:'ready'}],items:[{id:101,digest_id:21,title:'Fixture & news',source_url:'https://example.test/fixture-one',summary:'First fixture summary',original_excerpt:'Fixture excerpt',published_at:'2026-08-31T16:00:00Z',kind:'news',item_group:'quality',sort_order:1,score:8},{id:102,digest_id:21,title:'Earlier sort fixture',source_url:'https://example.test/fixture-two',summary:'Second fixture',sort_order:0,score:3},{id:201,digest_id:22,title:'Tools original fixture',source_url:'https://example.test/tools',summary:'Original source summary',sort_order:0}]};
const clone=()=>structuredClone(bundle);
const count=async(table:string)=>(await query<{count:string}>(`SELECT COUNT(*)::text AS count FROM ${table}`)).rows[0].count;
async function initialize(){
  await query(`CREATE TABLE topics(id SERIAL PRIMARY KEY,name TEXT NOT NULL,slug TEXT NOT NULL UNIQUE,description TEXT NOT NULL DEFAULT '',query_hints TEXT NOT NULL DEFAULT '',enabled BOOLEAN NOT NULL DEFAULT TRUE,sort_order INT NOT NULL DEFAULT 0,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),deleted_at TIMESTAMPTZ)`);
  await query(`CREATE TABLE digests(id SERIAL PRIMARY KEY,topic_id INT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,digest_date DATE NOT NULL,headline TEXT NOT NULL DEFAULT '',overview TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'ready',generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),meta JSONB NOT NULL DEFAULT '{}'::jsonb,UNIQUE(topic_id,digest_date))`);
  await query(`CREATE TABLE digest_items(id SERIAL PRIMARY KEY,digest_id INT NOT NULL REFERENCES digests(id) ON DELETE CASCADE,kind TEXT NOT NULL DEFAULT 'other',item_group TEXT NOT NULL DEFAULT 'quality',title TEXT NOT NULL,summary TEXT NOT NULL DEFAULT '',why_matters TEXT NOT NULL DEFAULT '',source_url TEXT NOT NULL DEFAULT '',author TEXT NOT NULL DEFAULT '',published_at TIMESTAMPTZ,engagement JSONB NOT NULL DEFAULT '{}'::jsonb,score REAL NOT NULL DEFAULT 0,original_excerpt TEXT NOT NULL DEFAULT '',sort_order INT NOT NULL DEFAULT 0)`);
  await query("INSERT INTO topics(name,slug) VALUES('Unrelated local','unrelated-local')");
  const local=(await query("INSERT INTO topics(name,slug,description,query_hints,enabled,deleted_at) VALUES('Owner renamed tools','tools','Owner description','Owner query',false,'2026-10-01') RETURNING id")).rows[0];
  const digest=(await query("INSERT INTO digests(topic_id,digest_date,headline,generated_at) VALUES($1,'2026-09-02','Owner edited headline','2026-09-02T02:00:00Z') RETURNING id",[local.id])).rows[0];
  await query("INSERT INTO digest_items(digest_id,title,source_url,summary) VALUES($1,'Tools original fixture','https://example.test/tools','Owner edited original summary')",[digest.id]);
  await createRecord('articles',{title:'Owner edited article',url:bundle.items[0].source_url,legacyItemId:101,origin:'reader',read:true,starred:true,later:true,summary:'Owner article summary'},owner,{id:readerArticleId(bundle.items[0],'ai','2026-09-01')});
}

test('Reader imports business history with stable identity and preserved owner state',async(t)=>{
  await initialize();
  await t.test('Owner only, sensitive packages and invalid references fail before content writes',async()=>{
    await assert.rejects(()=>importReaderBundle(agent,bundle),(e:any)=>e.status===403);
    await assert.rejects(()=>migrateReadingState(agent,{readIds:[101]}),(e:any)=>e.status===403);
    for(const invalid of [{...clone(),page_views:[]},{...clone(),users:[]},{...clone(),items:[{...bundle.items[0],digest_id:999}]},{...clone(),digests:[{...bundle.digests[0],generated_at:null}]},{...clone(),digests:[{...bundle.digests[0],meta:{apiKey:'fixture-sensitive-value'}}]}])await assert.rejects(()=>importReaderBundle(owner,invalid),(e:any)=>e.status===400);
    assert.equal(await count('digests'),'1');assert.equal(await count('digest_items'),'1');assert.equal(await count('wb_records'),'1');
  });
  await t.test('dry run counts both schemas without inserting content',async()=>{
    const report=await importReaderBundle(owner,bundle,{dryRun:true});assert.equal(report.source.complete,true);assert.equal(report.created.topics,1);assert.equal(report.preserved.topics,1);assert.equal(report.created.digests,1);assert.equal(report.preserved.digests,1);assert.equal(report.created.items,2);assert.equal(report.preserved.items,1);assert.equal(report.created.articles,2);assert.equal(report.preserved.articles,1);
    assert.equal(await count('topics'),'2');assert.equal(await count('digests'),'1');assert.equal(await count('digest_items'),'1');assert.equal(await count('wb_records'),'1');assert.equal(await count('wb_reader_item_map'),'0');
  });
  await t.test('slug/date mapping handles numeric collisions and keeps both original and workbench edits',async()=>{
    const report=await importReaderBundle(owner,bundle);assert.equal(report.created.articles,2);assert.equal(report.created.items,2);assert.equal(report.mappings.length,3);
    const ai=await getTopicBySlug('ai'),tools=await getTopicBySlug('tools',true);assert.ok(ai);assert.notEqual(ai.id,1);assert.equal(tools?.name,'Owner renamed tools');assert.equal(tools?.description,'Owner description');assert.equal(tools?.query_hints,'Owner query');assert.equal(tools?.enabled,false);assert.ok((tools as any)?.deleted_at);
    const local=await loadDigestBundle('ai','2026-09-01');assert.ok(local?.digest);assert.notEqual(local.digest.id,21);assert.deepEqual((await getDigestItems(local.digest.id)).map(row=>row.title),['Earlier sort fixture','Fixture & news']);
    const article=await getRecord('articles',readerArticleId(bundle.items[0],'ai','2026-09-01'),owner);assert.equal(article.data.title,'Owner edited article');assert.equal(article.data.summary,'Owner article summary');assert.equal(article.data.read,true);assert.equal(article.data.starred,true);assert.equal(article.data.later,true);assert.equal(article.revision,1);
    const imported=await getRecord('articles',readerArticleId(bundle.items[1],'ai','2026-09-01'),owner);assert.equal(imported.data.legacyItemId,102);assert.equal(imported.data.digestId,local.digest.id);assert.match(String(imported.data.readerUrl),/^\/daily\?topic=ai&date=2026-09-01#item-\d+$/);assert.equal(imported.data.publishedAt,null);
    const toolsDigest=await loadDigestBundle('tools','2026-09-02');assert.equal(toolsDigest?.digest?.headline,'Owner edited headline');assert.equal(toolsDigest?.items[0].summary,'Owner edited original summary');
  });
  await t.test('repeated imports neither reset marks nor overwrite newer original editions',async()=>{
    const id=readerArticleId(bundle.items[1],'ai','2026-09-01'),article=await getRecord('articles',id,owner);await updateRecord('articles',id,{title:'Owner revised later',later:true,starred:true},article.revision,owner);
    await query("UPDATE digest_items SET summary='Owner latest source summary' WHERE title='Earlier sort fixture'");
    const report=await importReaderBundle(owner,bundle);assert.deepEqual(report.created,{topics:0,digests:0,items:0,articles:0,mappings:0});assert.equal(report.preserved.articles,3);assert.equal((await getRecord('articles',id,owner)).data.title,'Owner revised later');assert.equal((await loadDigestBundle('ai','2026-09-01'))?.items[0].summary,'Owner latest source summary');assert.equal(await count('digest_items'),'3');
  });
  await t.test('legacy read and star IDs map through source IDs, report misses and only set positive marks',async()=>{
    const report=await migrateReadingState(owner,{readIds:[101,'102',102,999,'not-an-id'],starIds:['201']});assert.equal(report.read.matched.length,2);assert.deepEqual(report.read.unmatched,['999','not-an-id']);assert.equal(report.read.matched[0].alreadySet,true);assert.equal(report.star.matched.length,1);assert.equal(report.updated,2);
    const second=await getRecord('articles',readerArticleId(bundle.items[1],'ai','2026-09-01'),owner);assert.equal(second.data.read,true);assert.equal(second.data.starred,true);assert.equal(second.data.later,true);assert.equal(second.data.title,'Owner revised later');
    const again=await migrateReadingState(owner,{readIds:[101,102],starIds:[201]});assert.equal(again.updated,0);await migrateReadingState(owner,{readIds:[],starIds:[]});assert.equal((await getRecord('articles',second.id,owner)).data.read,true);
    await assert.rejects(()=>migrateReadingState(owner,{readIds:[201],starIds:'invalid'}),(e:any)=>e.status===400);assert.equal((await getRecord('articles',readerArticleId(bundle.items[2],'tools','2026-09-02'),owner)).data.read,false);
  });
  await t.test('reused legacy IDs with different content fail before inserting another edition',async()=>{
    const changed=clone();changed.items[0].source_url='https://example.test/changed';changed.digests[0].digest_date='2026-09-03';const before=await count('digests');await assert.rejects(()=>importReaderBundle(owner,changed),(e:any)=>e.status===409&&e.code==='reader_mapping_conflict');assert.equal(await count('digests'),before);
  });
  await t.test('recreated original edition IDs can reattach anchors without rewriting articles',async()=>{
    const edition=await loadDigestBundle('ai','2026-09-01'),old=edition!.items.find(item=>item.title==='Earlier sort fixture')!;
    await query('DELETE FROM digest_items WHERE id=$1',[old.id]);const next=(await query('INSERT INTO digest_items(digest_id,title,source_url,summary,sort_order) VALUES($1,$2,$3,$4,$5) RETURNING id',[old.digest_id,old.title,old.source_url,'Owner recreated summary',old.sort_order])).rows[0];
    assert.notEqual(old.id,next.id);const report=await importReaderBundle(owner,bundle);assert.equal(report.created.articles,0);assert.equal(report.mappings.find(item=>item.legacyItemId==='102')?.localItemId,next.id);
    const state=await migrateReadingState(owner,{readIds:[102]});assert.equal(state.read.matched[0].localItemId,next.id);assert.equal((await getRecord('articles',readerArticleId(bundle.items[1],'ai','2026-09-01'),owner)).data.title,'Owner revised later');
  });
  await t.test('partial public exports stay explicitly partial and complete count claims must match',async()=>{
    const partial=clone();partial.source={scope:'public-api-60-dates',complete:true};const report=await importReaderBundle(owner,partial,{dryRun:true});assert.equal(report.source.complete,false);assert.ok(report.warnings.length);assert.match(report.message,/所提供范围/);
    const mismatch=clone();mismatch.source!.counts!.items=4;await assert.rejects(()=>importReaderBundle(owner,mismatch),(e:any)=>e.code==='reader_bundle_incomplete');
  });
  await t.test('old slug/date routes include archived history and RSS uses the actual imported originals',async()=>{
    const response=await digestsGET(new Request('http://localhost/api/digests?topic=tools&date=2026-09-02'));assert.equal(response.status,200);const body=await response.json();assert.equal(body.topic.name,'Owner renamed tools');assert.equal(body.digest.headline,'Owner edited headline');assert.equal(body.items.length,1);
    const feed=await rssGET(),xml=await feed.text();assert.match(feed.headers.get('content-type')||'',/application\/rss\+xml/);assert.match(xml,/AI &amp; research/);assert.match(xml,/Fixture &lt;news&gt;/);assert.match(xml,/Earlier sort fixture/);assert.match(xml,/\?topic=ai&amp;date=2026-09-01/);assert.doesNotMatch(xml,/Owner renamed tools/);
    const active=await getTopicBySlug('ai');await query('UPDATE topics SET enabled=false WHERE id=$1',[active!.id]);assert.doesNotMatch(await(await rssGET()).text(),/<item>/);await query('UPDATE topics SET enabled=true WHERE id=$1',[active!.id]);
  });
  await t.test('dates API defaults to 60 and cursor pagination returns every ready date once',async()=>{
    const topic=await getTopicBySlug('ai');await query("INSERT INTO digests(topic_id,digest_date,generated_at,status) SELECT $1,('2025-01-01'::date+n::int),('2025-01-01'::date+n::int)::timestamptz,'ready' FROM generate_series(0,74) n",[topic!.id]);
    const first=await(await digestsGET(new Request('http://localhost/api/digests?dates=1'))).json();assert.equal(first.dates.length,60);assert.equal(first.hasMore,true);assert.equal(first.nextBefore,first.dates.at(-1));const all=await listDigestDates(3660);assert.equal(all.length,77);
    const found:string[]=[];let before='';for(let page=0;page<20;page++){const result=await(await digestsGET(new Request('http://localhost/api/digests?dates=1&limit=7'+(before?'&before='+before:'')))).json();found.push(...result.dates);if(!result.hasMore)break;assert.ok(result.nextBefore);before=result.nextBefore;}
    assert.deepEqual(found,all);assert.equal(new Set(found).size,found.length);const max=await(await digestsGET(new Request('http://localhost/api/digests?dates=1&limit=3660'))).json();assert.deepEqual(max.dates,all);assert.equal(max.hasMore,false);assert.equal(max.nextBefore,null);
    for(const queryString of ['limit=0','limit=3661','limit=1.1','limit=no','before=2026-02-30','before=wrong'])assert.equal((await digestsGET(new Request('http://localhost/api/digests?dates=1&'+queryString))).status,400);
  });
  await t.test('real readonly baseline has the advertised business counts and no private tables',async()=>{
    const baseline=JSON.parse(readFileSync(join(process.cwd(),'data/reader/reader-business-baseline.json'),'utf8'));assert.deepEqual(Object.keys(baseline).sort(),['digests','items','schemaVersion','source','topics']);assert.equal(baseline.topics.length,baseline.source.counts.topics);assert.equal(baseline.digests.length,baseline.source.counts.digests);assert.equal(baseline.items.length,baseline.source.counts.items);assert.equal(baseline.source.scope,'database-business-export');
    baseline.source.id+='\u0023isolated-readonly-baseline-test';
    const before=await count('wb_records');const report=await importReaderBundle(owner,baseline,{dryRun:true});assert.equal(report.source.complete,true);assert.equal(report.counts.items,baseline.items.length);assert.equal(await count('wb_records'),before);
  });
});
