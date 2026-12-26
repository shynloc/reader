import assert from 'node:assert/strict';
import {appendFile,readFile,writeFile} from 'node:fs/promises';
import {createRecord,getRecord} from '../../src/lib/workbench/records.ts';
import {normalizeMetricInputDeclarations,verifyMetricInputProofs} from '../../src/lib/workbench/metric-input-proof.ts';
import {previewBackup,restoreBackup} from '../../src/lib/workbench/backup.ts';
import {correctMetric} from '../../src/lib/workbench/metric-correction.ts';
import {metricReadPrecision} from '../../src/lib/workbench/metric-comparison.ts';
import {query} from '../../src/lib/db.ts';

const [phase,output]=process.argv.slice(2),owner={id:'cross-fixture-owner',name:'Synthetic owner',type:'owner',scopes:['*']},date='2025-01-01T00:00:00.000Z';
const progress=async(step)=>appendFile(output+'.progress.log',new Date().toISOString()+' '+step+'\n');
try{
 await progress(phase+'-start');
 if(phase==='source'){
  const account=await createRecord('accounts',{name:'Synthetic cross-instance account',platform:'x'},owner),declaration=normalizeMetricInputDeclarations({accountId:account.id,asOf:'2025-01-01',values:{views:'1.00'}},{views:'1.00'}),metric=await createRecord('metrics',declaration.data,owner,{metricInputValues:declaration.inputs,metricProofAccountRevision:account.revision});assert.equal(metric.metricInputVerification.views.status,'verified');
  await progress('source-created');
  const raw=(await query('SELECT data FROM wb_records WHERE id=$1',[metric.id])).rows[0].data,wrap=(item,data)=>({id:item.id,kind:item.kind,revision:item.revision,createdAt:date,updatedAt:date,data});
  await writeFile(output,JSON.stringify({version:1,records:{accounts:[wrap(account,account.data)],metrics:[wrap(metric,raw)]}}),{flag:'wx'});
 }else if(phase==='destination'){
  const backup=JSON.parse(await readFile(output,'utf8')),source=backup.records.metrics[0],account=backup.records.accounts[0],sourceInstall=source.data._metricInputProof.entries.views.installationId,preview=await previewBackup(owner,backup);assert.equal(preview.canRestore,true);await progress('destination-previewed');await restoreBackup(owner,{backup,previewHash:preview.previewHash});await progress('destination-restored');
  const restored=await getRecord('metrics',source.id,owner);assert.equal(restored.data._metricInputProof,undefined);assert.equal(metricReadPrecision(restored,'views'),'unverified');
  const result=await correctMetric(owner,{id:restored.id,revision:restored.revision,expectedAccountRevision:account.revision,reason:'Synthetic explicit declaration',data:{accountId:account.id,values:{views:'1.00'}},numericInputs:{views:'1.00'}});assert.equal(result.item.metricInputVerification.views.status,'verified');await progress('destination-declared');
  const state=(await query('SELECT data FROM wb_records WHERE id=$1',[restored.id])).rows[0].data,newInstall=state._metricInputProof.entries.views.installationId;assert.notEqual(newInstall,sourceInstall);assert.deepEqual(verifyMetricInputProofs({id:source.id,revision:source.revision,data:source.data},newInstall,account.revision),{});assert.equal(verifyMetricInputProofs({id:source.id,revision:source.revision,data:source.data},sourceInstall,account.revision).views.status,'verified');
 }else throw Error('unknown synthetic fixture phase');
 await progress(phase+'-done');
}finally{if(globalThis.readerEmbedded)await(await globalThis.readerEmbedded).close();}
