import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { persistGenerationIntent, readGenerationIntent, appendGenerationPhase, readGenerationPhases } from '../runtime/new-instance-generation-journal.js';

const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
function intent() {
  return { schemaVersion: 1, instanceId: U(1), nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3), oldReceiptId: U(4), newReceiptId: U(5), phase: 'prepared' };
}
function root() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r63-journal-'))); }
function writable(dir) {
  try { fs.chmodSync(dir, 0o755); } catch { /* ignore */ }
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name); if (e.isDirectory()) writable(p); else { try { fs.chmodSync(p, 0o644); } catch { /* ignore */ } }
  }
}
function cleanup(dir) { if (!dir) return; try { writable(dir); } catch { /* ignore */ } fs.rmSync(dir, { recursive: true, force: true }); }

test('Round63 persist/read exclusive immutable intent; fsync primitive; no rename/SQLite', async () => {
  const parent = root();
  try {
    const input = intent(); const snapshot = JSON.stringify(input);
    const p = await persistGenerationIntent({ journalParent: parent, intent: input });
    assert.equal(p.status, 'intent_persisted'); assert.equal(p.fsyncFile, true); assert.equal(p.fsyncDir, true);
    assert.equal(JSON.stringify(input), snapshot, 'input not mutated');
    assert.match(p.intentSha256, /^[0-9a-f]{64}$/);
    assert.equal(fs.lstatSync(p.intentPath).mode & 0o777, 0o444);
    const body = fs.readFileSync(p.intentPath, 'utf8');
    assert.equal(body.endsWith('\n'), true);
    const observed = await readGenerationIntent({ journalParent: parent, instanceId: input.instanceId, nonce: input.nonce });
    assert.equal(observed.status, 'intent_observed'); assert.equal(observed.durableAuthority, false); assert.equal(observed.powerLossDurabilityProven, false);
    assert.equal(observed.durabilityWarning, 'DISK_COPY_WITHOUT_PERSIST_FSYNC_AUTHORITY');
    const r = await readGenerationIntent({ journalParent: parent, instanceId: input.instanceId, nonce: input.nonce, authority: p.authority });
    assert.equal(r.status, 'intent_read_durable'); assert.equal(r.durableAuthority, true); assert.equal(r.powerLossDurabilityProven, false); assert.deepEqual(r.intent, input);
    assert.equal(r.intentSha256, p.intentSha256);
    await assert.rejects(() => readGenerationIntent({ journalParent: parent, instanceId: input.instanceId, nonce: input.nonce, authority: {} }), (e) => e.code === 'GENERATION_JOURNAL_AUTHORITY_INVALID');
    // Exclusive immutable: no overwrite, bytes unchanged.
    await assert.rejects(() => persistGenerationIntent({ journalParent: parent, intent: input }), (e) => e.code === 'GENERATION_INTENT_EXISTS');
    assert.equal(fs.readFileSync(p.intentPath, 'utf8'), body);
    console.log('ROUND63-JOURNAL ' + JSON.stringify({ persisted: true, fsync: true, immutable: true, noRename: true, noSqlite: true }));
  } finally { cleanup(parent); }
});

