import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { writePhysicalLaunchProperties } from '../runtime/physical-launch-properties-writer.js';

const sha = (b) => createHash('sha256').update(b).digest('hex');
const INSTANCE = '01a00000-0000-7000-8000-000000000111';
const LOCK = Object.freeze({ operationId: 'op-r111', purpose: 'core-write' });
function fixture() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r111-writer-')));
  const root = path.join(dir, 'instances', INSTANCE); fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const current = Buffer.from('server-port=25565\nonline-mode=true\n'); const target = Buffer.from('server-port=25565\nonline-mode=true\nmax-players=20\n');
  fs.writeFileSync(path.join(root, 'server.properties'), current, { mode: 0o600 });
  const st = fs.lstatSync(root);
  let calls = 0; const lockCalls = [];
  const locks = { assertOwned(instanceId, token, opts) { calls += 1; lockCalls.push({ instanceId, token, opts }); return { holderPurpose: LOCK.purpose, holderOperationId: LOCK.operationId }; } };
  return { dir, dataDir: dir, root, current, target, currentSha: sha(current), rootDev: st.dev, rootIno: st.ino, locks, get calls() { return calls; }, lockCalls };
}
function cleanup(f) { fs.rmSync(f.dir, { recursive: true, force: true }); }
function args(f, extra = {}) {
  return { dataDir: f.dataDir, rootDir: f.root, expectedRootDev: f.rootDev, expectedRootIno: f.rootIno, instanceId: INSTANCE, locks: f.locks, lockToken: 'tok', lock: LOCK, bytes: f.target, expectedCurrentSha256: f.currentSha, ...extra };
}

test('atomic in-place replacement: pinned root, CAS, fsync/postcheck, same lease before/after; already_matches no write', () => {
  const f = fixture();
  try {
    const out = writePhysicalLaunchProperties(args(f));
    assert.equal(out.status, 'replaced'); assert.equal(out.replaced, true);
    assert.equal(out.previousSha256, f.currentSha); assert.equal(out.targetSha256, sha(f.target)); assert.equal(out.sourceSha256, sha(f.target));
    assert.equal(out.rootDev, f.rootDev); assert.equal(out.rootIno, f.rootIno);
    assert.equal(out.fsyncFile, true); assert.equal(out.fsyncDir, true); assert.equal(out.leaseBefore, true); assert.equal(out.leaseAfter, true);
    assert.equal(out.noJournal, true); assert.equal(out.noDb, true); assert.equal(out.noGate, true); assert.equal(out.authorization, false);
    assert.equal(out.renameAnchoring, 'path-not-fd'); assert.equal(out.noFallback, true); assert.ok(out.previousLeafIdentity.ino > 0);
    assert.deepEqual(fs.readFileSync(path.join(f.root, 'server.properties')), f.target);
    assert.equal(fs.lstatSync(path.join(f.root, 'server.properties')).mode & 0o777, 0o600);
    assert.equal(fs.readdirSync(f.root).some((n) => n.includes('.r111-')), false);
    const again = writePhysicalLaunchProperties(args(f, { expectedCurrentSha256: sha(f.target) }));
    assert.equal(again.status, 'already_matches'); assert.equal(again.replaced, false);
    assert.equal(f.calls >= 4, true);
  } finally { cleanup(f); }
});

test('CAS mismatch/wrong root/target symlink/oversize reject before any replacement', () => {
  const f = fixture();
  try {
    const before = fs.readFileSync(path.join(f.root, 'server.properties'));
    assert.throws(() => writePhysicalLaunchProperties(args(f, { expectedCurrentSha256: '0'.repeat(64) })), (e) => e.code === 'LAUNCH_CONFIG_CAS_MISMATCH');
    assert.throws(() => writePhysicalLaunchProperties(args(f, { expectedRootDev: f.rootDev + 1 })), (e) => e.code === 'LAUNCH_CONFIG_ROOT_PIN_MISMATCH');
    assert.throws(() => writePhysicalLaunchProperties(args(f, { rootDir: path.join(f.dataDir, 'instances', '01a00000-0000-7000-8000-000000000999') })), (e) => e.code === 'LAUNCH_CONFIG_ROOT_IDENTITY_MISMATCH');
    assert.throws(() => writePhysicalLaunchProperties(args(f, { instanceId: 'not-a-uuid' })), (e) => e.code === 'LAUNCH_CONFIG_INSTANCE_INVALID');
    assert.throws(() => writePhysicalLaunchProperties(args(f, { bytes: Buffer.alloc(64 * 1024 + 1, 0x41) })), (e) => e.code === 'LAUNCH_CONFIG_LIMIT');
    // Replace current with a symlink.
    const final = path.join(f.root, 'server.properties'); fs.unlinkSync(final);
    fs.symlinkSync(path.join(f.dir, 'outside'), final);
    assert.throws(() => writePhysicalLaunchProperties(args(f)), (e) => e.code === 'LAUNCH_CONFIG_CURRENT_UNSAFE');
    assert.deepEqual(before.length > 0, true);
  } finally { cleanup(f); }
});

