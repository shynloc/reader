import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {compareSyntheticQuiescenceSamples,fixedQuiescenceDiagnosticQueries as queries,quiescenceDiagnosticPlan,sampleSyntheticQuiescenceDatabase,verifyProductionQuiescence} from '../scripts/production-quiescence-diagnostics.mjs';

const baseIdentity={database_name:'reader',database_oid:'16384',system_identifier:'7667543954042888225',server_version:'160014',role:'reader',observer_pid:'1234',observer_backend_start:'1760000000000001',postmaster_start:'1760000000000000',observer_superuser:true,observer_read_all_stats:false};
const noSessions={reader_other_sessions:'0',reader_nonidle_sessions:'0',unknown_database_clients:'0'};
function adapter(options:{identity?:Record<string,unknown>;sessions?:Record<string,unknown>;sequence?:Record<string,{last_value:string;is_called:boolean}>;calls?:string[]}={}){
  return async(sql:string)=>{options.calls?.push(sql);if(sql===queries.identity)return {rows:[{...baseIdentity,...options.identity}]};if(sql===queries.sessions)return {rows:[{...noSessions,...options.sessions}]};const found=queries.sequences.find((row:{name:string;sql:string})=>row.sql===sql);assert.ok(found,'only the fixed allowlisted queries may run');return {rows:[options.sequence?.[found.name]||{last_value:'1',is_called:true}]};};
}
const gates={webStopped:true,cronPaused:true,writerProcessesStopped:true,gateEnforced:true};

test('default plan and execution refusal do not read input, network, environment or files',async()=>{
  const poison=new Proxy({},{get(){throw new Error('must not inspect');},ownKeys(){throw new Error('must not inspect');}});await assert.rejects(verifyProductionQuiescence(poison),{code:'unconfigured'});assert.equal(quiescenceDiagnosticPlan.productionReleaseReady,false);
  const result=await promisify(execFile)(process.execPath,['scripts/production-quiescence-diagnostics.mjs'],{cwd:process.cwd(),windowsHide:true,timeout:15000});assert.equal(result.stderr,'');assert.deepEqual(JSON.parse(result.stdout),quiescenceDiagnosticPlan);
  await assert.rejects(promisify(execFile)(process.execPath,['scripts/production-quiescence-diagnostics.mjs','--execute'],{cwd:process.cwd(),windowsHide:true,timeout:15000}));
});

test('fixed read-only diagnostic reports counts and six sequence digest without collecting query text or secrets',async()=>{
  const calls:string[]=[];const sample=await sampleSyntheticQuiescenceDatabase(adapter({calls}));assert.equal(sample.visibility,'full-statistics-role');assert.equal(calls.length,8);assert.deepEqual(calls,[queries.identity,queries.sessions,...queries.sequences.map((v:{sql:string})=>v.sql)]);for(const sql of calls)assert.match(sql,/^SELECT /);assert.match(queries.identity,/'pg_read_all_stats','USAGE'/);assert.doesNotMatch(queries.identity,/'MEMBER'/);assert.equal(queries.sequences.length,6);assert.ok(typeof sample.sequenceFingerprint==='string');assert.match(sample.sequenceFingerprint,/^[a-f0-9]{64}$/);assert.equal(JSON.stringify(sample).includes('last_value'),false);
});

test('visible idle sessions, unknown database clients, changing sequence and missing gate reject consistent observations',async()=>{
  const base=await sampleSyntheticQuiescenceDatabase(adapter()),active=await sampleSyntheticQuiescenceDatabase(adapter({sessions:{reader_other_sessions:'1',reader_nonidle_sessions:'0'}})),unknown=await sampleSyntheticQuiescenceDatabase(adapter({sessions:{unknown_database_clients:'1'}})),changed=await sampleSyntheticQuiescenceDatabase(adapter({sequence:{topics_id_seq:{last_value:'2',is_called:true}}}));
  for(const other of [active,unknown])assert.ok(compareSyntheticQuiescenceSamples({before:base,after:other,...gates}).reasons.includes('other_or_unknown_client_sessions'));
  assert.ok(compareSyntheticQuiescenceSamples({before:base,after:changed,...gates}).reasons.includes('sequences_changed_or_unavailable'));
  for(const [key,reason] of [['webStopped','web_not_observed_stopped'],['cronPaused','cron_not_observed_paused'],['writerProcessesStopped','writer_processes_not_observed_stopped'],['gateEnforced','continuous_writer_gate_unavailable']] as const)assert.ok(compareSyntheticQuiescenceSamples({before:base,after:base,...gates,[key]:false}).reasons.includes(reason));
});

test('no visibility does not mistake pg_stat_activity filtered results for zero writers',async()=>{
  const calls:string[]=[],sample=await sampleSyntheticQuiescenceDatabase(adapter({identity:{observer_superuser:false,observer_read_all_stats:false},calls}));assert.equal(calls.length,1);assert.equal(sample.sessions,null);assert.equal(sample.sequenceFingerprint,null);assert.ok(compareSyntheticQuiescenceSamples({before:sample,after:sample,...gates}).reasons.includes('session_visibility_insufficient'));assert.throws(()=>compareSyntheticQuiescenceSamples({before:{...sample,visibility:'full-statistics-role'},after:sample,...gates}));
});

test('even a perfect synthetic result never authorizes a host signature or production operation',async()=>{
  const first=await sampleSyntheticQuiescenceDatabase(adapter()),result=compareSyntheticQuiescenceSamples({before:first,after:first,...gates});assert.equal(result.observationsConsistent,true);assert.equal(result.independentHostProvenance,false);assert.equal(result.continuousMaintenanceVerified,false);assert.equal(result.writerQuiescenceVerified,false);assert.equal(result.signatureCreated,false);assert.equal(result.productionCapabilityGranted,false);assert.equal(result.productionReleaseReady,false);
});

test('changed database identity, malformed query results, accessors and arbitrary SQL fail closed',async()=>{
  const a=await sampleSyntheticQuiescenceDatabase(adapter()),b=await sampleSyntheticQuiescenceDatabase(adapter({identity:{system_identifier:'12345678'}}));assert.ok(compareSyntheticQuiescenceSamples({before:a,after:b,...gates}).reasons.includes('database_identity_or_observer_changed'));
  await assert.rejects(sampleSyntheticQuiescenceDatabase(async()=>({rows:[]})),{code:'quiescence_diagnostic_refused'});
  await assert.rejects(sampleSyntheticQuiescenceDatabase(async()=>{throw new Error('private postgres connection string');}),error=>error instanceof Error&&error.message==='Quiescence diagnostic refused.');
  let resultGetterCalled=false;await assert.rejects(sampleSyntheticQuiescenceDatabase(async()=>({get rows(){resultGetterCalled=true;return [];}})),{code:'quiescence_diagnostic_refused'});assert.equal(resultGetterCalled,false);
  await assert.rejects(sampleSyntheticQuiescenceDatabase(adapter({sequence:{topics_id_seq:{last_value:'9223372036854775808',is_called:true}}})),{code:'quiescence_diagnostic_refused'});
  const restarted=await sampleSyntheticQuiescenceDatabase(adapter({identity:{observer_backend_start:'1760000000000002'}}));assert.ok(compareSyntheticQuiescenceSamples({before:a,after:restarted,...gates}).reasons.includes('database_identity_or_observer_changed'));
  let called=false;const poison={...gates,before:a,after:a,get gateEnforced(){called=true;return true;}};assert.throws(()=>compareSyntheticQuiescenceSamples(poison));assert.equal(called,false);
});
