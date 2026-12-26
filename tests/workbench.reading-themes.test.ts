import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {query} from '../src/lib/db';
import {archiveReadingTheme,createReadingTheme,listReadingThemes,updateReadingTheme} from '../src/lib/workbench/reading-themes';
import type {Actor} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-reading-theme-test-'));
const owner:Actor={id:'reading-theme-test-owner',type:'owner',name:'Reading theme test',scopes:['*']};
const agent:Actor={id:'reading-theme-test-agent',type:'agent',name:'Reading agent',scopes:['*']};
after(async()=>{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};const pending=state.readerEmbedded;if(pending)await(await pending).close();delete state.readerEmbedded;});

test('reading themes use Reader topics, stable slugs and preserved digest relations',async(t)=>{
  let id=0;
  await query('CREATE TABLE topics(id SERIAL PRIMARY KEY,name TEXT NOT NULL,slug TEXT NOT NULL UNIQUE,description TEXT NOT NULL DEFAULT \'\',query_hints TEXT NOT NULL DEFAULT \'\',enabled BOOLEAN NOT NULL DEFAULT TRUE,sort_order INT NOT NULL DEFAULT 0,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),deleted_at TIMESTAMPTZ)');
  await query("CREATE TABLE digests(id SERIAL PRIMARY KEY,topic_id INT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,digest_date DATE NOT NULL,headline TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'ready')");
  await query("CREATE TABLE digest_items(id SERIAL PRIMARY KEY,digest_id INT NOT NULL REFERENCES digests(id),title TEXT NOT NULL DEFAULT 'Fixture source item')");
  await t.test('Owner creates a real legacy topic and keywords are configuration only',async()=>{
    const item=await createReadingTheme(owner,{name:'汽车科技',slug:'automotive-tech',description:'真实行业配置',query_hints:'改装 AI\n自动驾驶',enabled:true,sort_order:20});id=item.id;
    assert.equal(typeof id,'number');assert.equal(item.query_hints,'改装 AI\n自动驾驶');assert.equal(item.slug,'automotive-tech');assert.equal((await listReadingThemes(owner)).length,1);
    assert.equal((await query<{count:string}>('SELECT COUNT(*)::text AS count FROM wb_records WHERE kind=$1',['topics'])).rows[0].count,'0');
    assert.equal((await query<{count:string}>('SELECT COUNT(*)::text AS count FROM digests')).rows[0].count,'0');
    await query('INSERT INTO digests(topic_id,digest_date,headline) VALUES($1,$2,$3)',[id,'2026-10-28','Existing history fixture']);
  });
  await t.test('duplicate and malformed slugs do not overwrite existing topic',async()=>{
    await assert.rejects(createReadingTheme(owner,{name:'Overwrite attempt',slug:'automotive-tech'}),(e:any)=>e.status===409&&e.code==='reading_theme_slug_exists');
    for(const slug of ['汽车','Bad-Slug','../escape','two--parts','bad_slug'])await assert.rejects(createReadingTheme(owner,{name:'Invalid',slug}),(e:any)=>e.status===400);
    assert.equal((await listReadingThemes(owner))[0].name,'汽车科技');
  });
  await t.test('editable fields update while the slug and original topic ID remain stable',async()=>{
    const changed=await updateReadingTheme(owner,id,{name:'汽车与AI',description:'更新说明',query_hints:"AI fleet; DROP TABLE topics; --",sort_order:4});
    assert.equal(changed.id,id);assert.equal(changed.slug,'automotive-tech');assert.equal(changed.sort_order,4);assert.equal(changed.query_hints,"AI fleet; DROP TABLE topics; --");
    await assert.rejects(updateReadingTheme(owner,id,{slug:'new-address'}),(e:any)=>e.status===409&&e.code==='reading_theme_slug_immutable');
    await assert.rejects(updateReadingTheme(owner,id,{enabled:'false'}),(e:any)=>e.status===400);
    await assert.rejects(updateReadingTheme(owner,id,{sort_order:1.5}),(e:any)=>e.status===400);
    assert.equal((await query<{count:string}>('SELECT COUNT(*)::text AS count FROM topics')).rows[0].count,'1');
  });
  await t.test('disable preserves visible owner configuration and legacy history',async()=>{
    const disabled=await updateReadingTheme(owner,String(id),{enabled:false});assert.equal(disabled.enabled,false);assert.equal(disabled.deleted_at,null);
    assert.equal((await listReadingThemes(owner)).length,1);assert.equal((await query('SELECT topic_id FROM digests')).rows[0].topic_id,id);
    await updateReadingTheme(owner,id,{enabled:true});
  });
  await t.test('Agent scopes cannot substitute for Owner authority',async()=>{
    await assert.rejects(listReadingThemes(agent),(e:any)=>e.status===403);
    await assert.rejects(createReadingTheme(agent,{name:'No',slug:'no'}),(e:any)=>e.status===403);
    await assert.rejects(updateReadingTheme(agent,id,{name:'No'}),(e:any)=>e.status===403);
    await assert.rejects(archiveReadingTheme(agent,id),(e:any)=>e.status===403);
  });
  await t.test('soft archive retains topic row, digest foreign key and reserved slug',async()=>{
    const archived=await archiveReadingTheme(owner,id);assert.ok(archived.deleted_at);assert.equal(archived.enabled,false);assert.equal((await listReadingThemes(owner)).length,0);
    assert.equal((await query('SELECT topic_id FROM digests')).rows[0].topic_id,id);assert.equal((await query<{count:string}>('SELECT COUNT(*)::text AS count FROM topics')).rows[0].count,'1');
    await assert.rejects(createReadingTheme(owner,{name:'Reuse archived slug',slug:'automotive-tech'}),(e:any)=>e.status===409);
    await assert.rejects(updateReadingTheme(owner,id,{name:'Archived edit'}),(e:any)=>e.status===404);
    const actions=await query('SELECT action FROM wb_audit WHERE resource_kind=$1 ORDER BY created_at',['reading-themes']);assert.ok(actions.rows.some(r=>r.action==='reading_theme.created'));assert.ok(actions.rows.some(r=>r.action==='reading_theme.updated'));assert.ok(actions.rows.some(r=>r.action==='reading_theme.archived'));
  });
  await t.test('invalid IDs cannot enter SQL or archive a different row',async()=>{
    for(const value of ['1 OR 1=1','../1',0,-1,1.1,2147483648])await assert.rejects(archiveReadingTheme(owner,value),(e:any)=>e.status===400);
  });
});