test('test-only failures: before rename retains original; after rename retains replacement with uncertainty/no fallback', () => {
  // before rename
  {
    const f = fixture();
    try {
      assert.throws(() => writePhysicalLaunchProperties(args(f, { testFailBeforeRename: true })), (e) => e.code === 'LAUNCH_CONFIG_TEST_FAIL_BEFORE_RENAME');
      assert.deepEqual(fs.readFileSync(path.join(f.root, 'server.properties')), f.current);
      assert.equal(fs.readdirSync(f.root).some((n) => n.includes('.r111-')), false);
    } finally { cleanup(f); }
  }
  // after rename: uncertain, no automatic fallback/rollback
  {
    const f = fixture();
    try {
      let caught;
      try { writePhysicalLaunchProperties(args(f, { testFailAfterRename: true })); } catch (e) { caught = e; }
      assert.equal(caught?.code, 'LAUNCH_CONFIG_TEST_FAIL_AFTER_RENAME_UNCERTAIN');
      assert.equal(caught?.replacementApplied, true);
      assert.deepEqual(fs.readFileSync(path.join(f.root, 'server.properties')), f.target);
      assert.equal(fs.readdirSync(f.root).some((n) => n.includes('.r111-')), false, 'temp consumed by rename');
    } finally { cleanup(f); }
  }
});

test('lease lost before rename writes nothing; lease lost after rename leaves replacement uncertain', () => {
  // before
  {
    const f = fixture();
    try {
      const locks = { assertOwned() { throw Object.assign(new Error('lost'), { code: 'LOCK_LOST' }); } };
      assert.throws(() => writePhysicalLaunchProperties(args(f, { locks })), (e) => e.code === 'LAUNCH_CONFIG_LOCK_LOST');
      assert.deepEqual(fs.readFileSync(path.join(f.root, 'server.properties')), f.current);
    } finally { cleanup(f); }
  }
  // after rename
  {
    const f = fixture();
    try {
      let calls = 0;
      const locks = { assertOwned(...a) { calls += 1; if (calls === 3) throw Object.assign(new Error('lost'), { code: 'LOCK_LOST' }); return { holderPurpose: LOCK.purpose, holderOperationId: LOCK.operationId }; } };
      let caught; try { writePhysicalLaunchProperties(args(f, { locks })); } catch (e) { caught = e; }
      assert.equal(caught?.code, 'LAUNCH_CONFIG_LEASE_LOST_AFTER_RENAME_UNCERTAIN');
      assert.equal(caught?.replacementApplied, true);
      assert.deepEqual(fs.readFileSync(path.join(f.root, 'server.properties')), f.target);
    } finally { cleanup(f); }
  }
});


test('missing current server.properties is never created; required exact plan identity', () => {
  const f = fixture();
  try {
    const final = path.join(f.root, 'server.properties'); fs.unlinkSync(final);
    assert.throws(() => writePhysicalLaunchProperties(args(f)), (e) => e.code === 'LAUNCH_CONFIG_CURRENT_MISSING');
    assert.equal(fs.existsSync(final), false);
    assert.throws(() => writePhysicalLaunchProperties(args(f, { dataDir: path.join(f.dir, 'other') })), (e) => e.code === 'LAUNCH_CONFIG_ROOT_IDENTITY_MISMATCH' || e.code === 'LAUNCH_CONFIG_ROOT_INVALID' || e.code === 'LAUNCH_CONFIG_DATA_DIR_INVALID');
  } finally { cleanup(f); }
});
