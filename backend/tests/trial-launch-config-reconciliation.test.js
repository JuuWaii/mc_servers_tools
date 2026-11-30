import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildMigrationTrialProperties } from '../runtime/migration-service.js';
import { planTrialLaunchConfigReconciliation } from '../runtime/trial-launch-config-reconciliation.js';

const sha = (b) => createHash('sha256').update(b).digest('hex');
function durable({ extra = '', overrides = {} } = {}) {
  const values = {
    'server-ip': '0.0.0.0', 'server-port': '25565', 'level-name': 'world', 'level-type': 'minecraft:normal',
    'online-mode': 'true', 'enable-rcon': 'false', 'enable-query': 'false', 'enable-jmx-monitoring': 'false',
    'enable-command-block': 'false', 'max-players': '20', 'view-distance': '10', 'simulation-distance': '10',
    ...overrides,
  };
  return Buffer.from(`# legacy durable config\n${Object.entries(values).map(([k, v]) => `${k}=${v}`).join('\n')}\n${extra}`, 'utf8');
}
function parse(bytes) { return new Map(bytes.toString('utf8').split('\n').filter(Boolean).map((l) => l.split('=').map((x, i) => (i === 0 ? x : l.slice(l.indexOf('=') + 1))))); }

test('target is canonical durable only; trial values/network settings never adopted; exact SHAs/diff', () => {
  const d = durable(); const t = Buffer.from(buildMigrationTrialProperties(40050), 'utf8');
  const out = planTrialLaunchConfigReconciliation({ durableBytes: d, trialBytes: t });
  assert.equal(out.status, 'trial_launch_config_reconciliation_planned');
  assert.equal(out.sourceSha256, sha(d)); assert.equal(out.trialSha256, sha(t)); assert.equal(out.targetSha256, sha(out.expectedLaunchBytes));
  assert.equal(out.expectedLaunchSha256, out.targetSha256); assert.equal(out.sourceBytesLength, d.length);
  const target = parse(out.expectedLaunchBytes);
  assert.equal(target.get('server-port'), '25565'); assert.equal(target.get('server-ip'), '0.0.0.0'); assert.equal(target.get('online-mode'), 'true');
  assert.equal(target.get('max-players'), '20'); assert.equal(target.get('level-type'), 'minecraft:normal');
  // target keys are sorted/canonical and never include trial-only keys.
  const lines = out.expectedLaunchBytes.toString('utf8').trimEnd().split('\n');
  assert.deepEqual(lines.map((l) => l.split('=')[0]), [...target.keys()].sort());
  assert.equal(target.has('unknown-trial'), false);
  assert.equal(out.network.preservedFromDurableOnly, true); assert.equal(out.network.expanded, false);
  assert.ok(out.network.trialDifferences.some((x) => x.key === 'server-port' && x.action === 'keep-durable'));
  assert.equal(JSON.stringify(out.network).includes('40050'), false); assert.equal(JSON.stringify(out.network).includes('25565'), false);
  assert.ok(out.allowlistedDiff.some((x) => x.key === 'level-type' && x.targetValue === 'minecraft:normal'));
  assert.ok(out.reasons.includes('TRIAL_NETWORK_SETTINGS_REJECTED')); assert.ok(out.reasons.includes('EXPECTED_LAUNCH_BYTES_DURABLE_ONLY'));
  assert.equal(out.noWrites, true); assert.equal(out.noLaunch, true); assert.equal(out.gateBypass, false); assert.equal(out.authorization, false);
  assert.ok(out.policy.reasonCodes.includes('DURABLE_BIND_SCOPE_UNPROVEN'));
});

test('durable-only policy: exact assigned port, loopback, explicit management flags', () => {
  const t=buildMigrationTrialProperties(40050);
  const build=(overrides,expectedInstancePort)=>planTrialLaunchConfigReconciliation({durableBytes:durable({overrides}),trialBytes:t,expectedInstancePort});
  const safe={'server-ip':'127.0.0.1','server-port':'34012'};
  assert.equal(build(safe,34012).policy.compatible,true);
  const selectedOffline = build({ ...safe, 'online-mode': 'false' }, 34012);
  assert.equal(selectedOffline.policy.compatible, true);
  assert.equal(parse(selectedOffline.expectedLaunchBytes).get('online-mode'), 'false');
  assert.ok(build(safe,34013).policy.reasonCodes.includes('DURABLE_PORT_MISMATCH'));
  assert.ok(build({...safe,'server-port':'40050'},40050).policy.reasonCodes.includes('INSTANCE_PORT_IS_TRIAL_RESERVED'));
  assert.ok(build({...safe,'enable-jmx-monitoring':'true'},34012).policy.reasonCodes.includes('DURABLE_MANAGEMENT_SCOPE_UNPROVEN'));
  assert.ok(build(safe,null).policy.reasonCodes.includes('INSTANCE_PORT_UNPROVEN'));
});

