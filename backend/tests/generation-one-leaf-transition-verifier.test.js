import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { collectGenerationTreeBaseline } from '../runtime/generation-tree-baseline.js';
import { verifyOneLeafTransition, validateOneLeafTransitionProjection, projectCurrentLaunchConfigBaseline, ONE_LEAF_CONFIG_REL_PATH } from '../runtime/generation-one-leaf-transition-verifier.js';

const sha = (b) => createHash('sha256').update(b).digest('hex');
function tempRoot() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r112-leaf-'))); }
function makeTree(root, config) {
  fs.mkdirSync(path.join(root, 'world/region'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(root, 'empty'), { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'world/level.dat'), 'LEVEL', { mode: 0o600 });
  fs.writeFileSync(path.join(root, 'world/region/r.0.0.mca'), 'REGION', { mode: 0o600 });
  fs.writeFileSync(path.join(root, 'server.properties'), config, { mode: 0o600 });
}
async function pair({ beforeConfig = 'server-port=25565\n', afterConfig = 'server-port=25566\n' } = {}) {
  const root = tempRoot(); makeTree(root, beforeConfig);
  const before = await collectGenerationTreeBaseline({ root, label: 'before' });
  fs.writeFileSync(path.join(root, 'server.properties'), afterConfig, { mode: 0o600 });
  const after = await collectGenerationTreeBaseline({ root, label: 'after' });
  return { root, before, after, beforeConfig, afterConfig };
}
function args(p, extra = {}) {
  return { before: p.before, after: p.after, expectedBeforeConfigSha256: sha(Buffer.from(p.beforeConfig)), expectedAfterConfigSha256: sha(Buffer.from(p.afterConfig)), expectedBeforeConfigSize: Buffer.byteLength(p.beforeConfig), expectedAfterConfigSize: Buffer.byteLength(p.afterConfig), ...extra };
}
function cleanup(root) { fs.rmSync(root, { recursive: true, force: true }); }

test('one leaf changed, all non-config entries/identity unchanged; canonical digest + projection', async () => {
  const p = await pair();
  try {
    const out = verifyOneLeafTransition(args(p));
    assert.equal(out.status, 'one_leaf_transition_verified'); assert.equal(out.sameRoot, true); assert.equal(out.configOnlyChange, true);
    assert.equal(out.beforeConfig.sha256, sha(Buffer.from(p.beforeConfig))); assert.equal(out.afterConfig.sha256, sha(Buffer.from(p.afterConfig)));
    assert.equal(out.beforeConfig.size, Buffer.byteLength(p.beforeConfig)); assert.equal(out.afterConfig.size, Buffer.byteLength(p.afterConfig));
    assert.match(out.nonConfigDigest, /^[0-9a-f]{64}$/); assert.equal(out.nonConfigEntryCount, p.before.entries.length - 1);
    const projected = projectCurrentLaunchConfigBaseline(p.after);
    assert.equal(projected.configRelPath, ONE_LEAF_CONFIG_REL_PATH); assert.equal(projected.targetConfig.sha256, out.afterConfig.sha256); assert.equal(projected.targetConfig.size, out.afterConfig.size);
    assert.equal(projected.nonConfigDigest, out.nonConfigDigest); assert.equal(projected.rootIdentity.dev, out.rootDev); assert.equal(projected.rootIdentity.ino, out.rootIno);
    assert.equal('rootRealpath' in projected, false); assert.equal(projected.noWrites, true);
    const projection = { root: { realpath: out.rootRealpath, dev: out.rootDev, ino: out.rootIno, mode: out.rootMode }, configRelPath: out.configRelPath, before: { sha256: out.beforeConfig.sha256, size: out.beforeConfig.size }, after: { sha256: out.afterConfig.sha256, size: out.afterConfig.size }, nonConfigDigest: out.nonConfigDigest };
    const pv = validateOneLeafTransitionProjection(projection, { beforeSha256: out.beforeConfig.sha256, nonConfigDigest: out.nonConfigDigest });
    assert.equal(pv.status, 'one_leaf_projection_valid');
    assert.throws(() => validateOneLeafTransitionProjection({ ...projection, nonConfigDigest: '0'.repeat(64) }, { nonConfigDigest: out.nonConfigDigest }), (e) => e.code === 'ONE_LEAF_EXPECTED_MISMATCH');
  } finally { cleanup(p.root); }
});

test('same-size config overwrite is allowed as the one leaf; non-config change/root replacement/config missing rejected', async () => {
  // same-size config overwrite
  {
    const p = await pair({ beforeConfig: 'abc=123\n', afterConfig: 'abc=456\n' });
    try {
      assert.equal(Buffer.byteLength(p.beforeConfig), Buffer.byteLength(p.afterConfig));
      assert.equal(verifyOneLeafTransition(args(p)).configOnlyChange, true);
    } finally { cleanup(p.root); }
  }
  // non-config file changed
  {
    const p = await pair();
    try {
      const tampered = structuredClone(p.after);
      const target = tampered.entries.find((e) => e.rel === 'world/level.dat'); target.sha256 = 'f'.repeat(64);
      tampered.digest = sha(JSON.stringify({ schemaVersion: 1, entries: tampered.entries }));
      assert.throws(() => verifyOneLeafTransition(args(p, { after: tampered })), (e) => e.code === 'ONE_LEAF_NONCONFIG_CHANGED');
    } finally { cleanup(p.root); }
  }
  // root replacement
  {
    const p = await pair();
    try {
      const moved = `${p.root}-moved`; fs.renameSync(p.root, moved); fs.mkdirSync(p.root, { mode: 0o700 });
      const after = await collectGenerationTreeBaseline({ root: p.root, label: 'after-root' });
      assert.throws(() => verifyOneLeafTransition(args(p, { after })), (e) => e.code === 'ONE_LEAF_ROOT_MISMATCH');
      cleanup(moved);
    } finally { cleanup(p.root); }
  }
  // config missing
  {
    const p = await pair();
    try {
      fs.unlinkSync(path.join(p.root, 'server.properties'));
      const after = await collectGenerationTreeBaseline({ root: p.root, label: 'after-missing' });
      assert.throws(() => verifyOneLeafTransition(args(p, { after })), (e) => e.code === 'ONE_LEAF_CONFIG_MISSING');
    } finally { cleanup(p.root); }
  }
});

test('expected config/root/tampered baseline and projection forgery rejected', async () => {
  const p = await pair();
  try {
    assert.throws(() => verifyOneLeafTransition(args(p, { configRelPath: 'world/server.properties' })), (e) => e.code === 'ONE_LEAF_CONFIG_PATH_FIXED');
    assert.throws(() => verifyOneLeafTransition(args(p, { expectedBeforeConfigSha256: 'a'.repeat(64) })), (e) => e.code === 'ONE_LEAF_BEFORE_CONFIG_MISMATCH');
    assert.throws(() => verifyOneLeafTransition(args(p, { expectedAfterConfigSize: 999999 })), (e) => e.code === 'ONE_LEAF_AFTER_CONFIG_MISMATCH');
    const tampered = structuredClone(p.before); tampered.digest = '0'.repeat(64);
    assert.throws(() => verifyOneLeafTransition(args(p, { before: tampered })), (e) => e.code === 'ONE_LEAF_BASELINE_DIGEST_MISMATCH');
    const out = verifyOneLeafTransition(args(p));
    const projection = { root: { realpath: out.rootRealpath, dev: out.rootDev, ino: out.rootIno, mode: out.rootMode }, configRelPath: out.configRelPath, before: { sha256: out.beforeConfig.sha256, size: out.beforeConfig.size }, after: { sha256: out.afterConfig.sha256, size: out.afterConfig.size }, nonConfigDigest: out.nonConfigDigest };
    assert.throws(() => validateOneLeafTransitionProjection({ ...projection, extra: 1 }), (e) => e.code === 'ONE_LEAF_SCHEMA_INVALID');
    assert.throws(() => validateOneLeafTransitionProjection({ ...projection, configRelPath: '../server.properties' }), (e) => e.code === 'ONE_LEAF_PATH_INVALID');
    assert.throws(() => validateOneLeafTransitionProjection({ ...projection, after: { ...projection.after, sha256: projection.before.sha256, size: projection.before.size } }), (e) => e.code === 'ONE_LEAF_PROJECTION_NO_CHANGE');
  } finally { cleanup(p.root); }
});
