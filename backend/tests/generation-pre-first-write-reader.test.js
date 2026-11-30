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
import { persistPreFirstWriteEvidence } from '../runtime/generation-pre-first-write-journal-writer.js';
import { readPreFirstWriteEvidence } from '../runtime/generation-pre-first-write-reader.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => x.repeat(64).slice(0, 64);
function temp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r80-reader-'))); }
function tree(root) { fs.mkdirSync(path.join(root, 'world'), { recursive: true }); fs.writeFileSync(path.join(root, 'world/level.dat'), 'LEVEL'); }
async function fixture() {
  const base = temp(); const oldRoot = path.join(base, 'old'); const candidateRoot = path.join(base, 'candidate'); const journalRoot = path.join(base, 'journal');
  fs.mkdirSync(oldRoot); fs.mkdirSync(candidateRoot); tree(oldRoot); tree(candidateRoot); fs.mkdirSync(journalRoot);
  const db = openDatabase(path.join(base, 'data/mc001.sqlite'), MIGRATIONS);
  const locks = new InstanceLocks({ db, ownerPid: process.pid, bootId: 'r80-parent' });
  const instanceId = U(1); const lock = await locks.acquire(instanceId, { purpose: 'core-write', operationId: 'r80-op' });
  const os = fs.lstatSync(oldRoot), cs = fs.lstatSync(candidateRoot);
  const plan = buildPreFirstWritePublicationPlan({
    instanceId,
    journal: { nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3), oldReceiptId: U(4), newReceiptId: U(5) },
    slots: {
      old: { generationId: U(2), receiptId: U(4), artifactSha256: SHA('a'), rootRealpath: oldRoot, dev: os.dev, ino: os.ino },
      candidate: { generationId: U(3), receiptId: U(5), artifactSha256: SHA('b'), rootRealpath: candidateRoot, dev: cs.dev, ino: cs.ino },
    },
    lock: { operationId: 'r80-op', purpose: 'core-write' },
  });
  const captured = await capturePreFirstWriteEvidence({ plan, locks, lockToken: lock.ownerToken, worldRelPath: 'world' });
  const persisted = persistPreFirstWriteEvidence({ journalRoot, plan, evidence: captured.evidence, locks, lockToken: lock.ownerToken });
  return { base, db, locks, lockToken: lock.ownerToken, plan, evidence: captured.evidence, journalRoot, final: persisted.finalPath, instanceId };
}
function cleanup(f) { try { f.db.close(); } catch { /* ignore */ } fs.rmSync(f.base, { recursive: true, force: true }); }

test('Round80 paired reader validates canonical evidence/intent and exact lease; non-authorizing', async () => {
  const f = await fixture();
  try {
    const out = readPreFirstWriteEvidence({ journalRoot: f.journalRoot, plan: f.plan, locks: f.locks, lockToken: f.lockToken });
    assert.equal(out.status, 'evidence_read'); assert.equal(out.reason, 'PAIRED_CANONICAL_EVIDENCE');
    assert.equal(out.evidence.instanceId, f.plan.instanceId); assert.equal(out.evidence.nonce, f.plan.journal.nonce);
    assert.equal(out.validation.status, 'pre_first_write_evidence_validated');
    assert.equal(out.authorization, false); assert.equal(out.publicationAuthorized, false); assert.equal(out.startAuthorized, false); assert.equal(out.noWrites, true);
    assert.equal(out.diagnostics.linked, false);
    console.log('ROUND80-READER ' + JSON.stringify({ paired: true, canonical: true, leaseBeforeAfter: true, nonAuthorizing: true }));
  } finally { cleanup(f); }
});

