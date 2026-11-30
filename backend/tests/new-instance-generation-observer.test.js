import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { observeGenerationFilesystem } from '../runtime/new-instance-generation-observer.js';
import { classifyGenerationSwitch } from '../runtime/new-instance-generation-protocol.js';

const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const digest = (files) => createHash('sha256').update(JSON.stringify({ schemaVersion: 1, files })).digest('hex');
function makeGen(parent, name, content) {
  const dir = path.join(parent, name); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'level.dat'), content);
  const st = fs.lstatSync(dir);
  const files = [{ rel: 'level.dat', size: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex') }];
  return { dir, identity: { dev: st.dev, ino: st.ino }, files, contentDigest: digest(files) };
}
function witness(gen, id) { return { generationId: id, dev: gen.identity.dev, ino: gen.identity.ino, files: gen.files, contentDigest: gen.contentDigest }; }
function base() {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r65-obs-')));
  return { parent, root: path.join(parent, 'current'), oldgen: path.join(parent, 'old-1'), stage: path.join(parent, 'stage') };
}
function cleanup(parent) { fs.rmSync(parent, { recursive: true, force: true }); }

test('Round65 observer: exact witness old/new identity/content; projection/no writes', async () => {
  const b = base();
  try {
    const old = makeGen(b.parent, 'old-src', 'OLD');
    const nw = makeGen(b.parent, 'new-src', 'NEW');
    // old_intact: root=old, stage=new, oldgen absent.
    fs.renameSync(old.dir, b.root); fs.renameSync(nw.dir, b.stage);
    const oldId = fs.lstatSync(b.root), newId = fs.lstatSync(b.stage);
    const w = { old: { generationId: U(2), dev: oldId.dev, ino: oldId.ino, files: old.files, contentDigest: old.contentDigest }, new: { generationId: U(3), dev: newId.dev, ino: newId.ino, files: nw.files, contentDigest: nw.contentDigest } };
    const intent = { instanceId: U(1), nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3) };
    const before = { root: fs.lstatSync(b.root).mtimeMs, stage: fs.lstatSync(b.stage).mtimeMs };
    const out = await observeGenerationFilesystem({ instanceRoot: b.root, oldGenerationRoot: b.oldgen, stagingRoot: b.stage, intent, witness: w });
    assert.equal(out.observed.fs, 'old_intact'); assert.equal(out.status, 'generation_fs_observed');
    assert.equal(out.observed.oldRootPresent, true); assert.equal(out.observed.oldGenerationPresent, false); assert.equal(out.observed.newRootPresent, false); assert.equal(out.observed.stagingPresent, true);
    assert.equal(Object.isFrozen(out.observed), true); assert.equal(Object.isFrozen(out.witnessMatches), true);
    assert.equal(out.authorization, false); assert.equal(out.publicationAuthorized, false); assert.equal(out.noWrites, true); assert.equal(out.moveSupported, false);
    assert.equal(out.identities.root.ino, oldId.ino); assert.equal(out.identities.stage.ino, newId.ino);
    assert.equal(fs.lstatSync(b.root).mtimeMs, before.root); assert.equal(fs.lstatSync(b.stage).mtimeMs, before.stage);
    console.log('ROUND65-OBSERVER ' + JSON.stringify({ projection: out.observed.fs, witnessed: true, noWrites: true, noNewInstanceBinding: true }));
  } finally { cleanup(b.parent); }
});

