import test from 'node:test';
import assert from 'node:assert/strict';
import { linuxHbaFixturePlan, parseLinuxHbaFixtureOptions } from '../scripts/verify-linux-hba-fixture.mjs';

test('Linux fixture plan is explicitly inert and does not claim verification', () => {
  assert.equal(parseLinuxHbaFixtureOptions([]).mode, 'plan');
  assert.equal(parseLinuxHbaFixtureOptions(['--plan']).mode, 'plan');
  assert.equal(linuxHbaFixturePlan.environmentRead, false);
  assert.equal(linuxHbaFixturePlan.filesRead, false);
  assert.equal(linuxHbaFixturePlan.networkUsed, false);
  assert.equal(linuxHbaFixturePlan.resourcesStarted, false);
  assert.equal(linuxHbaFixturePlan.productionFenceVerified, false);
  assert.equal(linuxHbaFixturePlan.productionReleaseReady, false);
  assert.equal(linuxHbaFixturePlan.unixSocketVerified, false);
  assert.equal(linuxHbaFixturePlan.linuxReloadVerified, false);
});

test('fixture accepts no arbitrary endpoint, image, path or credentials', () => {
  assert.equal(parseLinuxHbaFixtureOptions(['--execute']).mode, 'execute');
  for (const options of [['--host=remote'], ['--image=x'], ['--path=x'], ['--password=x'], ['--execute', '--execute'], ['--plan', '--execute']]) {
    assert.throws(() => parseLinuxHbaFixtureOptions(options));
  }
});
