import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import React,{createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {mkdirSync,mkdtempSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {query} from '../src/lib/db';
import {lookupLegacyReaderAnchor} from '../src/lib/reader-legacy';
import {dailyReaderHref,legacyReaderRedirect,resolveReaderAnchor,readerItemIdFromHash,type LegacyReaderAnchorResult} from '../src/lib/reader-links';
import {GET} from '../src/app/api/reader-legacy-anchor/route';
import {GET as rssGET} from '../src/app/rss.xml/route';
import {importReaderBundle,READER_SOURCE} from '../src/lib/workbench/import-reader';
import {loadDigestBundle,getMustReadForDate} from '../src/lib/data';
import {LegacyReaderAnchor} from '../src/components/LegacyReaderAnchor';
import {ItemCard} from '../src/components/ItemCard';
import {MustRead} from '../src/components/MustRead';
import {DigestView} from '../src/components/DigestView';
import {SiteHeader} from '../src/components/SiteHeader';
import type {Actor} from '../src/lib/workbench/types';

// Next uses automatic JSX; the standalone tsx test runner preserves this repo's JSX configuration.
(globalThis as unknown as {React:typeof React}).React=React;
mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-legacy-anchor-test-'));
const owner:Actor={id:'legacy-anchor-fixture-owner',name:'Legacy public anchor fixture',type:'owner',scopes:['*']};
const request=(params='topic=ai&date=2026-07-28&id=21')=>new Request('http://localhost/api/reader-legacy-anchor?'+params);
after(async()=>{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;});

test('legacy redirects and canonical local links never confuse two numeric ID namespaces',()=>{
  assert.equal(legacyReaderRedirect({topic:'ai',date:'2026-07-28'}),'/daily?topic=ai&date=2026-07-28&legacy=1');assert.equal(legacyReaderRedirect({}),null);
  assert.equal(dailyReaderHref('ai','2026-07-28',1),'/daily?topic=ai&date=2026-07-28#item-1');assert.equal(dailyReaderHref(),'/daily');
  assert.deepEqual(resolveReaderAnchor('#item-21',{status:'mapped',itemId:1},[1,21]),{kind:'target',itemId:1});
  assert.deepEqual(resolveReaderAnchor('#item-1',{status:'mapped',itemId:9},[1,9],false),{kind:'none'});
  for(const result of [{status:'unavailable'} as const,{status:'mapped',itemId:999} as const])assert.deepEqual(resolveReaderAnchor('#item-21',result,[1,21]),{kind:'unavailable'});
  assert.deepEqual(resolveReaderAnchor('#item-21',{status:'unmapped'},[21]),{kind:'target',itemId:21});assert.deepEqual(resolveReaderAnchor('#item-21',{status:'unmapped'},[1]),{kind:'unavailable'});
  for(const hash of ['#item-0','#item--1','#item-01','#item-2147483648','#item-1.5','#other'])assert.equal(readerItemIdFromHash(hash),null);
});

test('public lookup is read-only, scoped, numeric-only and compatible with actual imported item 21',async(t)=>{
  await t.test('an absent mapping schema remains absent after a public lookup',async()=>{
    const response=await GET(request());assert.equal(response.status,200);assert.deepEqual(await response.json(),{status:'unmapped'});
    const names=(await query("SELECT to_regclass('wb_reader_item_map')::text AS mapping,to_regclass('wb_records')::text AS records,to_regclass('topics')::text AS topics")).rows[0];assert.deepEqual(names,{mapping:null,records:null,topics:null});
  });
  await query(`CREATE TABLE topics(id SERIAL PRIMARY KEY,name TEXT NOT NULL,slug TEXT NOT NULL UNIQUE,description TEXT NOT NULL DEFAULT '',query_hints TEXT NOT NULL DEFAULT '',enabled BOOLEAN NOT NULL DEFAULT TRUE,sort_order INT NOT NULL DEFAULT 0,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),deleted_at TIMESTAMPTZ)`);
  await query(`CREATE TABLE digests(id SERIAL PRIMARY KEY,topic_id INT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,digest_date DATE NOT NULL,headline TEXT NOT NULL DEFAULT '',overview TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'ready',generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),meta JSONB NOT NULL DEFAULT '{}'::jsonb,UNIQUE(topic_id,digest_date))`);
  await query(`CREATE TABLE digest_items(id SERIAL PRIMARY KEY,digest_id INT NOT NULL REFERENCES digests(id) ON DELETE CASCADE,kind TEXT NOT NULL DEFAULT 'other',item_group TEXT NOT NULL DEFAULT 'quality',title TEXT NOT NULL,summary TEXT NOT NULL DEFAULT '',why_matters TEXT NOT NULL DEFAULT '',source_url TEXT NOT NULL DEFAULT '',author TEXT NOT NULL DEFAULT '',published_at TIMESTAMPTZ,engagement JSONB NOT NULL DEFAULT '{}'::jsonb,score REAL NOT NULL DEFAULT 0,original_excerpt TEXT NOT NULL DEFAULT '',sort_order INT NOT NULL DEFAULT 0)`);
  const baseline=JSON.parse(readFileSync(join(process.cwd(),'data/reader/reader-business-baseline.json'),'utf8')),original=baseline.items.find((item:any)=>item.id===21),digest=baseline.digests.find((row:any)=>row.id===original.digest_id),topic=baseline.topics.find((row:any)=>row.id===digest.topic_id);
  assert.equal(topic.slug,'ai');assert.equal(digest.digest_date,'2026-07-28');assert.equal(original.title,'AI 公司批量采购并拆书扫描：稀有实体书被送进训练流水线');
  await importReaderBundle(owner,{schemaVersion:1,source:{id:READER_SOURCE,scope:'public-api',complete:false},topics:[topic],digests:[digest],items:[original]});
  const edition=await loadDigestBundle('ai','2026-07-28'),local=edition!.items[0];assert.equal(local.id,1);
  await query("INSERT INTO digest_items(id,digest_id,title,source_url) VALUES(21,$1,'Same-number collision fixture, not the old article','https://example.invalid/local-collision')",[edition!.digest!.id]);
  await t.test('actual old 21 maps to imported local 1 despite a different item 21 in the same edition',async()=>{
    const response=await GET(request());assert.equal(response.status,200);assert.equal(response.headers.get('Cache-Control'),'no-store');const body=await response.json();assert.deepEqual(body,{status:'mapped',itemId:1});assert.deepEqual(resolveReaderAnchor('#item-21',body as LegacyReaderAnchorResult,[1,21]),{kind:'target',itemId:1});
    assert.doesNotMatch(JSON.stringify(body),/article|reader-|owner|credential|secret/i);
  });
  await t.test('null, moved, non-ready and mismatched mappings refuse colliding local IDs',async()=>{
    await query('UPDATE wb_reader_item_map SET local_item_id=NULL WHERE source_id=$1 AND legacy_item_id=$2',[READER_SOURCE,'21']);assert.deepEqual(await lookupLegacyReaderAnchor({topic:'ai',date:'2026-07-28',id:'21'}),{status:'unavailable'});
    await query('UPDATE wb_reader_item_map SET local_item_id=$3 WHERE source_id=$1 AND legacy_item_id=$2',[READER_SOURCE,'21',local.id]);
    for(const params of ['topic=ai&date=2026-07-29&id=21','topic=tools&date=2026-07-28&id=21'])assert.deepEqual(await(await GET(request(params))).json(),{status:'unavailable'});
    const other=(await query("INSERT INTO digests(topic_id,digest_date) VALUES($1,'2026-07-29') RETURNING id",[edition!.topic.id])).rows[0];const moved=(await query("INSERT INTO digest_items(digest_id,title) VALUES($1,'Different-day fixture') RETURNING id",[other.id])).rows[0];
    await query('UPDATE wb_reader_item_map SET local_item_id=$3 WHERE source_id=$1 AND legacy_item_id=$2',[READER_SOURCE,'21',moved.id]);assert.deepEqual(await(await GET(request())).json(),{status:'unavailable'});
    await query('UPDATE wb_reader_item_map SET local_item_id=$3 WHERE source_id=$1 AND legacy_item_id=$2',[READER_SOURCE,'21',local.id]);await query("UPDATE digests SET status='failed' WHERE id=$1",[edition!.digest!.id]);assert.deepEqual(await(await GET(request())).json(),{status:'unavailable'});await query("UPDATE digests SET status='ready' WHERE id=$1",[edition!.digest!.id]);
  });
  await t.test('source cannot be changed and malformed public parameters never return private values',async()=>{
    await query('INSERT INTO wb_reader_item_map(source_id,legacy_item_id,article_id,local_item_id,topic_slug,digest_date) VALUES($1,$2,$3,$4,$5,$6)',[READER_SOURCE+'#local-database','77','OWNER_PRIVATE_SENTINEL',21,'ai','2026-07-28']);
    assert.deepEqual(await(await GET(request('topic=ai&date=2026-07-28&id=77'))).json(),{status:'unmapped'});
    for(const params of ['topic=ai&date=2026-07-28&id=21&source=private','topic=ai&date=2026-07-28&id=21&id=1','topic=../secret&date=2026-07-28&id=21','topic=ai&date=2026-02-30&id=21','topic=ai&date=2026-07-28&id=2147483648','topic=ai&date=2026-07-28&id=01']){const response=await GET(request(params));assert.equal(response.status,400);assert.doesNotMatch(await response.text(),/OWNER_PRIVATE_SENTINEL|article_id|wb_records/);}
  });
  await t.test('legacy SSR cannot natively jump to a colliding ID before hydration; canonical links remain local',async()=>{
    const collision=(await loadDigestBundle('ai','2026-07-28'))!.items.find(item=>item.id===21)!;
    const content=createElement(ItemCard,{item:collision,index:0}),props={topicSlug:'ai',date:'2026-07-28',itemIds:[1,21],children:content};
    const legacy=renderToStaticMarkup(createElement(LegacyReaderAnchor,{...props,enabled:true}));assert.match(legacy,/id="reader-pending-item-21"/);assert.doesNotMatch(legacy,/id="item-21"/);
    const canonical=renderToStaticMarkup(createElement(LegacyReaderAnchor,{...props,enabled:false}));assert.match(canonical,/id="item-21"/);
    const mustRead=renderToStaticMarkup(createElement(MustRead,{items:await getMustReadForDate('2026-07-28'),date:'2026-07-28'}));assert.match(mustRead,/\/daily\?topic=ai&amp;date=2026-07-28#item-1/);assert.doesNotMatch(mustRead,/href="\/\?|legacy=/);
    const view=renderToStaticMarkup(createElement(DigestView,{topic:edition!.topic,digest:edition!.digest,items:[local],date:'2026-07-28',topics:[edition!.topic]}));assert.match(view,/href="\/daily\?topic=ai/);assert.doesNotMatch(view,/href="\/\?|legacy=/);
    assert.match(renderToStaticMarkup(createElement(SiteHeader,{})),/href="\/daily"/);
    const feed=await(await rssGET()).text();assert.match(feed,/\/daily\?topic=ai&amp;date=/);assert.doesNotMatch(feed,/jintao\.co\.uk\/\?topic=/);
  });
});