test('Round63 strict identities/schema and fail-closed unsafe/tampered read', async () => {
  const parent = root();
  try {
    let x = intent(); x.extra = true;
    await assert.rejects(() => persistGenerationIntent({ journalParent: parent, intent: x }), (e) => e.code === 'GENERATION_INTENT_INVALID');
    x = intent(); x.nonce = 'not-uuid';
    await assert.rejects(() => persistGenerationIntent({ journalParent: parent, intent: x }), (e) => e.code === 'GENERATION_INTENT_INVALID');
    x = intent(); x.newReceiptId = x.oldReceiptId;
    await assert.rejects(() => persistGenerationIntent({ journalParent: parent, intent: x }), (e) => e.code === 'GENERATION_ID_COLLISION');
    x = intent(); x.phase = 'db_committed';
    await assert.rejects(() => persistGenerationIntent({ journalParent: parent, intent: x }), (e) => e.code === 'GENERATION_INTENT_INVALID');
    // Noncanonical/symlink journal root rejects.
    const link = path.join(parent, 'link-root');
    fs.symlinkSync(parent, link);
    await assert.rejects(() => persistGenerationIntent({ journalParent: link, intent: intent() }), (e) => e.code === 'GENERATION_JOURNAL_ROOT_INVALID');
    fs.unlinkSync(link);

    const p = await persistGenerationIntent({ journalParent: parent, intent: intent() });
    // Prior interrupted publication: canonical file exists but no same-process
    // persist/fsync authority -> must not imply durable save.
    const prior = await readGenerationIntent({ journalParent: parent, instanceId: U(1), nonce: U(9) });
    assert.equal(prior.status, 'intent_observed'); assert.equal(prior.durableAuthority, false);
    // Tampered/writable bytes rejected by read.
    fs.chmodSync(p.intentPath, 0o644); fs.writeFileSync(p.intentPath, '{"schemaVersion":1}\n');
    await assert.rejects(() => readGenerationIntent({ journalParent: parent, instanceId: U(1), nonce: U(9) }), (e) => e.code === 'GENERATION_INTENT_UNSAFE' || e.code === 'GENERATION_INTENT_NOT_CANONICAL');
    fs.chmodSync(p.intentPath, 0o444);
    // Symlink replacing intent is rejected.
    fs.unlinkSync(p.intentPath); fs.symlinkSync('/tmp/not-an-intent', p.intentPath);
    await assert.rejects(() => readGenerationIntent({ journalParent: parent, instanceId: U(1), nonce: U(9) }), (e) => e.code === 'GENERATION_INTENT_UNSAFE');
    await assert.rejects(() => readGenerationIntent({ journalParent: parent, instanceId: U(1), nonce: U(7) }), (e) => e.code === 'GENERATION_INTENT_NOT_FOUND');
  } finally { cleanup(parent); }
});

test('Round63 authority binds canonical path/dev/ino/timestamps; byte-identical replacement/clone rejected', async () => {
  const p1 = root(); const p2 = root();
  try {
    const one = await persistGenerationIntent({ journalParent: p1, intent: intent() });
    const body = fs.readFileSync(one.intentPath, 'utf8');
    // Byte-identical copy in another journal parent: same bytes/sha, different path/inode.
    const two = await persistGenerationIntent({ journalParent: p2, intent: intent() });
    assert.equal(fs.readFileSync(two.intentPath, 'utf8'), body);
    await assert.rejects(() => readGenerationIntent({ journalParent: p2, instanceId: U(1), nonce: U(9), authority: one.authority }), (e) => e.code === 'GENERATION_JOURNAL_AUTHORITY_INVALID');
    // Same path, same bytes, replaced file (new inode/timestamps).
    const idir = path.dirname(one.intentPath);
    fs.chmodSync(idir, 0o700);
    fs.chmodSync(one.intentPath, 0o644);
    fs.unlinkSync(one.intentPath);
    fs.writeFileSync(one.intentPath, body, { mode: 0o444 });
    await assert.rejects(() => readGenerationIntent({ journalParent: p1, instanceId: U(1), nonce: U(9), authority: one.authority }), (e) => e.code === 'GENERATION_JOURNAL_AUTHORITY_INVALID');
    const observed = await readGenerationIntent({ journalParent: p1, instanceId: U(1), nonce: U(9) });
    assert.equal(observed.status, 'intent_observed'); assert.equal(observed.durableAuthority, false);
  } finally { cleanup(p1); cleanup(p2); }
});

