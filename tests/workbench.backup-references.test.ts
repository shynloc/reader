import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {query} from '../src/lib/db';
import {previewBackup,restoreBackup} from '../src/lib/workbench/backup';
import {createRecord,updateRecord} from '../src/lib/workbench/records';
import type {Actor,RecordKind,RecordData} from '../src/lib/workbench/types';
mkdirSync('var',{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-backup-links-'));
const owner:Actor={id:'backup-link-owner',name:'Backup relationship fixture',type:'owner',scopes:['*']};
const row=(kind:RecordKind,id:string,data:RecordData)=>({id,kind,data,revision:1,createdAt:'2026-10-09T04:00:00Z',updatedAt:'2026-10-09T04:00:00Z'});
function fixture(){return {version:1,records:{
 accounts:[row('accounts','link-account-a',{name:'Fixture A'}),row('accounts','link-account-b',{name:'Fixture B'})],
 projects:[row('projects','link-project',{title:'Fixture project',accountIds:['link-account-a']}),row('projects','link-other-project',{title:'Other fixture project',accountIds:['link-account-a']})],
 variants:[row('variants','link-variant',{projectId:'link-project',accountId:'link-account-a',platform:'wechat',body:'Fixture body'})],
 tasks:[row('tasks','link-publication',{title:'Fixture publication',type:'publish',status:'published',variantId:'link-variant',accountId:'link-account-a'})],
 assets:[row('assets','link-asset',{name:'Fixture asset'})],
 metrics:[row('metrics','link-metric',{accountId:'link-account-a',taskId:'link-publication',variantId:'link-variant',projectId:'link-project',sourceAssetId:'link-asset',asOf:'2026-10-09',values:{views:10}})],
 analyses:[row('analyses','link-analysis',{accountId:'link-account-a',metricIds:['link-metric'],body:'Fixture analysis'})],
 topics:[row('topics','link-topic',{title:'Fixture derived topic',analysisId:'link-analysis',articleIds:[]})],
 }};}
test('backup restoration applies the same full relationship rules as ordinary record writes',async(t)=>{
 try{
  await t.test('dangling and contradictory new metric, analysis and topic references fail preview and roll back',async()=>{
   const changes:Array<[string,(value:ReturnType<typeof fixture>)=>void]>=[
    ['missing_reference',value=>{value.records.metrics[0].data.sourceAssetId='missing-asset';}],
    ['reference_account_mismatch',value=>{value.records.metrics[0].data.accountId='link-account-b';}],
    ['reference_mismatch',value=>{value.records.metrics[0].data.projectId='link-other-project';}],
    ['invalid_metric_task',value=>{value.records.tasks[0].data.type='operation';}],
    ['missing_reference',value=>{value.records.analyses[0].data.metricIds=['missing-metric'];}],
    ['missing_reference',value=>{value.records.topics[0].data.analysisId='missing-analysis';}],
   ];
   for(const [code,change]of changes){const backup=fixture();change(backup);const preview=await previewBackup(owner,backup);assert.equal(preview.canRestore,false,code);assert.ok(preview.issues.some(issue=>issue.code===code),JSON.stringify(preview.issues));await assert.rejects(restoreBackup(owner,{backup,previewHash:preview.previewHash}),error=>(error as any).code==='backup_invalid');assert.equal((await query('SELECT id FROM wb_records')).rows.length,0);}
  });
  await t.test('a complete linked backup preserves the new graph without restoring publication execution',async()=>{
   const backup=fixture(),preview=await previewBackup(owner,backup);assert.equal(preview.canRestore,true);const result=await restoreBackup(owner,{backup,previewHash:preview.previewHash});assert.equal(result.created,10);
   const restored=(await query<{data:RecordData}>('SELECT data FROM wb_records WHERE id=$1',['link-metric'])).rows[0].data;assert.equal(restored.taskId,'link-publication');assert.equal(restored.sourceAssetId,'link-asset');
   const publication=(await query<{data:RecordData}>('SELECT data FROM wb_records WHERE id=$1',['link-publication'])).rows[0].data;assert.equal(publication.executionDisabled,true);assert.equal(publication.status,'manual');
  });
  await t.test('nested current task-to-variant dependencies participate in confirmation fingerprint',async()=>{
   const variant=await createRecord('variants',{projectId:'link-project',accountId:'link-account-a',platform:'wechat'},owner,{id:'nested-current-variant'});
   const task=await createRecord('tasks',{title:'Current fixture draft',type:'publish',accountId:'link-account-a',variantId:variant.id,status:'draft'},owner,{id:'nested-current-task',allowPublicationMutation:true});
   const backup={version:1,records:{metrics:[row('metrics','new-nested-metric',{accountId:'link-account-a',taskId:task.id,projectId:'link-project',values:{views:2}})]}};
   const preview=await previewBackup(owner,backup);assert.equal(preview.canRestore,true);await updateRecord('variants',variant.id,{projectId:'link-other-project'},variant.revision,owner);
   await assert.rejects(restoreBackup(owner,{backup,previewHash:preview.previewHash}),error=>(error as any).code==='backup_preview_changed');assert.equal((await query('SELECT id FROM wb_records WHERE id=$1',['new-nested-metric'])).rows.length,0);
  });
 }finally{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();}
});
