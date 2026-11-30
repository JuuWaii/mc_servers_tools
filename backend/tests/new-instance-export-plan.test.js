import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildNewInstanceExportPlan } from '../runtime/new-instance-export-plan.js';

const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (n) => String(n).repeat(64).slice(0, 64);
function valid() {
  return {
    schemaVersion: 1,
    source: {
      instanceId: U(1), state: 'stopped', rootRealpath: '/data/instances/source',
      mcVersion: '1.20.4', core: 'vanilla', port: 25565, receiptId: 'receipt-src',
      process: null, listeners: [], manifestDigest: SHA('a'),
      worlds: [{ worldId: U(11), relPath: 'world', levelFingerprint: 'fp', dataVersion: 3700, versionName: '1.20.4', manifestHash: SHA('b') }],
    },
    candidate: {
      generationId: U(3), rootRealpath: '/data/candidate/gen', mcVersion: '1.20.4', core: 'paper',
      manifestDigest: SHA('c'), artifactSha256: SHA('d'), artifactSize: 42781488,
      worlds: [{ worldId: U(12), relPath: 'world', levelFingerprint: 'fp', dataVersion: 3700, versionName: '1.20.4', manifestHash: SHA('b') }],
    },
    target: { newInstanceId: U(2), name: 'exported paper', port: 25566, worlds: [] },
    existing: { instanceIds: [U(1)], ports: [25565] },
    policy: { copyDirs: ['world', 'config'], allowVersionOrCoreChange: true, allowWorldContentChange: false },
    worldMapping: [{ sourceWorldId: U(11), candidateWorldId: U(12), targetRelPath: 'worlds/world' }],
  };
}

test('Round52 pure plan: stable source/new-ID, exact world mapping, no writes, frozen', () => {
  const input = valid();
  const plan = buildNewInstanceExportPlan(input);
  assert.equal(plan.status, 'planned');
  assert.equal(plan.operation, 'new-instance-export');
  assert.equal(plan.source.instanceId, U(1));
  assert.equal(plan.target.newInstanceId, U(2));
  assert.equal(plan.target.port, 25566);
  assert.equal(plan.r11.stableIdSwitch, false);
  assert.equal(plan.r11.promote, false);
  assert.equal(plan.noWrites, true);
  assert.deepEqual(plan.copyPlan.worlds, ['worlds/world']);
  assert.deepEqual(plan.copyPlan.dirs, ['config']);
  assert.equal(Object.isFrozen(plan), true);
  assert.equal(Object.isFrozen(plan.worldMapping[0]), true);
  assert.equal(plan.warnings.some((w) => w.startsWith('TARGET_VERSION_OR_CORE_DIFFERS')), true);
  assert.equal(input.target.port, 25566, 'input not mutated');
});

test('Round52 rejects ID overlap, source not stopped/process/listener, port collision', () => {
  let input = valid(); input.target.newInstanceId = input.source.instanceId;
  assert.throws(() => buildNewInstanceExportPlan(input), (e) => e.code === 'EXPORT_TARGET_ID_OVERLAP');
  input = valid(); input.existing.instanceIds.push(input.target.newInstanceId);
  assert.throws(() => buildNewInstanceExportPlan(input), (e) => e.code === 'EXPORT_TARGET_ID_OVERLAP');
  input = valid(); input.source.state = 'running';
  assert.throws(() => buildNewInstanceExportPlan(input), (e) => e.code === 'EXPORT_SOURCE_NOT_STOPPED');
  input = valid(); input.source.process = { pid: 1 };
  assert.throws(() => buildNewInstanceExportPlan(input), (e) => e.code === 'EXPORT_SOURCE_PROCESS_PRESENT');
  input = valid(); input.source.listeners = [{ port: 25565 }];
  assert.throws(() => buildNewInstanceExportPlan(input), (e) => e.code === 'EXPORT_SOURCE_LISTENER_PRESENT');
  input = valid(); input.target.port = 25565;
  assert.throws(() => buildNewInstanceExportPlan(input), (e) => e.code === 'EXPORT_TARGET_PORT_BUSY');
  input = valid(); input.existing.ports.push(input.target.port);
  assert.throws(() => buildNewInstanceExportPlan(input), (e) => e.code === 'EXPORT_TARGET_PORT_BUSY');
});

