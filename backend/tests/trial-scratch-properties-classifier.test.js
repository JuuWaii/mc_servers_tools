import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildMigrationTrialProperties } from '../runtime/migration-service.js';
import {
  classifyTrialPropertiesText,
  classifyPublishedTrialProperties,
  TRIAL_CONFIG_CLASSIFIER_LIMITS,
} from '../runtime/trial-scratch-properties-classifier.js';

function liveText(overrides = {}) {
  const values = {
    'server-ip': '0.0.0.0', 'server-port': '25565', 'level-name': 'world', 'level-type': 'minecraft:normal',
    'online-mode': 'true', 'enable-rcon': 'false', 'enable-query': 'false', 'enable-jmx-monitoring': 'false',
    'enable-command-block': 'false', 'max-players': '20', 'view-distance': '10', 'simulation-distance': '10',
    ...overrides,
  };
  return Object.entries(values).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
}
function tempFiles() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r109-config-')));
  const p = path.join(dir, 'server.properties'); const e = path.join(dir, 'live.properties');
  return { dir, p, e };
}
function cleanup(dir) { fs.rmSync(dir, { recursive: true, force: true }); }

test('exact standalone trial config vs durable live config: blocked with stable reasons, read-only identities', async () => {
  const trial = buildMigrationTrialProperties(40050);
  const live = liveText({ 'server-port': '25565' });
  const textOut = classifyTrialPropertiesText({ publishedText: trial, expectedLiveText: live });
  assert.equal(textOut.exactTrialManagedKeys, true);
  assert.equal(textOut.publishedKind, 'exact-standalone-trial-config');
  assert.equal(textOut.publishedTrialPort, 40050); assert.equal(textOut.expectedLivePort, 25565);
  assert.equal(textOut.productionLaunchBlocked, true); assert.equal(textOut.startBlocked, true);
  assert.ok(textOut.reasons.includes('TRIAL_STANDALONE_CONFIG_IN_TREE'));
  assert.ok(textOut.reasons.includes('TRIAL_PORT_MISMATCH'));
  assert.ok(textOut.reasons.includes('DURABLE_VALUE_MISMATCH'));
  assert.ok(textOut.differingKeys.includes('server-port')); assert.ok(textOut.differingKeys.includes('online-mode'));
  assert.equal(textOut.authorization, false); assert.equal(textOut.startupAuthorized, false);

  const { dir, p, e } = tempFiles();
  try {
    fs.writeFileSync(p, trial, { mode: 0o600 }); fs.writeFileSync(e, live, { mode: 0o600 });
    const beforeP = fs.statSync(p); const beforeE = fs.statSync(e); const bytesP = fs.readFileSync(p); const bytesE = fs.readFileSync(e);
    const out = await classifyPublishedTrialProperties({ publishedPath: p, expectedLivePath: e });
    assert.equal(out.exactTrialManagedKeys, true); assert.equal(out.readOnly, true); assert.equal(out.productionLaunchBlocked, true);
    assert.deepEqual(out.publishedIdentity, { dev: beforeP.dev, ino: beforeP.ino, size: beforeP.size, mtimeMs: beforeP.mtimeMs });
    const afterP = fs.statSync(p); const afterE = fs.statSync(e);
    assert.equal(afterP.mtimeMs, beforeP.mtimeMs); assert.equal(afterE.mtimeMs, beforeE.mtimeMs);
    assert.deepEqual(fs.readFileSync(p), bytesP); assert.deepEqual(fs.readFileSync(e), bytesE);
  } finally { cleanup(dir); }
});

test('same-values live config still cannot authorize launch', () => {
  const trial = buildMigrationTrialProperties(40000);
  const out = classifyTrialPropertiesText({ publishedText: trial, expectedLiveText: trial });
  assert.equal(out.exactTrialManagedKeys, true);
  assert.equal(out.productionLaunchBlocked, true);
  assert.ok(out.reasons.includes('TRIAL_STANDALONE_CONFIG_IN_TREE'));
});

test('non-exact trial file: missing/extra/duplicate/wrong values classify and block', () => {
  const trial = buildMigrationTrialProperties(40050);
  const cases = [
    [trial.replace(/^server-ip=.*$/m, ''), 'PUBLISHED_NOT_EXACT_STANDALONE_TRIAL_CONFIG'],
    [trial.replace(/^server-ip=127\.0\.0\.1$/m, 'server-ip=0.0.0.0'), 'PUBLISHED_NOT_EXACT_STANDALONE_TRIAL_CONFIG'],
    [trial.replace(/^server-port=\d+$/m, 'server-port=25565'), 'PUBLISHED_NOT_EXACT_STANDALONE_TRIAL_CONFIG'],
    [trial.replace(/^server-port=\d+$/m, 'server-port=40100'), 'PUBLISHED_NOT_EXACT_STANDALONE_TRIAL_CONFIG'],
    [trial + 'unknown-key=1\n', 'PUBLISHED_NOT_EXACT_STANDALONE_TRIAL_CONFIG'],
    [trial + '# comment\n', 'PUBLISHED_NOT_EXACT_STANDALONE_TRIAL_CONFIG'],
    [trial + 'server-ip=127.0.0.1\n', 'PUBLISHED_NOT_EXACT_STANDALONE_TRIAL_CONFIG'],
  ];
  for (const [publishedText, reason] of cases) {
    const out = classifyTrialPropertiesText({ publishedText, expectedLiveText: liveText() });
    assert.equal(out.exactTrialManagedKeys, false); assert.equal(out.productionLaunchBlocked, true);
    assert.ok(out.reasons.includes(reason));
  }
  const missingExpected = liveText(); // drop keys from expected
  const trimmed = missingExpected.split('\n').filter((l) => !l.startsWith('max-players=')).join('\n');
  const out = classifyTrialPropertiesText({ publishedText: trial, expectedLiveText: trimmed });
  assert.ok(out.reasons.includes('DURABLE_MISSING_KEY'));
});

test('unsafe paths/symlinks/oversize rejected; pure output has no paths', async () => {
  const trial = buildMigrationTrialProperties(40050);
  const { dir, p, e } = tempFiles();
  try {
    fs.writeFileSync(p, trial, { mode: 0o600 }); fs.writeFileSync(e, liveText(), { mode: 0o600 });
    const link = path.join(dir, 'link.properties'); fs.symlinkSync(p, link);
    await assert.rejects(() => classifyPublishedTrialProperties({ publishedPath: link, expectedLivePath: e }), (err) => err.code === 'TRIAL_CONFIG_UNSAFE');
    fs.writeFileSync(e, 'x'.repeat(TRIAL_CONFIG_CLASSIFIER_LIMITS.maxBytes + 1), { mode: 0o600 });
    await assert.rejects(() => classifyPublishedTrialProperties({ publishedPath: p, expectedLivePath: e }), (err) => err.code === 'TRIAL_CONFIG_UNSAFE');
    const out = classifyTrialPropertiesText({ publishedText: trial, expectedLiveText: liveText() });
    assert.equal(JSON.stringify(out).includes(dir), false);
  } finally { cleanup(dir); }
});
