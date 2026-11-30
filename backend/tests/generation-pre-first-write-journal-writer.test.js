import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { openDatabase } from '../db/database.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { buildPreFirstWritePublicationPlan } from '../runtime/generation-pre-first-write-evidence.js';
import { capturePreFirstWriteEvidence } from '../runtime/generation-pre-first-write-capture.js';
import { persistPreFirstWriteEvidence } from '../runtime/generation-pre-first-write-journal-writer.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => x.repeat(64).slice(0, 64);
function temp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r78-writer-'))); }
function tree(root) {
  fs.mkdirSync(path.join(root, 'world/region'), { recursive: true });
  fs.writeFileSync(path.join(root, 'world/level.dat'), 'LEVEL');
  fs.writeFileSync(path.join(root, 'world/region/r.0.0.mca'), 'REGION');
}
async function fixture() {
  const base = temp(); const oldRoot = path.join(base, 'old'); const candidateRoot = path.join(base, 'candidate'); const journalRoot = path.join(base, 'journal');
  fs.mkdirSync(oldRoot); fs.mkdirSync(candidateRoot); tree(oldRoot); tree(candidateRoot); fs.mkdirSync(journalRoot);
  const db = openDatabase(path.join(base, 'data/mc001.sqlite'), MIGRATIONS);
  const locks = new InstanceLocks({ db, ownerPid: process.pid, bootId: 'r78-parent' });
  const instanceId = U(1); const lock = await locks.acquire(instanceId, { purpose: 'core-write', operationId: 'r78-op' });
  const os = fs.lstatSync(oldRoot), cs = fs.lstatSync(candidateRoot);
  const plan = buildPreFirstWritePublicationPlan({
    instanceId,
    journal: { nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3), oldReceiptId: U(4), newReceiptId: U(5) },
    slots: {
      old: { generationId: U(2), receiptId: U(4), artifactSha256: SHA('a'), rootRealpath: oldRoot, dev: os.dev, ino: os.ino },
      candidate: { generationId: U(3), receiptId: U(5), artifactSha256: SHA('b'), rootRealpath: candidateRoot, dev: cs.dev, ino: cs.ino },
    },
    lock: { operationId: 'r78-op', purpose: 'core-write' },
  });
  const captured = await capturePreFirstWriteEvidence({ plan, locks, lockToken: lock.ownerToken, worldRelPath: 'world' });
  return { base, db, locks, lockToken: lock.ownerToken, plan, evidence: captured.evidence, journalRoot, instanceId };
}
function cleanup(f) { try { f.db.close(); } catch { /* ignore */ } fs.rmSync(f.base, { recursive: true, force: true }); }

test('Round78 writer: canonical bounded immutable evidence, O_EXCL/link no-clobber, fsync, lease before/after', async () => {
  const f = await fixture();
  try {
    const out = persistPreFirstWriteEvidence({ journalRoot: f.journalRoot, plan: f.plan, evidence: f.evidence, locks: f.locks, lockToken: f.lockToken });
    assert.equal(out.status, 'persisted'); assert.equal(out.replaced, false); assert.equal(out.authorization, false); assert.equal(out.publicationAuthorized, false); assert.equal(out.startAuthorized, false);
    assert.equal(fs.lstatSync(out.finalPath).mode & 0o777, 0o444);
    const bytes = fs.readFileSync(out.finalPath, 'utf8'); assert.equal(bytes.endsWith('\n'), true);
    assert.equal(out.evidenceSha256, createHash('sha256').update(bytes).digest('hex'));
    const st = fs.lstatSync(out.finalPath); const mtime = st.mtimeMs;
    const again = persistPreFirstWriteEvidence({ journalRoot: f.journalRoot, plan: f.plan, evidence: f.evidence, locks: f.locks, lockToken: f.lockToken });
    assert.equal(again.status, 'already_persisted'); assert.equal(again.replaced, false);
    assert.equal(fs.lstatSync(out.finalPath).mtimeMs, mtime, 'never replaced');
    f.locks.assertOwned(f.instanceId, f.lockToken, { purpose: 'core-write' });
    console.log('ROUND78-WRITER ' + JSON.stringify({ persisted: true, canonical: true, immutable: true, noReplace: true, leaseBeforeAfter: true, authorization: false }));
  } finally { cleanup(f); }
});