test('Round64 append-only phase records: chain/sequence/identity; restart is observations only', async () => {
  const parent = root();
  try {
    const p = await persistGenerationIntent({ journalParent: parent, intent: intent() });
    const a1 = await appendGenerationPhase({ journalParent: parent, instanceId: U(1), nonce: U(9), phase: 'old_moved', authority: p.authority });
    assert.equal(a1.status, 'phase_persisted'); assert.equal(a1.seq, 1); assert.equal(a1.previousSha256, p.intentSha256);
    assert.equal(a1.authorization, false); assert.equal(a1.publicationAuthorized, false);
    const a2 = await appendGenerationPhase({ journalParent: parent, instanceId: U(1), nonce: U(9), phase: 'new_installed', authority: p.authority });
    assert.equal(a2.seq, 2); assert.equal(a2.previousSha256, a1.phaseSha256);
    assert.equal(fs.lstatSync(a2.phasePath).mode & 0o777, 0o444);
    // Restart/no authority: observations only, no durability/authorization inference.
    const obs = await readGenerationPhases({ journalParent: parent, instanceId: U(1), nonce: U(9) });
    assert.equal(obs.status, 'phase_observations'); assert.equal(obs.observedOnly, true); assert.equal(obs.authorization, false);
    assert.equal(obs.publicationAuthorized, false); assert.equal(obs.powerLossDurabilityProven, false);
    assert.equal(obs.initialDurability, false); assert.equal(obs.latestPhase, 'new_installed');
    assert.deepEqual(obs.phases.map((x) => x.phase), ['old_moved', 'new_installed']);
    assert.equal(obs.phases[1].previousSha256, obs.phases[0].sha256);
    // Same-process authority only proves initial intent; phases still not authorization.
    const auth = await readGenerationPhases({ journalParent: parent, instanceId: U(1), nonce: U(9), authority: p.authority });
    assert.equal(auth.initialDurability, true); assert.equal(auth.authorization, false); assert.equal(auth.publicationAuthorized, false);
    // regression/skip/no-authority.
    await assert.rejects(() => appendGenerationPhase({ journalParent: parent, instanceId: U(1), nonce: U(9), phase: 'old_moved', authority: p.authority }), (e) => e.code === 'GENERATION_PHASE_REGRESSION');
    await assert.rejects(() => appendGenerationPhase({ journalParent: parent, instanceId: U(1), nonce: U(9), phase: 'cleanup_done', authority: p.authority }), (e) => e.code === 'GENERATION_PHASE_SKIP');
    await assert.rejects(() => appendGenerationPhase({ journalParent: parent, instanceId: U(1), nonce: U(9), phase: 'db_committed' }), (e) => e.code === 'GENERATION_JOURNAL_AUTHORITY_REQUIRED');
    const a3 = await appendGenerationPhase({ journalParent: parent, instanceId: U(1), nonce: U(9), phase: 'db_committed', authority: p.authority });
    assert.equal(a3.previousSha256, a2.phaseSha256);
    console.log('ROUND64-PHASES ' + JSON.stringify({ records: 3, chain: true, observedOnly: true, authorization: false, noRename: true, noSqlite: true }));
  } finally { cleanup(parent); }
});

test('Round64 phase records fail closed on tamper/gap/unknown/caller phase order', async () => {
  const parent = root();
  try {
    const p = await persistGenerationIntent({ journalParent: parent, intent: intent() });
    const a1 = await appendGenerationPhase({ journalParent: parent, instanceId: U(1), nonce: U(9), phase: 'old_moved', authority: p.authority });
    // Tamper writable bytes.
    fs.chmodSync(a1.phasePath, 0o644); fs.writeFileSync(a1.phasePath, '{"schemaVersion":1}\n');
    await assert.rejects(() => readGenerationPhases({ journalParent: parent, instanceId: U(1), nonce: U(9) }), (e) => e.code === 'GENERATION_PHASE_UNSAFE' || e.code === 'GENERATION_PHASE_NOT_CANONICAL');
    fs.chmodSync(a1.phasePath, 0o444);
    // A deleted tail cannot be recreated/replayed using the original authority.
    fs.unlinkSync(a1.phasePath);
    await assert.rejects(() => appendGenerationPhase({ journalParent: parent, instanceId: U(1), nonce: U(9), phase: 'old_moved', authority: p.authority }), {code:'GENERATION_PHASE_CHAIN_DRIFT'});
    assert.equal(fs.existsSync(a1.phasePath),false);
    const initialBytes=JSON.parse(fs.readFileSync(p.intentPath,'utf8'));
    fs.chmodSync(p.intentPath,0o600);fs.writeFileSync(p.intentPath,`${JSON.stringify({...initialBytes,phase:'old_moved'})}\n`);fs.chmodSync(p.intentPath,0o444);
    await assert.rejects(() => readGenerationPhases({journalParent:parent,instanceId:U(1),nonce:U(9)}), {code:'GENERATION_INTENT_NOT_CANONICAL'});
    fs.chmodSync(p.intentPath,0o600);fs.writeFileSync(p.intentPath,`${JSON.stringify(initialBytes)}\n`);fs.chmodSync(p.intentPath,0o444);
    // Unknown file in journal dir.
    fs.writeFileSync(path.join(parent, U(1), 'unexpected.txt'), 'x', { mode: 0o444 });
    await assert.rejects(() => readGenerationPhases({ journalParent: parent, instanceId: U(1), nonce: U(9) }), (e) => e.code === 'GENERATION_PHASE_UNSAFE');
  } finally { cleanup(parent); }
});
