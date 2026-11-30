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
import { persistGenerationIntent, readGenerationPhases } from '../runtime/new-instance-generation-journal.js';
import { evaluateGenerationStartupGate } from '../runtime/generation-startup-gate.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => x.repeat(64).slice(0, 64);
function temp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r82-anc-'))); }
async function fixture() {
  const base = temp(); const oldRoot = path.join(base, 'old'); const candidateRoot = path.join(base, 'candidate'); const journalRoot = path.join(base, 'journal');
  fs.mkdirSync(oldRoot); fs.mkdirSync(candidateRoot); fs.mkdirSync(path.join(oldRoot, 'world')); fs.mkdirSync(path.join(candidateRoot, 'world')); fs.mkdirSync(journalRoot);
  fs.writeFileSync(path.join(oldRoot, 'world/level.dat'), 'LEVEL'); fs.writeFileSync(path.join(candidateRoot, 'world/level.dat'), 'LEVEL');
  const db = openDatabase(path.join(base, 'data/mc001.sqlite'), MIGRATIONS);
  const locks = new InstanceLocks({ db, ownerPid: process.pid, bootId: 'r82-parent' });
  const instanceId = U(1); const lock = await locks.acquire(instanceId, { purpose: 'core-write', operationId: 'r82-op' });
  const os = fs.lstatSync(oldRoot), cs = fs.lstatSync(candidateRoot);
  const plan = buildPreFirstWritePublicationPlan({
    instanceId,
    journal: { nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3), oldReceiptId: U(4), newReceiptId: U(5) },
    slots: {
      old: { generationId: U(2), receiptId: U(4), artifactSha256: SHA('a'), rootRealpath: oldRoot, dev: os.dev, ino: os.ino },
      candidate: { generationId: U(3), receiptId: U(5), artifactSha256: SHA('b'), rootRealpath: candidateRoot, dev: cs.dev, ino: cs.ino },
    },
    lock: { operationId: 'r82-op', purpose: 'core-write' },
  });
  const captured = await capturePreFirstWriteEvidence({ plan, locks, lockToken: lock.ownerToken, worldRelPath: 'world' });
  const persisted = persistPreFirstWriteEvidence({ journalRoot, plan, evidence: captured.evidence, locks, lockToken: lock.ownerToken });
  return { base, db, locks, lockToken: lock.ownerToken, instanceId, plan, journalRoot, final: persisted.finalPath };
}
function cleanup(f) { try { f.db.close(); } catch { /* ignore */ } fs.rmSync(f.base, { recursive: true, force: true }); }

test('Round82 startup discovery recognizes exact ancillary evidence without treating as intent; combined capture/writer/read/gate', async () => {
  const f = await fixture();
  try {
    const read = readPreFirstWriteEvidence({ journalRoot: f.journalRoot, plan: f.plan, locks: f.locks, lockToken: f.lockToken });
    assert.equal(read.status, 'evidence_read');
    let gate = await evaluateGenerationStartupGate({ db: f.db, instanceId: f.instanceId, journalRoot: f.journalRoot });
    assert.equal(gate.status, 'blocked'); assert.equal(gate.reason, 'EVIDENCE_WITHOUT_INTENT');
    // Add the real intent in the same directory; evidence is not intent and phases still parse.
    const p = await persistGenerationIntent({ journalParent: f.journalRoot, intent: { schemaVersion: 1, instanceId: f.plan.instanceId, nonce: f.plan.journal.nonce, oldGenerationId: f.plan.journal.oldGenerationId, newGenerationId: f.plan.journal.newGenerationId, oldReceiptId: f.plan.journal.oldReceiptId, newReceiptId: f.plan.journal.newReceiptId, phase: 'prepared' } });
    const phases = await readGenerationPhases({ journalParent: f.journalRoot, instanceId: f.plan.instanceId, nonce: f.plan.journal.nonce, authority: p.authority });
    assert.equal(phases.latestPhase, 'prepared');
    gate = await evaluateGenerationStartupGate({ db: f.db, instanceId: f.instanceId, journalRoot: f.journalRoot });
    assert.equal(gate.status, 'blocked'); assert.equal(gate.reason, 'PENDING_NO_DB_MIGRATION');
    assert.equal(gate.authorization, false); assert.equal(gate.publicationAuthorized, false);
    // Unexpected ancillary name remains unsafe, not ignored.
    fs.writeFileSync(path.join(f.journalRoot, f.instanceId, `${f.plan.journal.nonce}.other.json`), '{}', { mode: 0o444 });
    gate = await evaluateGenerationStartupGate({ db: f.db, instanceId: f.instanceId, journalRoot: f.journalRoot });
    assert.equal(gate.status, 'blocked'); assert.equal(gate.reason, 'GENERATION_GATE_UNSAFE');
    console.log('ROUND82-ANCILLARY ' + JSON.stringify({ evidenceOnly: 'EVIDENCE_WITHOUT_INTENT', intentPlusEvidence: 'PENDING_NO_DB_MIGRATION', phasesRead: true, authorization: false }));
  } finally { cleanup(f); }
});
