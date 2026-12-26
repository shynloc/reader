import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { linuxHbaFixturePlan, parseLinuxHbaFixtureOptions, isExplicitHbaRejection } from '../scripts/verify-linux-hba-fixture.mjs';

test('Linux fixture defaults to an offline plan and accepts no caller-selected target', () => {
  assert.deepEqual(parseLinuxHbaFixtureOptions([]), { mode: 'plan' });
  assert.deepEqual(parseLinuxHbaFixtureOptions(['--plan']), { mode: 'plan' });
  assert.deepEqual(parseLinuxHbaFixtureOptions(['--execute']), { mode: 'execute' });
  for (const args of [['--host=example'], ['--password=secret'], ['--path=foo'], ['--execute', '--plan'], ['--help']]) {
    assert.throws(() => parseLinuxHbaFixtureOptions(args));
  }
  for (const flag of ['resourcesStarted', 'environmentRead', 'filesRead', 'networkUsed', 'productionContacted', 'productionFenceVerified', 'productionReleaseReady', 'unixSocketVerified', 'linuxReloadVerified']) {
    assert.equal((linuxHbaFixturePlan as Record<string, unknown>)[flag], false, flag);
  }
  assert.equal(linuxHbaFixturePlan.executorImplemented, true);
});

test('only explicit HBA rejection is accepted, whether or not psql shows SQLSTATE', () => {
  assert.equal(isExplicitHbaRejection({ code: 'command_failed', stderr: 'psql: error: FATAL:  pg_hba.conf rejects connection for host "172.30.0.3"' }), true);
  assert.equal(isExplicitHbaRejection({ code: 'command_failed', stderr: 'FATAL:  28000: pg_hba.conf rejects connection' }), true);
  for (const stderr of ['FATAL: password authentication failed', 'connection refused', 'FATAL: no pg_hba.conf entry', '']) {
    assert.equal(isExplicitHbaRejection({ code: 'command_failed', stderr }), false);
  }
  assert.equal(isExplicitHbaRejection({ code: 'command_timeout', stderr: 'FATAL: pg_hba.conf rejects connection' }), false);
});

test('default plan does not expose inherited database settings', () => {
  const child = spawnSync(process.execPath, ['scripts/verify-linux-hba-fixture.mjs'], { encoding: 'utf8', env: { ...process.env, PGHOST: 'must-not-be-read', PGPASSWORD: 'must-not-be-printed' } });
  assert.equal(child.status, 0);
  assert.equal(JSON.parse(child.stdout).mode, 'plan');
  assert.doesNotMatch(child.stdout + child.stderr, /must-not-be-/);
});