test('Round80 reader diagnostics only for corrupt/symlink/linked/crash leftovers; no recovery', async () => {
  {
    const f = await fixture();
    try {
      fs.chmodSync(f.final, 0o644); fs.writeFileSync(f.final, '{corrupt'); fs.chmodSync(f.final, 0o444);
      const out = readPreFirstWriteEvidence({ journalRoot: f.journalRoot, plan: f.plan, locks: f.locks, lockToken: f.lockToken });
      assert.equal(out.status, 'diagnostic'); assert.equal(out.reason, 'CORRUPT_JSON'); assert.equal(out.evidence, null);
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      fs.unlinkSync(f.final); fs.symlinkSync('/tmp/not-evidence', f.final);
      const out = readPreFirstWriteEvidence({ journalRoot: f.journalRoot, plan: f.plan, locks: f.locks, lockToken: f.lockToken });
      assert.equal(out.status, 'diagnostic'); assert.equal(out.reason, 'FINAL_SYMLINK');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      const alias = path.join(path.dirname(f.final), 'linked-alias');
      fs.linkSync(f.final, alias);
      const out = readPreFirstWriteEvidence({ journalRoot: f.journalRoot, plan: f.plan, locks: f.locks, lockToken: f.lockToken });
      assert.equal(out.status, 'diagnostic'); assert.equal(out.reason, 'FINAL_LINKED');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      const tmp = path.join(path.dirname(f.final), '.prewrite-tmp-crash.tmp'); fs.writeFileSync(tmp, 'leftover');
      const out = readPreFirstWriteEvidence({ journalRoot: f.journalRoot, plan: f.plan, locks: f.locks, lockToken: f.lockToken });
      assert.equal(out.status, 'evidence_read'); assert.equal(out.crashLeftover, true); assert.equal(out.diagnostics.temporaryFiles, 1);
      assert.equal(fs.existsSync(tmp), true, 'reader never recovers/cleans leftover');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      const wrapper = { assertOwned() { throw Object.assign(new Error('lost'), { code: 'LOCK_LOST' }); } };
      assert.throws(() => readPreFirstWriteEvidence({ journalRoot: f.journalRoot, plan: f.plan, locks: wrapper, lockToken: f.lockToken }), (e) => e.code === 'PREWRITE_READER_LOCK_LOST');
    } finally { cleanup(f); }
  }
});


test('Round80 reader binds plan lock operationId during both lease assertions', async () => {
  const f = await fixture();
  try {
    const wrapper = { assertOwned() { return { holderPurpose: 'core-write', holderOperationId: 'other-op' }; } };
    assert.throws(() => readPreFirstWriteEvidence({ journalRoot: f.journalRoot, plan: f.plan, locks: wrapper, lockToken: f.lockToken }), (e) => e.code === 'PREWRITE_READER_LOCK_BINDING_MISMATCH');
  } finally { cleanup(f); }
});


test('Round80 reader validates canonical plan before paths/locks; final swap after lease detected; EACCES typed', async () => {
  {
    const f = await fixture();
    try {
      const forged = JSON.parse(JSON.stringify(f.plan)); forged.slots.old.rootRealpath = '/data/old/../escape';
      let lockCalls = 0; const fakeLocks = { assertOwned() { lockCalls++; throw new Error('must not call'); } };
      assert.throws(() => readPreFirstWriteEvidence({ journalRoot: '/nonexistent-r80', plan: forged, locks: fakeLocks, lockToken: f.lockToken }), (e) => ['PREWRITE_SCHEMA_INVALID', 'PREWRITE_READER_PLAN_INVALID'].includes(e.code));
      assert.equal(lockCalls, 0, 'no lock/FS touch before plan validation');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      let calls = 0;
      const wrapper = { assertOwned(...args) {
        const details = f.locks.assertOwned(...args); calls += 1;
        if (calls === 2) {
          const body = fs.readFileSync(f.final); const dir = path.dirname(f.final);
          fs.chmodSync(dir, 0o700); fs.unlinkSync(f.final); fs.writeFileSync(f.final, body, { mode: 0o444 }); fs.chmodSync(dir, 0o700);
        }
        return details;
      } };
      const out = readPreFirstWriteEvidence({ journalRoot: f.journalRoot, plan: f.plan, locks: wrapper, lockToken: f.lockToken });
      assert.equal(out.status, 'diagnostic'); assert.equal(out.reason, 'READ_CHANGED_AFTER_LEASE');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      const orig = fs.lstatSync; fs.lstatSync = (p, ...rest) => { if (String(p) === f.final) { const e = new Error('denied'); e.code = 'EACCES'; throw e; } return orig(p, ...rest); };
      try {
        const out = readPreFirstWriteEvidence({ journalRoot: f.journalRoot, plan: f.plan, locks: f.locks, lockToken: f.lockToken });
        assert.equal(out.status, 'diagnostic'); assert.equal(out.reason, 'FINAL_ACCESS_DENIED');
      } finally { fs.lstatSync = orig; }
    } finally { cleanup(f); }
  }
});
