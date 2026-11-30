import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { buildPreFirstWritePublicationPlan } from '../runtime/generation-pre-first-write-evidence.js';
import { capturePreFirstWriteEvidence } from '../runtime/generation-pre-first-write-capture.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => x.repeat(64).slice(0, 64);
function temp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r77-fs-'))); }
function tree(root) {
  fs.mkdirSync(path.join(root, 'world', 'region'), { recursive: true });
  fs.writeFileSync(path.join(root, 'world/level.dat'), 'LEVEL');
  fs.writeFileSync(path.join(root, 'world/region/r.0.0.mca'), 'REGION');
}
function setup() {
  const base = temp(); const oldRoot = path.join(base, 'old'); const candidateRoot = path.join(base, 'candidate');
  fs.mkdirSync(oldRoot); fs.mkdirSync(candidateRoot); tree(oldRoot); tree(candidateRoot);
  const oldStat = fs.lstatSync(oldRoot), candStat = fs.lstatSync(candidateRoot);
  const db = openDatabase(path.join(base, 'data/mc001.sqlite'), MIGRATIONS);
  const locks = new InstanceLocks({ db, ownerPid: process.pid, bootId: 'r77-parent' });
  const instanceId = U(1);
  const lock = locks.acquire(instanceId, { purpose: 'core-write', operationId: 'r77-op' });
  return { base, oldRoot, candidateRoot, oldStat, candStat, db, locks, instanceId, lock };
}
async function planFor(s) {
  const lock = await s.lock;
  return {
    lockHandle: lock,
    plan: buildPreFirstWritePublicationPlan({
      instanceId: s.instanceId,
      journal: { nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3), oldReceiptId: U(4), newReceiptId: U(5) },
      slots: {
        old: { generationId: U(2), receiptId: U(4), artifactSha256: SHA('a'), rootRealpath: s.oldRoot, dev: s.oldStat.dev, ino: s.oldStat.ino },
        candidate: { generationId: U(3), receiptId: U(5), artifactSha256: SHA('b'), rootRealpath: s.candidateRoot, dev: s.candStat.dev, ino: s.candStat.ino },
      },
      lock: { operationId: 'r77-op', purpose: 'core-write' },
    }),
  };
}

test('Round77 real-FS capture derives lastWorld identity/content from old tree; exact lease before/after; no writes', async () => {
  const s = setup();
  try {
    const { plan, lockHandle } = await planFor(s);
    const oldWorldStat = fs.lstatSync(path.join(s.oldRoot, 'world'));
    const before = { level: fs.lstatSync(path.join(s.oldRoot, 'world/level.dat')).mtimeMs, old: s.oldStat.mtimeMs };
    const out = await capturePreFirstWriteEvidence({ plan, locks: s.locks, lockToken: lockHandle.ownerToken, worldRelPath: 'world' });
    assert.equal(out.status, 'pre_first_write_evidence_captured');
    assert.equal(out.evidence.lastWorld.ino, oldWorldStat.ino, 'world inode derived from actual FS, not caller');
    assert.equal(out.evidence.lastWorld.rootRealpath, path.join(s.oldRoot, 'world'));
    assert.equal(out.evidence.lastWorld.dev, s.oldStat.dev);
    assert.deepEqual(out.evidence.lastWorld.files.map((f) => f.rel), ['level.dat', 'region/r.0.0.mca']);
    assert.equal(out.validation.authorization, false); assert.equal(out.validation.publicationAuthorized, false); assert.equal(out.validation.startAuthorized, false);
    assert.equal(out.evidence.retainedOld.identityOnly, true, 'retainedOld is identity-only, not off-world content proof');
    assert.equal(fs.lstatSync(path.join(s.oldRoot, 'world/level.dat')).mtimeMs, before.level);
    assert.equal(fs.lstatSync(s.oldRoot).mtimeMs, before.old);
    assert.equal(s.locks.assertOwned(s.instanceId, lockHandle.ownerToken, { purpose: 'core-write' }).holderPurpose, 'core-write');
    console.log('ROUND77-CAPTURE ' + JSON.stringify({ sourceDerived: true, worldIno: out.evidence.lastWorld.ino, files: out.evidence.lastWorld.files.length, leaseBeforeAfter: true, nonAuthorizing: true }));
  } finally { s.db.close(); fs.rmSync(s.base, { recursive: true, force: true }); }
});