test('no expansion: missing durable network keys stay absent; trial-only keys not adopted', () => {
  const d = durable({ overrides: { 'enable-query': undefined } });
  // remove enable-query line
  const dBuf = Buffer.from(d.toString('utf8').split('\n').filter((l) => !l.startsWith('enable-query=')).join('\n'));
  const t = Buffer.from(buildMigrationTrialProperties(40051) + 'unknown-trial=1\n', 'utf8');
  const out = planTrialLaunchConfigReconciliation({ durableBytes: dBuf, trialBytes: t });
  const target = parse(out.expectedLaunchBytes);
  assert.equal(target.has('enable-query'), false); assert.equal(target.has('unknown-trial'), false);
  assert.ok(out.trialOnlyKeys.includes('enable-query')); assert.ok(out.trialOnlyKeys.includes('unknown-trial'));
  assert.ok(out.reasons.includes('TRIAL_ONLY_KEYS_NOT_ADOPTED'));
  assert.equal(out.network.preservedFromDurableOnly, true);
});

test('safe-subset parser rejects escapes/colon/duplicate/leading whitespace/non-ASCII/BOM/oversize', () => {
  const t = Buffer.from(buildMigrationTrialProperties(40050), 'utf8');
  const bad = [
    'server-port=25565\nserver-port=25566\n',
    'server-port\\=25565\n',
    'server-port:25565\n',
    ' server-port=25565\n',
    'server-port=25565\\\n',
    'server-port=2\\u0035\\u0035\\u0036\\u0035\n',
    'server-port=２５５６５\n',
    '\ufeffserver-port=25565\n',
  ];
  for (const text of bad) {
    assert.throws(() => planTrialLaunchConfigReconciliation({ durableBytes: Buffer.from(text, 'utf8'), trialBytes: t }), (e) => e.code?.startsWith('LAUNCH_CONFIG_'));
  }
  assert.throws(() => planTrialLaunchConfigReconciliation({ durableBytes: Buffer.alloc(0), trialBytes: t }), (e) => e.code === 'LAUNCH_CONFIG_LIMIT');
  assert.throws(() => planTrialLaunchConfigReconciliation({ durableBytes: Buffer.alloc(64 * 1024 + 1, 0x20), trialBytes: t }), (e) => e.code === 'LAUNCH_CONFIG_LIMIT');
  assert.equal(planTrialLaunchConfigReconciliation({ durableBytes: Buffer.from('a=1\n', 'utf8'), trialBytes: t }).sourceKeys.includes('a'), true);
});

test('deterministic canonical target and no filesystem mutation', () => {
  const d = durable({ extra: '\n# trailing comment\n' }); const t = Buffer.from(buildMigrationTrialProperties(40050), 'utf8');
  const a = planTrialLaunchConfigReconciliation({ durableBytes: d, trialBytes: t });
  const b = planTrialLaunchConfigReconciliation({ durableBytes: d, trialBytes: t });
  assert.deepEqual(a.expectedLaunchBytes, b.expectedLaunchBytes); assert.equal(a.targetSha256, b.targetSha256);
  assert.equal(a.expectedLaunchBytes.includes(Buffer.from('# trailing comment')), false);
  assert.equal(a.noWrites, true); assert.equal(a.authorization, false); assert.equal(a.startupAuthorized, false);
});


test('real vanilla escaped colon is decoded narrowly; unsafe level-name is rejected; network values never exposed', () => {
  const durableText = 'level-name=world\nlevel-type=minecraft\\:flat\ngenerator-settings={}\nserver-port=25565\nserver-ip=0.0.0.0\nonline-mode=true\n';
  const trialText = buildMigrationTrialProperties(40050);
  const out = planTrialLaunchConfigReconciliation({ durableBytes: Buffer.from(durableText), trialBytes: Buffer.from(trialText) });
  const targetText = out.expectedLaunchBytes.toString('utf8');
  assert.match(targetText, /^level-type=minecraft:flat$/m);
  assert.match(targetText, /^generator-settings=\{\}$/m);
  assert.equal(targetText.includes('\\:'), false);
  assert.equal(JSON.stringify(out.network).includes('40050'), false);
  assert.doesNotThrow(() => planTrialLaunchConfigReconciliation({ durableBytes: Buffer.from('level-type=minecraft\\:flat\n'), trialBytes: Buffer.from(trialText) }));
  assert.throws(() => planTrialLaunchConfigReconciliation({ durableBytes: Buffer.from('level-name=../escape\n'), trialBytes: Buffer.from(trialText) }), (e) => e.code === 'LAUNCH_CONFIG_LEVEL_NAME_UNSAFE');
  assert.throws(() => planTrialLaunchConfigReconciliation({ durableBytes: Buffer.from('level-name=a/b\n'), trialBytes: Buffer.from(trialText) }), (e) => e.code === 'LAUNCH_CONFIG_LEVEL_NAME_UNSAFE');
  assert.throws(() => planTrialLaunchConfigReconciliation({ durableBytes: Buffer.from('level-name=a\\\\b\n'), trialBytes: Buffer.from(trialText) }), (e) => e.code === 'LAUNCH_CONFIG_LEVEL_NAME_UNSAFE');
});
