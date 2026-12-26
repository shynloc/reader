import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fixtureHbaRules,hbaFixturePlan,parseHbaFixtureOptions,validateHbaFixtureIdentity} from '../scripts/verify-hba-fixture.mjs';

test('the HBA fixture accepts only inert plan and explicit isolated execute modes',async()=>{
  for(const args of [[],['--plan'],['--execute']])assert.doesNotThrow(()=>parseHbaFixtureOptions(args));
  for(const args of [['--plan','--execute'],['--execute','--execute'],['--host=localhost'],['--port=5432'],['--path=/var/lib/postgresql'],['--password=synthetic'],['--config=private'],['--execute','--host=localhost']])assert.throws(()=>parseHbaFixtureOptions(args));
  const result=await promisify(execFile)(process.execPath,['scripts/verify-hba-fixture.mjs'],{cwd:process.cwd(),windowsHide:true,timeout:15000,env:{...process.env,PGHOST:'untrusted.invalid',PGPASSWORD:'never-read-fixture'}});
  const plan=JSON.parse(result.stdout);assert.equal(plan.productionReleaseReady,false);assert.equal(plan.unixSocketVerified,false);assert.equal(plan.linuxReloadVerified,false);assert.equal(plan.productionFenceVerified,false);assert.equal(result.stdout.includes('never-read-fixture'),false);assert.equal(result.stderr,'');
  assert.equal(hbaFixturePlan.productionReleaseReady,false);assert.equal(hbaFixturePlan.unixSocketVerified,false);assert.equal(hbaFixturePlan.linuxReloadVerified,false);assert.equal(hbaFixturePlan.productionFenceVerified,false);
});

test('fixed HBA rules contain separate synthetic runner and old-client entries and reject unmatched traffic',()=>{
  const rules=fixtureHbaRules();assert.equal(typeof rules,'string');assert.ok(rules.includes('reject'));assert.match(rules,/127\.0\.0\.1/);assert.doesNotMatch(rules,/include|@|\/var\/lib|production/i);
  assert.equal(rules,fixtureHbaRules(),'caller cannot select additional roles or rules');
});

test('the observed database identity must exactly match the synthetic fixture identity',()=>{
  const expectedDataDirectory='D:\\synthetic-hba-fixture\\pgdata';
  const good={dataDirectory:expectedDataDirectory,hbaFile:expectedDataDirectory+'\\pg_hba.conf',serverVersion:'160015',systemIdentifier:'7667543954042888123',expectedDataDirectory,expectedSystemIdentifier:'7667543954042888123'};
  assert.doesNotThrow(()=>validateHbaFixtureIdentity(good));
  for(const bad of [{...good,dataDirectory:'D:\\different\\pgdata'},{...good,hbaFile:'D:\\other\\pg_hba.conf'},{...good,serverVersion:'160014'},{...good,systemIdentifier:'123'},{...good,expectedSystemIdentifier:'0'},{...good,systemIdentifier:'18446744073709551616',expectedSystemIdentifier:'18446744073709551616'},{...good,extra:'not allowed'}])assert.throws(()=>validateHbaFixtureIdentity(bad));
  let accessed=0;const malicious={...good,get dataDirectory(){accessed++;return expectedDataDirectory;}};assert.throws(()=>validateHbaFixtureIdentity(malicious));assert.equal(accessed,0);
  const proxy=new Proxy(good,{get(){accessed++;throw new Error('proxy must not run');},ownKeys(){accessed++;throw new Error('proxy must not run');}});assert.throws(()=>validateHbaFixtureIdentity(proxy));assert.equal(accessed,0);
});
