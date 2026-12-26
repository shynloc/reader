import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {previewBackup,restoreBackup} from '../src/lib/workbench/backup';
import {createRecord,getRecord,getRecordSecrets,updateRecord} from '../src/lib/workbench/records';
import {query} from '../src/lib/db';
import {WorkbenchError} from '../src/lib/workbench/errors';
import type {Actor,RecordData,RecordKind} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});
process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-backup-test-'));
process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');
const owner:Actor={id:'fixture-owner',name:'Backup Integration Fixture',type:'owner',scopes:['*']};
const agent:Actor={id:'fixture-agent',name:'Agent Fixture',type:'agent',scopes:['*']};
const date='2026-10-09T04:05:00.000Z';
const record=(kind:RecordKind,id:string,data:RecordData,revision=1)=>({id,kind,data,revision,createdAt:date,updatedAt:date,secretsConfigured:[]});
const expectCode=(code:string)=>(error:unknown)=>error instanceof WorkbenchError&&error.code===code;

test('backup preview and atomic restoration preserve identity without restoring execution credentials',async(t)=>{
  const backup={version:1,exportedAt:date,records:{
    accounts:[record('accounts','backup-account',{name:'Fixture account',platform:'wechat',connectorId:'backup-connector'})],
    articles:[record('articles','backup-article',{title:'Fixture article',source:'Fixture source',url:'https://example.test/story',sourceId:'backup-source',sourceDate:'2026-10-09'})],
    sources:[record('sources','backup-source',{name:'Fixture RSS',url:'https://example.test/rss',enabled:true})],
    topics:[record('topics','backup-topic',{title:'Fixture topic',articleIds:['backup-article'],accountIds:['backup-account']})],
    projects:[record('projects','backup-project',{title:'Fixture project',topicId:'backup-topic',accountIds:['backup-account'],body:'Fixture content'},7)],
    variants:[record('variants','backup-variant',{title:'Fixture variant',projectId:'backup-project',accountId:'backup-account',platform:'wechat',status:'published',body:'Fixture platform content'})],
    metrics:[record('metrics','backup-metric',{accountId:'backup-account',asOf:'2026-10-09',values:{followers:12},source:'Integration fixture'})],
    tasks:[record('tasks','backup-task',{title:'Fixture publication',type:'publish',status:'published',variantId:'backup-variant',accountId:'backup-account',connectorId:'backup-connector',snapshot:{title:'Fixture snapshot'},_publicationTrusted:true,_publicationPreparedBy:'old-owner',scheduledAt:'2026-10-30T01:00:00Z',confirmed:true})],
    connectors:[record('connectors','backup-connector',{name:'Fixture connector',enabled:true,verified:true,status:'connected',apiKey:'never-restore-this-secret',headers:{'X-API-Key':'never-restore-header'}})],
    models:[record('models','backup-model',{name:'Fixture model',model:'fixture-model',baseUrl:'https://example.test/v1',enabled:true,apiKey:'never-restore-model'})],
    search:[record('search','backup-search',{name:'Fixture search',enabled:true,token:'never-restore-search'})],
    assets:[record('assets','backup-asset',{name:'Fixture image',url:'https://example.test/image.png'})],
    analyses:[record('analyses','backup-analysis',{accountId:'backup-account',title:'Fixture analysis',body:'Historical fixture conclusion'})]
  }};
  await t.test('only Owner can preview or restore; unsupported identity/session records are rejected',async()=>{
    await assert.rejects(previewBackup(agent,backup),expectCode('owner_required'));
    await assert.rejects(restoreBackup(agent,{backup,previewHash:'a'.repeat(64)}),expectCode('owner_required'));
    await assert.rejects(previewBackup(owner,{version:1,records:{sessions:[]}}),expectCode('unsupported_backup_kind'));
    await assert.rejects(previewBackup(owner,{version:2,records:{}}),expectCode('invalid_backup'));
    await assert.rejects(restoreBackup(owner,{backup}),expectCode('backup_preview_required'));
  });
  await t.test('preview compiles the complete reference graph and removes credentials from its report',async()=>{
    const preview=await previewBackup(owner,backup);assert.equal(preview.canRestore,true);assert.equal(preview.summary.total,13);assert.equal(preview.summary.willCreate,13);assert.equal(preview.summary.secretsRemoved,4);assert.equal(preview.summary.missingReferences,0);
    assert.equal(JSON.stringify(preview).includes('never-restore'),false);assert.equal(preview.summary.publicationDisabled,2);assert.match(preview.previewHash,/^[a-f0-9]{64}$/);
    const changed=structuredClone(backup);changed.records.projects[0].data.body='Modified after preview';await assert.rejects(restoreBackup(owner,{backup:changed,previewHash:preview.previewHash}),expectCode('backup_preview_changed'));
    assert.equal((await query('SELECT id FROM wb_records')).rows.length,0);
  });
  await t.test('one atomic restore retains IDs, links, revision and historical business date',async()=>{
    const preview=await previewBackup(owner,backup);const restored=await restoreBackup(owner,{backup,previewHash:preview.previewHash});assert.equal(restored.created,13);
    const topic=await getRecord('topics','backup-topic',owner);assert.deepEqual(topic.data.articleIds,['backup-article']);
    const project=await getRecord('projects','backup-project',owner);assert.equal(project.revision,7);assert.equal(project.data.topicId,'backup-topic');assert.equal(project.createdAt,date);
    const metric=await getRecord('metrics','backup-metric',owner);assert.equal(metric.data.asOf,'2026-10-09');
    const task=await getRecord('tasks','backup-task',owner);assert.equal(task.data.status,'manual');assert.equal(task.data.executionDisabled,true);assert.equal(task.data._publicationTrusted,undefined);assert.equal(task.data._publicationPreparedBy,undefined);assert.equal(task.data.confirmed,false);assert.equal(task.data.scheduledAt,undefined);assert.equal(task.data.restoredStatus,'published');
    const variant=await getRecord('variants','backup-variant',owner);assert.equal(variant.data.status,'draft');assert.equal(variant.data.restoredStatus,'published');
    const connector=await getRecord('connectors','backup-connector',owner);assert.equal(connector.data.enabled,false);assert.equal(connector.data.verified,false);assert.deepEqual(await getRecordSecrets('connectors',connector.id),{});assert.equal(JSON.stringify(connector).includes('never-restore'),false);
    const stored=await query('SELECT data FROM wb_records');assert.equal(JSON.stringify(stored.rows).includes('never-restore'),false);
    const history=await query('SELECT revision FROM wb_record_versions WHERE record_id=$1',['backup-project']);assert.equal(history.rows[0].revision,7);
    const audit=await query('SELECT details FROM wb_audit WHERE action=$1',['backup.restored']);assert.equal(audit.rows[0].details.created,13);
  });
  await t.test('repeating with a fresh preview skips all existing records and preserves owner edits',async()=>{
    const current=await getRecord('projects','backup-project',owner);await updateRecord('projects',current.id,{body:'Newer owner edit'},current.revision,owner);
    const preview=await previewBackup(owner,backup);assert.equal(preview.canRestore,true);assert.equal(preview.summary.willCreate,0);assert.equal(preview.summary.skipped,13);assert.ok(preview.summary.conflicts>=1);
    const restored=await restoreBackup(owner,{backup,previewHash:preview.previewHash});assert.equal(restored.created,0);assert.equal((await getRecord('projects','backup-project',owner)).data.body,'Newer owner edit');assert.equal((await getRecord('projects','backup-project',owner)).revision,8);
    assert.equal((await query('SELECT id FROM wb_records')).rows.length,13);
  });
  await t.test('invalid links, duplicate IDs and missing provenance are reported without partial writes',async()=>{
    const invalid={version:1,records:{articles:[record('articles','unlinked-article',{title:'No source'})],topics:[record('topics','invalid-topic',{title:'Broken link',articleIds:['absent-article']})]}};
    const preview=await previewBackup(owner,invalid);assert.equal(preview.canRestore,false);assert.equal(preview.summary.missingReferences,1);assert.equal(preview.summary.missingSources,1);assert.ok(preview.issues.some(issue=>issue.code==='missing_source_metadata'));
    await assert.rejects(restoreBackup(owner,{backup:invalid,previewHash:preview.previewHash}),expectCode('backup_invalid'));assert.equal((await query('SELECT id FROM wb_records WHERE id=$1',['unlinked-article'])).rows.length,0);
    const duplicate={version:1,records:{articles:[record('articles','duplicate-id',{title:'First'}),record('articles','duplicate-id',{title:'Second'})]}};assert.equal((await previewBackup(owner,duplicate)).canRestore,false);
  });
  await t.test('a database change after preview invalidates confirmation and never overwrites current state',async()=>{
    const add={version:1,records:{projects:[record('projects','backup-project',{title:'Old project',body:'Older'},7)],topics:[record('topics','after-preview-topic',{title:'New linked topic',articleIds:['backup-article']})]}};
    const preview=await previewBackup(owner,add);const project=await getRecord('projects','backup-project',owner);await updateRecord('projects',project.id,{body:'Changed during confirmation'},project.revision,owner);
    await assert.rejects(restoreBackup(owner,{backup:add,previewHash:preview.previewHash}),expectCode('backup_preview_changed'));
    assert.equal((await query('SELECT id FROM wb_records WHERE id=$1',['after-preview-topic'])).rows.length,0);
  });
  await t.test('an insertion failure rolls the entire restoration and its audit/version rows back',async()=>{
    await query(`CREATE FUNCTION wb_test_restore_abort() RETURNS TRIGGER AS $$ BEGIN IF NEW.id='rollback-project' THEN RAISE EXCEPTION 'test restore transaction abort'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await query('CREATE TRIGGER wb_test_restore_abort BEFORE INSERT ON wb_records FOR EACH ROW EXECUTE FUNCTION wb_test_restore_abort()');
    const input={version:1,records:{articles:[record('articles','rollback-article',{title:'Rollback article',source:'Fixture',url:'https://example.test/rollback'})],topics:[record('topics','rollback-topic',{title:'Rollback topic',articleIds:['rollback-article']})],projects:[record('projects','rollback-project',{title:'Rollback project',topicId:'rollback-topic'})]}};
    const preview=await previewBackup(owner,input);assert.equal(preview.canRestore,true);
    await assert.rejects(restoreBackup(owner,{backup:input,previewHash:preview.previewHash}));
    assert.equal((await query("SELECT id FROM wb_records WHERE id LIKE 'rollback-%'")).rows.length,0);assert.equal((await query("SELECT record_id FROM wb_record_versions WHERE record_id LIKE 'rollback-%'")).rows.length,0);assert.equal((await query('SELECT id FROM wb_audit WHERE resource_id=$1',[preview.previewHash])).rows.length,0);
    await query('DROP TRIGGER wb_test_restore_abort ON wb_records');await query('DROP FUNCTION wb_test_restore_abort()');
  });
  await t.test('independent WeChat presets are validated and restored as ordinary business records',async()=>{
    const data={name:'Fixture layout',platform:'wechat',theme:'klein',typography:{size:18,lineHeight:2}};
    const input={version:1,records:{formatPresets:[record('formatPresets','backup-preset',data,3)]}};
    const preview=await previewBackup(owner,input);assert.equal(preview.canRestore,true);assert.equal(preview.summary.total,1);
    const restored=await restoreBackup(owner,{backup:input,previewHash:preview.previewHash});assert.equal(restored.created,1);
    const preset=await getRecord('formatPresets','backup-preset',owner);assert.deepEqual(preset.data,data);assert.equal(preset.revision,3);
  });
  const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};await (await state.readerEmbedded)?.close();state.readerEmbedded=undefined;
});
