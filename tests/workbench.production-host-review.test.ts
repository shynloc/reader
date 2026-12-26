import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {compareProductionHostReview,parseProductionHostReviewOptions,productionHostReviewFields,productionHostReviewPlan} from '../scripts/production-host-review.mjs';

function fixture():Record<string,string|number|boolean|null>{
  const value:Record<string,string|number|boolean|null>=Object.fromEntries(productionHostReviewFields.map((key:string)=>[key,'a'.repeat(64)]));
  for(const key of ['bootId','instanceId','jobId','artifactId','stateStoreId','windowGeneration'])value[key]='12345678-1234-1234-1234-123456789abc';
  for(const key of ['imageId','pgImageId','webImageId','rollbackImageId'])value[key]='sha256:'+'b'.repeat(64);
  for(const key of ['daemonId','composeProject','pgDatabase','pgRole','pgVolumeName','mediaVolumeName','stateVolumeName'])value[key]='fixture';
  value.pgDatabaseOid='16384';value.pgSystemIdentifier='123456789';value.pgServerVersion='160014';value.pgPostmasterStartEpochMicros='123456789';value.webPort=5588;
  for(const key of ['mediaDevice','mediaInode','stateDevice','stateInode'])value[key]='12345';
  for(const key of ['webRunning','webDrained','analyticsDrained','readerDrained','cronPaused','pgRunning','runnerRootReadOnly','runnerDockerSocketMounted'])value[key]=false;
  for(const key of ['activeWebRequests','activeAnalyticsRequests','activeReaderTasks','mediaUid','mediaGid','mediaMode','mediaFiles','mediaBytes','mediaReferences','mediaAssetRows','runnerUid','runnerGid'])value[key]=0;
  return value;
}

test('offline plan and options never offer host collection, signing or production execution',()=>{
  assert.equal(parseProductionHostReviewOptions([]),'plan');assert.equal(parseProductionHostReviewOptions(['--plan']),'plan');assert.equal(parseProductionHostReviewOptions(['--compare-stdin']),'compare');
  for(const args of [['--execute'],['--collect'],['--sign'],['--host=production'],['--compare-stdin','--plan'],['--master-key=x']])assert.throws(()=>parseProductionHostReviewOptions(args));
  for(const key of ['hostContacted','environmentRead','filesRead','signingKeyRead','signatureCreated','databaseContacted','resourcesStarted','productionCapabilityGranted','productionReleaseReady'])assert.equal((productionHostReviewPlan as any)[key],false,key);
  const child=spawnSync(process.execPath,['scripts/production-host-review.mjs'],{cwd:process.cwd(),encoding:'utf8',timeout:15000});assert.equal(child.status,0);assert.equal(child.stderr,'');assert.equal(JSON.parse(child.stdout).productionReleaseReady,false);
});

test('exact comparisons and unknowns are reported without echoing either input',()=>{
  const reviewed=fixture(),observed=fixture();observed.pgSystemIdentifier='999999';observed.stateVolumeName=null;
  const result=compareProductionHostReview({reviewed,observed});
  assert.deepEqual(result.different,['pgSystemIdentifier']);assert.deepEqual(result.missing,['stateVolumeName']);
  assert.equal(result.matching.length,productionHostReviewFields.length-2);
  assert.equal(JSON.stringify(result).includes('999999'),false);assert.equal(result.productionCapabilityGranted,false);assert.equal(result.productionReleaseReady,false);
  for(const key of ['provenanceVerified','freshnessVerified','sourceSealed','writerQuiescenceVerified','hostSignatureVerified'])assert.equal((result as any)[key],false,key);
  const matching=compareProductionHostReview({reviewed,observed:reviewed});assert.equal(matching.different.length,0);assert.equal(matching.missing.length,0);assert.equal(matching.productionReleaseReady,false);
});

test('malformed, secret-bearing, accessor and proxy inputs fail without inspecting getters',()=>{
  const reviewed=fixture(),observed=fixture(),bad=[{reviewed,observed,token:'private'}, {reviewed:{...reviewed,extra:'secret'},observed}, {reviewed:{...reviewed,pgDatabaseOid:123},observed}, {reviewed:{...reviewed,sourceId:'secret'},observed}, {reviewed:{...reviewed,webPort:-1},observed}];
  for(const value of bad)assert.throws(()=>compareProductionHostReview(value));
  let getterCalls=0;const getter={...reviewed};Object.defineProperty(getter,'sourceId',{enumerable:true,get(){getterCalls++;throw Error('private');}});assert.throws(()=>compareProductionHostReview({reviewed:getter,observed}));assert.equal(getterCalls,0);
  assert.throws(()=>compareProductionHostReview({reviewed:new Proxy(reviewed,{}),observed}));
});

test('stdin command is bounded and only emits field names, never raw values or errors',()=>{
  const reviewed=fixture(),observed=fixture();observed.pgDatabaseOid='999999';
  const run=(input:string)=>spawnSync(process.execPath,['scripts/production-host-review.mjs','--compare-stdin'],{cwd:process.cwd(),encoding:'utf8',input,timeout:15000});
  const ok=run(JSON.stringify({reviewed,observed}));assert.equal(ok.status,0);assert.deepEqual(JSON.parse(ok.stdout).different,['pgDatabaseOid']);assert.equal(ok.stdout.includes('999999'),false);
  const duplicateTop=JSON.stringify({reviewed,observed}).replace('{"reviewed":','{"reviewed":null,"reviewed":');
  const duplicateEscaped=JSON.stringify({reviewed,observed}).replace('"sourceId":','"sourceId":null,"\\u0073ourceId":');
  for(const input of ['private-not-json',JSON.stringify({reviewed,observed,secret:'private'}),' '.repeat(65537),duplicateTop,duplicateEscaped]){const bad=run(input);assert.equal(bad.status,1);assert.equal(bad.stdout,'');assert.deepEqual(JSON.parse(bad.stderr),{ok:false,code:'review_input_invalid'});assert.equal(bad.stderr.includes('private'),false);}
});