test('Round77 capture rejects world mismatch/symlink/hardlink/lock loss/root identity mismatch', async () => {
  {
    const s = setup();
    try {
      const { plan, lockHandle } = await planFor(s);
      fs.writeFileSync(path.join(s.candidateRoot, 'world/level.dat'), 'DIFFERENT');
      await assert.rejects(() => capturePreFirstWriteEvidence({ plan, locks: s.locks, lockToken: lockHandle.ownerToken, worldRelPath: 'world' }), (e) => e.code === 'PREWRITE_CAPTURE_WORLD_MISMATCH');
    } finally { s.db.close(); fs.rmSync(s.base, { recursive: true, force: true }); }
  }
  {
    const s = setup();
    try {
      const { plan, lockHandle } = await planFor(s);
      fs.symlinkSync(path.join(s.oldRoot, 'world/level.dat'), path.join(s.oldRoot, 'world/link.dat'));
      await assert.rejects(() => capturePreFirstWriteEvidence({ plan, locks: s.locks, lockToken: lockHandle.ownerToken, worldRelPath: 'world' }), (e) => e.code === 'PREWRITE_CAPTURE_WORLD_UNSAFE');
    } finally { s.db.close(); fs.rmSync(s.base, { recursive: true, force: true }); }
  }
  {
    const s = setup();
    try {
      const { plan, lockHandle } = await planFor(s);
      fs.linkSync(path.join(s.oldRoot, 'world/level.dat'), path.join(s.oldRoot, 'world/hard.dat'));
      await assert.rejects(() => capturePreFirstWriteEvidence({ plan, locks: s.locks, lockToken: lockHandle.ownerToken, worldRelPath: 'world' }), (e) => e.code === 'PREWRITE_CAPTURE_WORLD_UNSAFE');
    } finally { s.db.close(); fs.rmSync(s.base, { recursive: true, force: true }); }
  }
  {
    const s = setup();
    try {
      const { plan, lockHandle } = await planFor(s);
      let calls = 0;
      const wrapper = { assertOwned(...args) {
        calls += 1;
        if (calls === 1) return s.locks.assertOwned(...args);
        s.db.prepare('DELETE FROM instance_operation_lock WHERE instance_id=? AND owner_token=?').run(s.instanceId, lockHandle.ownerToken);
        return s.locks.assertOwned(...args);
      } };
      await assert.rejects(() => capturePreFirstWriteEvidence({ plan, locks: wrapper, lockToken: lockHandle.ownerToken, worldRelPath: 'world' }), (e) => e.code === 'PREWRITE_CAPTURE_LOCK_LOST');
    } finally { s.db.close(); fs.rmSync(s.base, { recursive: true, force: true }); }
  }
  {
    const s = setup();
    try {
      const { plan, lockHandle } = await planFor(s);
      const forged = JSON.parse(JSON.stringify(plan)); forged.slots.old.dev = 999;
      await assert.rejects(() => capturePreFirstWriteEvidence({ plan: forged, locks: s.locks, lockToken: lockHandle.ownerToken, worldRelPath: 'world' }), (e) => ['PREWRITE_CAPTURE_SCHEMA', 'PREWRITE_CAPTURE_ROOT_IDENTITY_MISMATCH', 'PREWRITE_ROOT_OVERLAP'].includes(e.code));
    } finally { s.db.close(); fs.rmSync(s.base, { recursive: true, force: true }); }
  }
});


test('Round77 capture typed world errors/bounds; retainedOld identity only', async () => {
  {
    const s = setup();
    try {
      const { plan, lockHandle } = await planFor(s);
      fs.rmSync(path.join(s.oldRoot, 'world'), { recursive: true, force: true });
      await assert.rejects(() => capturePreFirstWriteEvidence({ plan, locks: s.locks, lockToken: lockHandle.ownerToken, worldRelPath: 'world' }), (e) => e.code === 'PREWRITE_CAPTURE_WORLD_UNSAFE');
    } finally { s.db.close(); fs.rmSync(s.base, { recursive: true, force: true }); }
  }
  {
    const s = setup();
    try {
      const { plan, lockHandle } = await planFor(s);
      fs.rmSync(path.join(s.candidateRoot, 'world'), { recursive: true, force: true });
      fs.symlinkSync(path.join(s.oldRoot, 'world'), path.join(s.candidateRoot, 'world'));
      await assert.rejects(() => capturePreFirstWriteEvidence({ plan, locks: s.locks, lockToken: lockHandle.ownerToken, worldRelPath: 'world' }), (e) => e.code === 'PREWRITE_CAPTURE_WORLD_UNSAFE');
    } finally { s.db.close(); fs.rmSync(s.base, { recursive: true, force: true }); }
  }
  {
    const s = setup();
    try {
      const { plan, lockHandle } = await planFor(s);
      await assert.rejects(() => capturePreFirstWriteEvidence({ plan, locks: s.locks, lockToken: lockHandle.ownerToken, worldRelPath: `world/${'a'.repeat(1024)}` }), (e) => e.code === 'PREWRITE_CAPTURE_LIMIT');
    } finally { s.db.close(); fs.rmSync(s.base, { recursive: true, force: true }); }
  }
});


test('Round77 capture binds exact holderOperationId/purpose in both lease assertions', async () => {
  const s = setup();
  try {
    const { plan, lockHandle } = await planFor(s);
    const wrapper = { assertOwned() { return { holderPurpose: 'core-write', holderOperationId: 'other-op' }; } };
    await assert.rejects(() => capturePreFirstWriteEvidence({ plan, locks: wrapper, lockToken: lockHandle.ownerToken, worldRelPath: 'world' }), (e) => e.code === 'PREWRITE_CAPTURE_LOCK_BINDING_MISMATCH');
  } finally { s.db.close(); fs.rmSync(s.base, { recursive: true, force: true }); }
});
