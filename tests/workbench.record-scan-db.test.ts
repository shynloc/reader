import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {query} from '../src/lib/db';
import {ensureWorkbenchSchema} from '../src/lib/workbench/schema';
import {getRecordScanVersions,scanRecords} from '../src/lib/workbench/records';
import type {Actor} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-scan-test-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');Object.assign(process.env,{NODE_ENV:'test'});
after(async()=>{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;});
test('real SQL scans immutable IDs and detects same-count edits and replacements',async()=>{
  const owner:Actor={id:'fixture-owner',name:'Synthetic',type:'owner',scopes:['*']};await ensureWorkbenchSchema();
  for(const id of ['b-item','A-item','a-item'])await query("INSERT INTO wb_records(id,kind,data,revision,created_at,updated_at) VALUES($1,'articles',$2::jsonb,1,'2020-01-01','2020-01-01')",[id,JSON.stringify({title:'synthetic '+id})]);
  await query("INSERT INTO wb_records(id,kind,data,revision,created_at,updated_at) VALUES('topic-1','topics','{\"title\":\"synthetic\"}'::jsonb,1,'2020-01-01','2020-01-01')");
  const first=await scanRecords('articles',owner,{limit:2,after:''});assert.deepEqual(first.map(x=>x.id),['A-item','a-item']);const second=await scanRecords('articles',owner,{limit:2,after:first.at(-1)!.id});assert.deepEqual(second.map(x=>x.id),['b-item']);
  const before=await getRecordScanVersions(owner);assert.equal(before.articles.count,3);await query("UPDATE wb_records SET revision=revision+1 WHERE id='a-item'");const updated=await getRecordScanVersions(owner);assert.equal(updated.articles.count,3);assert.notEqual(updated.articles.fingerprint,before.articles.fingerprint);
  await query("INSERT INTO wb_article_ingest_keys(key,kind,article_id,source_id,details) VALUES('fixture-origin','origin','a-item','fixture-feed','{\"type\":\"rss\"}'::jsonb)");const originChanged=await getRecordScanVersions(owner);assert.equal(originChanged.articles.count,updated.articles.count);assert.notEqual(originChanged.articles.fingerprint,updated.articles.fingerprint);
  await query("DELETE FROM wb_records WHERE id='b-item'");await query("INSERT INTO wb_records(id,kind,data,revision,created_at,updated_at) VALUES('c-item','articles','{\"title\":\"synthetic\"}'::jsonb,1,'2020-01-01','2020-01-01')");const replaced=await getRecordScanVersions(owner);assert.equal(replaced.articles.count,3);assert.notEqual(replaced.articles.fingerprint,updated.articles.fingerprint);
  const scoped:Actor={id:'fixture-agent',name:'Synthetic',type:'agent',scopes:['articles:read']},versions=await getRecordScanVersions(scoped);assert.ok(versions.articles);assert.equal(versions.topics,undefined);await assert.rejects(scanRecords('topics',scoped,{limit:2,after:''}));await assert.rejects(scanRecords('articles',owner,{limit:501,after:''}));await assert.rejects(scanRecords('articles',owner,{limit:2,after:'../unsafe'}));
});
