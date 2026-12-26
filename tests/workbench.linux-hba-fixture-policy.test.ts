import test from 'node:test';
import assert from 'node:assert/strict';
import { assertLinuxFixtureNetworkSnapshot, assertLinuxFixtureNetworkUnchanged, canonicalFixtureIPv4, linuxFixtureMaintenanceHba } from '../scripts/linux-hba-fixture-policy.mjs';

const id = (c: string) => c.repeat(64);
const snapshot = () => ({ networkId: id('a'), driver: 'bridge', internal: true, enableIPv6: false, endpoints: [
  { role: 'pg', containerId: id('1'), endpointId: id('4'), ipv4: '172.30.0.2' },
  { role: 'old', containerId: id('2'), endpointId: id('5'), ipv4: '172.30.0.3' },
  { role: 'runner', containerId: id('3'), endpointId: id('6'), ipv4: '172.30.0.4' },
] });

test('maintenance rules fix same synthetic role and deny all non-runner TCP and non-admin Unix', () => {
  assert.equal(linuxFixtureMaintenanceHba('172.30.0.4'), '# synthetic fixture only; not a production write fence\nlocal all fixture_admin scram-sha-256\nlocal all all reject\nhost reader reader 172.30.0.4/32 scram-sha-256\nhost all all 0.0.0.0/0 reject\nhost all all ::0/0 reject\n');
  for (const value of ['172.30.0.4/0', '172.30.0.04', '172.30.0.4\nhost all all trust', '127.0.0.1', '224.1.1.1', '172.30.0.256']) assert.throws(() => canonicalFixtureIPv4(value));
});

test('snapshot demands exactly three uniquely identified endpoints and addresses', () => {
  assert.equal(assertLinuxFixtureNetworkSnapshot(snapshot()).runner.ipv4, '172.30.0.4');
  const extra = snapshot(); extra.endpoints.push({ role: 'old', containerId: id('7'), endpointId: id('8'), ipv4: '172.30.0.5' });
  assert.throws(() => assertLinuxFixtureNetworkSnapshot(extra));
  const duplicate = snapshot(); duplicate.endpoints[1].ipv4 = duplicate.endpoints[2].ipv4;
  assert.throws(() => assertLinuxFixtureNetworkSnapshot(duplicate));
  const duplicateId = snapshot(); duplicateId.endpoints[0].endpointId = duplicateId.endpoints[2].endpointId;
  assert.throws(() => assertLinuxFixtureNetworkSnapshot(duplicateId));
  const external = snapshot(); external.internal = false;
  assert.throws(() => assertLinuxFixtureNetworkSnapshot(external));
  const truncated = snapshot(); truncated.endpoints[0].containerId = 'abc123';
  assert.throws(() => assertLinuxFixtureNetworkSnapshot(truncated));
});

test('between snapshots container IDs, endpoint IDs, address and network must stay identical', () => {
  assert.doesNotThrow(() => assertLinuxFixtureNetworkUnchanged(snapshot(), snapshot()));
  const moved = snapshot(); moved.endpoints[2].ipv4 = '172.30.0.8';
  assert.throws(() => assertLinuxFixtureNetworkUnchanged(snapshot(), moved));
  const replaced = snapshot(); replaced.endpoints[1].endpointId = id('9');
  assert.throws(() => assertLinuxFixtureNetworkUnchanged(snapshot(), replaced));
  const anotherNetwork = snapshot(); anotherNetwork.networkId = id('b');
  assert.throws(() => assertLinuxFixtureNetworkUnchanged(snapshot(), anotherNetwork));
});
