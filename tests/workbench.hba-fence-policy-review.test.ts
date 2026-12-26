import {test} from 'node:test';
import assert from 'node:assert/strict';
import {compileHbaFencePolicyForReview,openNativeHbaFenceController} from '../scripts/hba-fence-policy-review';

test('unconfigured controller fails without observing caller input',async()=>{
  let reads=0;
  const poison=new Proxy({},{get(){reads++;throw new Error('unexpected read');},ownKeys(){reads++;throw new Error('unexpected enumeration');}});
  await assert.rejects(Reflect.apply(openNativeHbaFenceController,undefined,[poison]),{code:'hba_fence_unconfigured'});
  assert.equal(reads,0);
});

test('review candidate orders administrator and precise runner before default rejects',()=>{
  const policy=compileHbaFencePolicyForReview({administratorRole:'fixture_admin',runnerIPv4:'192.0.2.25',runnerIPv6:'2001:db8::1'});
  const rules=policy.split('\n').filter(line=>line&&!line.startsWith('#'));
  assert.deepEqual(rules,[
    'local replication all reject','local all fixture_admin scram-sha-256','local all all reject',
    'host reader reader 192.0.2.25/32 scram-sha-256','host reader reader 2001:db8::1/128 scram-sha-256',
    'host replication all 0.0.0.0/0 reject','host replication all ::/0 reject','host all all 0.0.0.0/0 reject','host all all ::/0 reject'
  ]);
  assert.doesNotMatch(compileHbaFencePolicyForReview({administratorRole:'fixture_admin',runnerIPv4:'192.0.2.25',runnerIPv6:null}),/host reader reader .*\/128/);
});

test('review input cannot inject HBA rules, use role keywords, CIDRs or invoke accessors',()=>{
  const base={administratorRole:'fixture_admin',runnerIPv4:'192.0.2.25',runnerIPv6:null};
  for(const value of [
    {...base,administratorRole:'all'}, {...base,administratorRole:'reader'}, {...base,administratorRole:'fixture_admin\nlocal all all trust'},
    {...base,runnerIPv4:'192.0.2.0/24'}, {...base,runnerIPv4:'127.0.0.1\nlocal all all trust'},
    {...base,runnerIPv6:'fe80::1%eth0'}, {...base,runnerIPv6:'::ffff:192.0.2.1'}, {...base,runnerIPv6:'0:0:0:0:0:ffff:c000:201'}, {...base,runnerIPv6:'::'},
    {...base,extra:true},new Proxy(base,{}),Object.defineProperty({...base},'runnerIPv4',{get(){throw new Error('getter executed');}})
  ])assert.throws(()=>compileHbaFencePolicyForReview(value),TypeError);
});
