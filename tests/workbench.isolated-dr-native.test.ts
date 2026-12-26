import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {seedNativeDraftRecoveryFixture,verifyNativeDraftRecoveryFixture} from '../scripts/dr-native-fixture';
import {query} from '../src/lib/db';
import type {Actor} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-dr-native-test-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');process.env.DR_FIXTURE_SECRET=randomBytes(32).toString('hex');
const owner:Actor={id:'dr-native-unit-owner',name:'Isolated native recovery regression',type:'owner',scopes:['*']};
after(async()=>{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;});
test('real publication APIs create completed and unknown native fences; occupied slots prevent every duplicate before quarantine',async()=>{
  const seeded=await seedNativeDraftRecoveryFixture(owner);assert.equal(seeded.rows,2);assert.equal(seeded.localDraftCreates,2);assert.equal(seeded.localPublicWrites,2);assert.equal(seeded.acceptedWriteWithDroppedResponse,1);
  const before=(await query('SELECT * FROM wb_publication_draft_state ORDER BY native_key')).rows;
  const verified=await verifyNativeDraftRecoveryFixture(owner);assert.equal(verified.rows,2);assert.equal(verified.endpointRequests,0);assert.equal(verified.ranBeforeQuarantine,true);assert.equal(verified.tablePresentBeforeLazyAPI,true);
  assert.deepEqual((await query('SELECT * FROM wb_publication_draft_state ORDER BY native_key')).rows,before);
  const uncertain=(await query("SELECT data FROM wb_records WHERE kind='tasks' AND data->>'status'='uncertain'")).rows;assert.equal(uncertain.length,1);assert.equal(uncertain[0].data.executionDisabled,undefined);assert.equal(uncertain[0].data.remoteWriteOutcome,'unknown');
  // A missing restored lazy table must fail verification, never silently recreate an empty replacement.
  await query('DROP TABLE wb_publication_draft_state');
  await assert.rejects(()=>verifyNativeDraftRecoveryFixture(owner),(error:any)=>error.code==='42P01');
  assert.equal((await query("SELECT to_regclass('wb_publication_draft_state')::text AS name")).rows[0].name,null);
});