test('Round52 strict world mapping and target empty-world invariant', () => {
  let input = valid(); input.worldMapping = [];
  assert.throws(() => buildNewInstanceExportPlan(input), (e) => e.code === 'EXPORT_WORLD_MAPPING_REQUIRED');
  input = valid(); input.worldMapping.push({ ...input.worldMapping[0], targetRelPath: 'worlds/world2' });
  assert.throws(() => buildNewInstanceExportPlan(input), (e) => e.code === 'EXPORT_WORLD_MAPPING_DUPLICATE');
  input = valid(); input.worldMapping[0].sourceWorldId = U(99);
  assert.throws(() => buildNewInstanceExportPlan(input), (e) => e.code === 'EXPORT_WORLD_MAPPING_UNKNOWN');
  input = valid(); input.target.worlds = [{ worldId: U(12), relPath: 'world' }];
  assert.throws(() => buildNewInstanceExportPlan(input), (e) => e.code === 'EXPORT_TARGET_WORLD_NOT_EMPTY');
  input = valid(); input.source.worlds.push({ ...input.source.worlds[0], worldId: U(13), relPath: 'world_nether', manifestHash: SHA('e') });
  assert.throws(() => buildNewInstanceExportPlan(input), (e) => e.code === 'EXPORT_WORLD_MAPPING_INCOMPLETE');
});

test('Round52 version/core and world-content changes require explicit policy', () => {
  let input = valid(); input.candidate.mcVersion = '1.21.4'; input.policy.allowVersionOrCoreChange = false;
  assert.throws(() => buildNewInstanceExportPlan(input), (e) => e.code === 'EXPORT_VERSION_OR_CORE_CHANGE_NOT_ALLOWED');
  input = valid(); input.candidate.mcVersion = '1.21.4'; input.policy.allowVersionOrCoreChange = true;
  const plan = buildNewInstanceExportPlan(input);
  assert.equal(plan.warnings.some((w) => w.startsWith('TARGET_VERSION_OR_CORE_DIFFERS')), true);
  input = valid(); input.candidate.worlds[0].manifestHash = SHA('f');
  assert.throws(() => buildNewInstanceExportPlan(input), (e) => e.code === 'EXPORT_WORLD_CONTENT_MISMATCH');
  input = valid(); input.candidate.worlds[0].manifestHash = SHA('f'); input.policy.allowWorldContentChange = true;
  const plan2 = buildNewInstanceExportPlan(input);
  assert.equal(plan2.warnings.includes('WORLD_CONTENT_CHANGED_EXPLICITLY'), true);
});

test('Round52 rejects malformed/unknown schema without any write', () => {
  const input = valid(); input.extra = true;
  assert.throws(() => buildNewInstanceExportPlan(input), (e) => e.code === 'EXPORT_SCHEMA_UNKNOWN_FIELD');
  const input2 = valid(); delete input2.source.receiptId;
  assert.throws(() => buildNewInstanceExportPlan(input2), (e) => e.code === 'EXPORT_SCHEMA_MISSING_FIELD');
  const input3 = valid(); input3.candidate.artifactSize = 0;
  assert.throws(() => buildNewInstanceExportPlan(input3), (e) => e.code === 'EXPORT_SCHEMA_INVALID');
  const input4 = valid(); input4.worldMapping[0].targetRelPath = '../escape';
  assert.throws(() => buildNewInstanceExportPlan(input4), (e) => e.code === 'EXPORT_PATH_NOT_CANONICAL');
});