test('Round78 writer distinguishes crash leftovers/corrupt final and refuses replace; lease loss before write', async () => {
  {
    const f = await fixture();
    try {
      const instanceDir = path.join(f.journalRoot, f.instanceId);
      fs.mkdirSync(instanceDir, { recursive: true });
      fs.writeFileSync(path.join(instanceDir, '.prewrite-tmp-crash.tmp'), 'leftover');
      assert.throws(() => persistPreFirstWriteEvidence({ journalRoot: f.journalRoot, plan: f.plan, evidence: f.evidence, locks: f.locks, lockToken: f.lockToken }), (e) => e.code === 'PREWRITE_WRITER_CRASH_LEFTOVER');
      assert.equal(fs.existsSync(path.join(instanceDir, `${f.plan.journal.nonce}.pre-first-write.json`)), false);
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      const out = persistPreFirstWriteEvidence({ journalRoot: f.journalRoot, plan: f.plan, evidence: f.evidence, locks: f.locks, lockToken: f.lockToken });
      fs.chmodSync(out.finalPath, 0o644); fs.writeFileSync(out.finalPath, 'corrupt');
      assert.throws(() => persistPreFirstWriteEvidence({ journalRoot: f.journalRoot, plan: f.plan, evidence: f.evidence, locks: f.locks, lockToken: f.lockToken }), (e) => e.code === 'PREWRITE_WRITER_CORRUPT' || e.code === 'PREWRITE_WRITER_METADATA_FAILED');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      let calls = 0;
      const wrapper = { assertOwned(...args) { calls++; if (calls > 1) throw Object.assign(new Error('lost'), { code: 'LOCK_LOST' }); return f.locks.assertOwned(...args); } };
      assert.throws(() => persistPreFirstWriteEvidence({ journalRoot: f.journalRoot, plan: f.plan, evidence: f.evidence, locks: wrapper, lockToken: f.lockToken }), (e) => e.code === 'PREWRITE_WRITER_LOCK_LOST');
      const final = path.join(f.journalRoot, f.instanceId, `${f.plan.journal.nonce}.pre-first-write.json`);
      assert.equal(fs.existsSync(final), true, 'durable final retained after post-write lease loss');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      let calls = 0;
      const wrapper = { assertOwned(...args) { calls++; if (calls === 1) throw Object.assign(new Error('lost'), { code: 'LOCK_LOST' }); return f.locks.assertOwned(...args); } };
      assert.throws(() => persistPreFirstWriteEvidence({ journalRoot: f.journalRoot, plan: f.plan, evidence: f.evidence, locks: wrapper, lockToken: f.lockToken }), (e) => e.code === 'PREWRITE_WRITER_LOCK_LOST');
      assert.equal(fs.existsSync(path.join(f.journalRoot, f.instanceId)), false, 'no instance dir created before lease');
    } finally { cleanup(f); }
  }
});


test('Round78 writer typed EEXIST/ENOENT-only absence; pre-lease no mkdir', async () => {
  {
    const f = await fixture();
    try {
      const orig = fs.linkSync; fs.linkSync = () => { const e = new Error('exists'); e.code = 'EEXIST'; throw e; };
      try {
        assert.throws(() => persistPreFirstWriteEvidence({ journalRoot: f.journalRoot, plan: f.plan, evidence: f.evidence, locks: f.locks, lockToken: f.lockToken }), (e) => e.code === 'PREWRITE_WRITER_FINAL_EXISTS');
      } finally { fs.linkSync = orig; }
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      const final = path.join(f.journalRoot, f.instanceId, `${f.plan.journal.nonce}.pre-first-write.json`);
      const orig = fs.lstatSync;
      fs.lstatSync = (p, ...rest) => { if (String(p) === final) { const e = new Error('denied'); e.code = 'EACCES'; throw e; } return orig(p, ...rest); };
      try {
        assert.throws(() => persistPreFirstWriteEvidence({ journalRoot: f.journalRoot, plan: f.plan, evidence: f.evidence, locks: f.locks, lockToken: f.lockToken }), (e) => e.code === 'PREWRITE_WRITER_UNAVAILABLE');
      } finally { fs.lstatSync = orig; }
    } finally { cleanup(f); }
  }
});


test('Round78 writer binds plan lock operationId during both lease assertions', async () => {
  const f = await fixture();
  try {
    const wrapper = { assertOwned() { return { holderPurpose: 'core-write', holderOperationId: 'other-op' }; } };
    assert.throws(() => persistPreFirstWriteEvidence({ journalRoot: f.journalRoot, plan: f.plan, evidence: f.evidence, locks: wrapper, lockToken: f.lockToken }), (e) => e.code === 'PREWRITE_WRITER_LOCK_BINDING_MISMATCH');
    assert.equal(fs.existsSync(path.join(f.journalRoot, f.instanceId)), false);
  } finally { cleanup(f); }
});
