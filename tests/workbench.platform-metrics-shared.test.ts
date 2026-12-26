import {test} from 'node:test';
import assert from 'node:assert/strict';
import {normalizeXProfileMetrics,parseDeployedXProfileText} from '../src/lib/workbench/platform-metrics-shared';
const account={id:'account-x',data:{platform:'x',handle:'@fixture',externalId:'12345',timezone:'America/Los_Angeles'}};
const profile={data:{id:'12345',username:'fixture',name:'Private unneeded name',location:'Private location',public_metrics:{followers_count:120,following_count:0,tweet_count:900},private_metrics:{revenue:999},apiKey:'must-not-escape'},includes:{unrelatedAccounts:[{username:'other'}]}};
test('X profile projection keeps only verified identity and actual counters, with an honest account-zone observation date',()=>{
  const result=normalizeXProfileMetrics(profile,account,'2026-10-28T01:00:00.000Z');assert.deepEqual(result.values,{followers:120,following:0,posts:900});assert.equal(result.asOf,'2026-10-27');assert.equal(result.observedAt,'2026-10-28T01:00:00.000Z');assert.equal(result.scope,'account-profile');assert.deepEqual(result.metricPrecision,{followers:'exact',following:'exact',posts:'exact'});assert.deepEqual(result.metricLevels,{followers:'account',following:'account',posts:'account'});assert.equal(JSON.stringify(result).includes('must-not-escape'),false);assert.equal(JSON.stringify(result).includes('Private location'),false);assert.equal(JSON.stringify(result).includes('unrelatedAccounts'),false);assert.match(result.warnings.join(' '),/不包含曝光/);
});
test('missing counters remain absent, while malformed or approximate counters never become exact values',()=>{
  const partial=normalizeXProfileMetrics({data:{id:'12345',username:'fixture',public_metrics:{followers_count:0}}},account,'2026-10-28T01:00:00Z');assert.deepEqual(partial.values,{followers:0});assert.match(partial.warnings.join(' '),/正在关注未由接口提供/);
  for(const value of ['24.6K','120',-1,1.2,Number.MAX_SAFE_INTEGER+1])assert.throws(()=>normalizeXProfileMetrics({data:{id:'12345',username:'fixture',public_metrics:{followers_count:value}}},account,'2026-10-28T01:00:00Z'),/非负整数/);
  assert.throws(()=>normalizeXProfileMetrics({data:{id:'12345',username:'fixture',public_metrics:{}}},account,'2026-10-28T01:00:00Z'),/未提供可用/);
});
test('account handle and external ID must both match; missing identity, timezone or counter capability fails visibly',()=>{
  assert.throws(()=>normalizeXProfileMetrics(profile,{...account,data:{...account.data,handle:'other'}},'2026-10-28T01:00:00Z'),/不一致/);
  assert.throws(()=>normalizeXProfileMetrics(profile,{...account,data:{...account.data,externalId:'987'}},'2026-10-28T01:00:00Z'),/不一致/);
  assert.throws(()=>normalizeXProfileMetrics(profile,{id:'x',data:{timezone:'UTC'}},'2026-10-28T01:00:00Z'),/填写真实/);
  assert.throws(()=>normalizeXProfileMetrics(profile,{...account,data:{...account.data,timezone:'Unknown/Timezone'}},'2026-10-28T01:00:00Z'),/时区/);
  assert.throws(()=>normalizeXProfileMetrics({data:{id:'12345',username:'fixture'}},account,'2026-10-28T01:00:00Z'),/public_metrics/);
});
test('deployed X get_me fixed text projects only its anchored identity and final counters, ignoring Bio and limits',()=>{
  const text='ID: @fixture (12345)\nName: Private fixture name\nBio: private@example.test\nFollowers: 999  Following: 888  Posts: 777\nmore private biography\nFollowers: 120  Following: 0  Posts: 900\nlimits: day=10/100';
  const result=normalizeXProfileMetrics(text,account,'2026-10-28T01:00:00Z');assert.deepEqual(result.values,{followers:120,following:0,posts:900});assert.equal(JSON.stringify(result).includes('private@example.test'),false);assert.equal(JSON.stringify(result).includes('999'),false);assert.equal(JSON.stringify(result).includes('limits:'),false);
  assert.deepEqual(parseDeployedXProfileText('ID: @fixture (12345)\r\nName: Fixture\r\nBio: \r\nFollowers: 0  Following: ?  Posts: None'),{data:{id:'12345',username:'fixture',public_metrics:{followers_count:0}}});
});
test('deployed text does not guess unsupported layouts, rounded counters or untrusted suffixes',()=>{
  const baseline='ID: @fixture (12345)\nName: Fixture\nBio: \nFollowers: 120  Following: 0  Posts: 900';
  for(const candidate of [baseline.replace('Followers: 120','Followers: 24.6K'),baseline.replace('ID: @fixture','Account: @fixture'),baseline+'\nunrecognized result details',baseline.replace('Posts: 900','Posts: -1'),baseline.replace('Followers: 120','Followers: 9007199254740992')])assert.throws(()=>parseDeployedXProfileText(candidate));
});
