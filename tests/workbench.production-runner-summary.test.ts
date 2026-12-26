import {test} from 'node:test';
import assert from 'node:assert/strict';
import {summarizeProductionRunnerResult} from '../scripts/private-production-runner';
import {createPrepareOnlySourceFromMedia,PrivateReleaseAuthorityError} from '../src/lib/workbench/private-release-authority';

const digest=(value:string)=>value.repeat(64);
test('prepare planning exposes the plan and terminal hashes needed for the next signed operation',()=>{
 const summary=summarizeProductionRunnerResult({ok:true,scope:'read-only-plan',receiptSha256:digest('a'),result:{planSha256:digest('b'),inventory:{secret:'not-an-output'}}});
 assert.deepEqual(summary,{ok:true,scope:'read-only-plan',receiptSha256:digest('a'),planSha256:digest('b')});
});
test('rolled-back schema probe reports the measured schema digest',()=>{
 const summary=summarizeProductionRunnerResult({ok:true,scope:'read-only-plan',receiptSha256:digest('a'),result:{planSha256:digest('b'),expectedPreparedSchemaSha256:digest('c'),transaction:'rolled-back',persistentSchemaChanges:false}});
 assert.deepEqual(summary,{ok:true,scope:'read-only-plan',receiptSha256:digest('a'),planSha256:digest('b'),expectedPreparedSchemaSha256:digest('c'),transaction:'rolled-back'});
});
test('media plan and apply expose bounded receipts and cleanup outcome',()=>{
 const summary=summarizeProductionRunnerResult({ok:true,scope:'plan',planReceiptSha256:digest('c'),restorePlanSha256:digest('d'),predictedDatabaseSha256:digest('e'),stageCleanup:'review-required',secret:'not-an-output'});
 assert.deepEqual(summary,{ok:true,scope:'plan',planReceiptSha256:digest('c'),restorePlanSha256:digest('d'),predictedDatabaseSha256:digest('e'),stageCleanup:'review-required'});
});
test('unbranded media object cannot manufacture a prepare-only source',async()=>{
 await assert.rejects(createPrepareOnlySourceFromMedia({format:'reader-production-media-source/3',fingerprint:digest('a')} as never),error=>error instanceof PrivateReleaseAuthorityError&&error.code==='final_source_invalid');
});