test('Round52 canonical world namespace/collision/reserved/copyDirs negatives', () => {
  const variants = ['world', 'worlds//world', 'worlds/./world', 'worlds/world/', 'worlds/../world', '/worlds/world', 'worlds\\world'];
  for (const rel of variants) {
    const input = valid();
    input.worldMapping[0].targetRelPath = rel;
    assert.throws(() => buildNewInstanceExportPlan(input), (e) => ['EXPORT_PATH_NOT_CANONICAL', 'EXPORT_WORLD_TARGET_NAMESPACE'].includes(e.code), rel);
  }
  let input = valid(); input.worldMapping[0].targetRelPath = 'worlds/Server';
  assert.throws(() => buildNewInstanceExportPlan(input), (e) => e.code === 'EXPORT_WORLD_TARGET_RESERVED');
  input = valid(); input.worldMapping[0].targetRelPath = 'worlds/é';
  assert.throws(() => buildNewInstanceExportPlan(input), (e) => e.code === 'EXPORT_WORLD_TARGET_ASCII');
  // parent/child and case collisions require two explicit worlds.
  input = valid();
  input.source.worlds.push({ ...input.source.worlds[0], worldId: U(21), relPath: 'world2', manifestHash: SHA('e') });
  input.candidate.worlds.push({ ...input.candidate.worlds[0], worldId: U(22), relPath: 'world2', manifestHash: SHA('e') });
  input.worldMapping.push({ sourceWorldId: U(21), candidateWorldId: U(22), targetRelPath: 'worlds/Foo' });
  input.worldMapping[0].targetRelPath = 'worlds/foo';
  assert.throws(() => buildNewInstanceExportPlan(input), (e) => e.code === 'EXPORT_WORLD_TARGET_COLLISION');
  input = valid();
  input.source.worlds.push({ ...input.source.worlds[0], worldId: U(21), relPath: 'world2', manifestHash: SHA('e') });
  input.candidate.worlds.push({ ...input.candidate.worlds[0], worldId: U(22), relPath: 'world2', manifestHash: SHA('e') });
  input.worldMapping.push({ sourceWorldId: U(21), candidateWorldId: U(22), targetRelPath: 'worlds/a/b' });
  input.worldMapping[0].targetRelPath = 'worlds/a';
  assert.throws(() => buildNewInstanceExportPlan(input), (e) => e.code === 'EXPORT_WORLD_TARGET_OVERLAP');
  input = valid(); input.policy.copyDirs = ['config'];
  assert.throws(() => buildNewInstanceExportPlan(input), (e) => e.code === 'EXPORT_COPY_DIR_WORLD_REQUIRED');
  input = valid(); input.target.newInstanceId = 'not-a-uuid';
  assert.throws(() => buildNewInstanceExportPlan(input), (e) => e.code === 'EXPORT_SCHEMA_INVALID');
  input = valid(); input.source.worlds[0].relPath = 'world//x';
  assert.throws(() => buildNewInstanceExportPlan(input), (e) => e.code === 'EXPORT_PATH_NOT_CANONICAL');
  input = valid();
  input.source.worlds.push({ ...input.source.worlds[0], worldId: U(31), relPath: 'World' });
  assert.throws(() => buildNewInstanceExportPlan(input), (e) => e.code === 'EXPORT_WORLD_INVENTORY_COLLISION');
  for (const form of ['/data//instance', '/data/./instance', '/data/instance/']) {
    const probe = valid(); probe.source.rootRealpath = form;
    assert.throws(() => buildNewInstanceExportPlan(probe), { code: 'EXPORT_SCHEMA_INVALID' });
  }
  for (const side of ['source','candidate']) {
    const probe = valid();
    probe[side].worlds.push({ ...probe[side].worlds[0], worldId: U(31), relPath: `${probe[side].worlds[0].relPath}/nested` });
    assert.throws(() => buildNewInstanceExportPlan(probe), {code:'EXPORT_WORLD_INVENTORY_COLLISION'});
  }
});