test('Round65 observer: old_moved/new_installed/new-only projections; absent witness => unknown', async () => {
  async function setupCase(kind) {
    const b = base();
    const old = makeGen(b.parent, 'old-src', `OLD-${kind}`); const nw = makeGen(b.parent, 'new-src', `NEW-${kind}`);
    const oldSt = fs.lstatSync(old.dir), newSt = fs.lstatSync(nw.dir);
    const w = { old: witness(old, U(2)), new: witness(nw, U(3)) };
    w.old.dev = oldSt.dev; w.old.ino = oldSt.ino; w.new.dev = newSt.dev; w.new.ino = newSt.ino;
    const intent = { instanceId: U(1), nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3) };
    if (kind === 'old_moved') { fs.renameSync(old.dir, b.oldgen); fs.renameSync(nw.dir, b.stage); }
    if (kind === 'new_installed') { fs.renameSync(nw.dir, b.root); fs.renameSync(old.dir, b.oldgen); }
    if (kind === 'new_only') { fs.renameSync(nw.dir, b.root); fs.rmSync(old.dir, { recursive: true, force: true }); }
    return { b, w, intent };
  }
  for (const kind of ['old_moved', 'new_installed', 'new_only']) {
    const { b, w, intent } = await setupCase(kind);
    try {
      const out = await observeGenerationFilesystem({ instanceRoot: b.root, oldGenerationRoot: b.oldgen, stagingRoot: b.stage, intent, witness: w });
      const expected = kind === 'new_only' ? 'new_only_after_cleanup' : kind;
      assert.equal(out.observed.fs, expected); assert.equal(out.noWrites, true);
    } finally { cleanup(b.parent); }
  }
});

test('Round65 observer: witness guards/no newInstanceId binding; symlink/overlap reject', async () => {
  const b = base();
  try {
    fs.mkdirSync(b.root); fs.writeFileSync(path.join(b.root, 'level.dat'), 'OLD');
    fs.mkdirSync(b.stage); fs.writeFileSync(path.join(b.stage, 'level.dat'), 'NEW');
    const oldSt = fs.lstatSync(b.root), newSt = fs.lstatSync(b.stage);
    const files = (t) => [{ rel: 'level.dat', size: t.length, sha256: createHash('sha256').update(t).digest('hex') }];
    const w = { old: { generationId: U(2), dev: oldSt.dev, ino: oldSt.ino, files: files('OLD'), contentDigest: digest(files('OLD')) }, new: { generationId: U(3), dev: newSt.dev, ino: newSt.ino, files: files('NEW'), contentDigest: digest(files('NEW')) } };
    const intent = { instanceId: U(1), nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3) };
    await assert.rejects(() => observeGenerationFilesystem({ instanceRoot: b.root, oldGenerationRoot: b.oldgen, stagingRoot: b.stage, intent }), (e) => e.code === 'GENERATION_OBSERVER_WITNESS_REQUIRED');
    await assert.rejects(() => observeGenerationFilesystem({ instanceRoot: b.root, oldGenerationRoot: b.oldgen, stagingRoot: b.stage, intent: { ...intent, oldGenerationId: U(8) }, witness: w }), (e) => e.code === 'GENERATION_OBSERVER_IDENTITY_MISMATCH');
    // Wrong content witness => unknown, not inferred.
    const other = files('OTHER');
    const bad = { ...w, old: { ...w.old, files: other, contentDigest: digest(other) } };
    const out = await observeGenerationFilesystem({ instanceRoot: b.root, oldGenerationRoot: b.oldgen, stagingRoot: b.stage, intent, witness: bad });
    assert.equal(out.observed.fs, 'unknown'); assert.equal(out.witnessState, 'NO_WITNESSED_IDENTITY_CONTENT'); assert.equal(out.noWrites, true);
    // Symlink stage / parent-child overlap.
    fs.rmSync(b.stage, { recursive: true, force: true }); fs.symlinkSync(b.root, b.stage);
    await assert.rejects(() => observeGenerationFilesystem({ instanceRoot: b.root, oldGenerationRoot: b.oldgen, stagingRoot: b.stage, intent, witness: w }), (e) => e.code === 'GENERATION_OBSERVER_UNSAFE');
    await assert.rejects(() => observeGenerationFilesystem({ instanceRoot: b.root, oldGenerationRoot: path.join(b.root, 'nested'), stagingRoot: b.oldgen, intent, witness: w }), (e) => e.code === 'GENERATION_OBSERVER_PATH_INVALID');
  } finally { cleanup(b.parent); }
});


