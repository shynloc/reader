import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import {offlineCreatedAtResolutions,type PrivateMigrationRestorePlan} from '../src/lib/workbench/private-migration-restore';

function plan(otherAgrees=true):PrivateMigrationRestorePlan{
 const known=(value:string)=>({known:true as const,value});
 return {reader:{issues:[{id:'creation-conflict',code:'topic_base_field_unknown',subject:{type:'topic',slug:'ai',field:'created_at'},evidenceSha256:'a'.repeat(64),allowedResolutions:['keep-target'],status:'blocked'}],topics:[{slug:'ai',sourceId:'1',targetId:'1',needsAllocation:false,action:'blocked',fields:[{field:'created_at',source:known('2025-01-01'),target:known('2024-01-01')},{field:'name',source:known('AI'),target:known(otherAgrees?'AI':'Changed')}]}]}} as unknown as PrivateMigrationRestorePlan;
}
test('only retain target creation time when all remaining topic fields agree',()=>{
 const result=offlineCreatedAtResolutions(plan());
 assert.equal(result['creation-conflict']?.kind,'keep-target');
 assert.deepEqual(offlineCreatedAtResolutions(plan(false)),{});
 const unsafe=plan();unsafe.reader.issues[0].code='canonical_unknown_baseline_unmatched';
 assert.deepEqual(offlineCreatedAtResolutions(unsafe),{});
});