test('Round65 projection feeds classifier: old_intact abort; new-only+DB committed finalize; DB facts distinguished', async () => {
  const b = base();
  try {
    const old = makeGen(b.parent, 'old-src', 'OLD'); const nw = makeGen(b.parent, 'new-src', 'NEW');
    fs.renameSync(old.dir, b.root); fs.renameSync(nw.dir, b.stage);
    const oldSt = fs.lstatSync(b.root), newSt = fs.lstatSync(b.stage);
    const w = { old: { generationId: U(2), dev: oldSt.dev, ino: oldSt.ino, files: old.files, contentDigest: old.contentDigest }, new: { generationId: U(3), dev: newSt.dev, ino: newSt.ino, files: nw.files, contentDigest: nw.contentDigest } };
    const intent = { instanceId: U(1), nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3) };
    const out = await observeGenerationFilesystem({ instanceRoot: b.root, oldGenerationRoot: b.oldgen, stagingRoot: b.stage, intent, witness: w });
    const baseIntent = { schemaVersion: 1, ...intent, oldReceiptId: 'old-r', newReceiptId: 'new-r', durableIntent: true, intentFsync: true };
    let p = classifyGenerationSwitch({ schemaVersion: 1, intent: { ...baseIntent, phase: 'prepared' }, observed: { ...out.observed, db: 'old', oldReceiptActive: true, newReceiptActive: false, instanceTargetMetadata: false }, decision: 'auto' });
    assert.equal(p.action, 'abort'); assert.equal(p.publicationAuthorized, false);
    // Same old_intact FS with DB new committed is not authorized/finalized.
    p = classifyGenerationSwitch({ schemaVersion: 1, intent: { ...baseIntent, phase: 'db_committed' }, observed: { ...out.observed, db: 'new_committed', oldReceiptActive: false, newReceiptActive: true, instanceTargetMetadata: true }, decision: 'auto' });
    assert.equal(p.action, 'hold'); assert.equal(p.publicationAuthorized, false);
  } finally { cleanup(b.parent); }
  const b2 = base();
  try {
    const old = makeGen(b2.parent, 'old-src', 'OLD2'); const nw = makeGen(b2.parent, 'new-src', 'NEW2');
    const oldSt = fs.lstatSync(old.dir), newSt = fs.lstatSync(nw.dir);
    const w = { old: { generationId: U(2), dev: oldSt.dev, ino: oldSt.ino, files: old.files, contentDigest: old.contentDigest }, new: { generationId: U(3), dev: newSt.dev, ino: newSt.ino, files: nw.files, contentDigest: nw.contentDigest } };
    fs.renameSync(nw.dir, b2.root); fs.rmSync(old.dir, { recursive: true, force: true });
    const intent = { instanceId: U(1), nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3) };
    const out = await observeGenerationFilesystem({ instanceRoot: b2.root, oldGenerationRoot: b2.oldgen, stagingRoot: b2.stage, intent, witness: w });
    assert.equal(out.observed.fs, 'new_only_after_cleanup'); assert.equal(out.observed.newRootPresent, true); assert.equal(out.observed.oldRootPresent, false);
    const baseIntent = { schemaVersion: 1, ...intent, oldReceiptId: 'old-r', newReceiptId: 'new-r', durableIntent: true, intentFsync: true };
    let p = classifyGenerationSwitch({ schemaVersion: 1, intent: { ...baseIntent, phase: 'db_committed' }, observed: { ...out.observed, db: 'new_committed', oldReceiptActive: false, newReceiptActive: true, instanceTargetMetadata: true }, decision: 'auto' });
    assert.equal(p.action, 'finalize_committed'); assert.equal(p.publicationAuthorized, false);
    p = classifyGenerationSwitch({ schemaVersion: 1, intent: { ...baseIntent, phase: 'prepared' }, observed: { ...out.observed, db: 'old', oldReceiptActive: true, newReceiptActive: false, instanceTargetMetadata: false }, decision: 'auto' });
    assert.equal(p.action, 'hold'); assert.equal(p.publicationAuthorized, false);
  } finally { cleanup(b2.parent); }
});
