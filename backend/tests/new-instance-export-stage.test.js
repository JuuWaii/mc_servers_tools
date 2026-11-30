import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifyNewInstanceExportSource } from '../runtime/new-instance-export-source.js';
import { stageVerifiedCandidateCopy } from '../runtime/new-instance-export-stage.js';

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r57-src-')));
  fs.mkdirSync(path.join(root, 'server'));
  fs.mkdirSync(path.join(root, 'world', 'region'), { recursive: true });
  fs.writeFileSync(path.join(root, 'server/server.jar'), 'SYNTHETIC-JAR');
  fs.writeFileSync(path.join(root, 'world/level.dat'), 'SYNTHETIC-WORLD');
  fs.writeFileSync(path.join(root, 'world/region/r.0.0.mca'), 'SYNTHETIC-REGION');
  fs.writeFileSync(path.join(root, 'world/empty.bin'), Buffer.alloc(0));
  fs.writeFileSync(path.join(root, 'server.txt'), 'sort-before-server/server.jar');
  fs.chmodSync(path.join(root, 'server.txt'), 0o444);
  for (const d of ['server', 'world', 'world/region']) fs.chmodSync(path.join(root, d), 0o555);
  for (const f of ['server/server.jar', 'world/level.dat', 'world/region/r.0.0.mca', 'world/empty.bin']) fs.chmodSync(path.join(root, f), 0o444);
  fs.chmodSync(root, 0o555);
  return root;
}
function makeWritable(dir) {
  try { fs.chmodSync(dir, 0o755); } catch { /* ignore */ }
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { /* ignore */ }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) makeWritable(p); else { try { fs.chmodSync(p, 0o644); } catch { /* ignore */ } }
  }
}
function cleanup(root) { if (!root) return; try { makeWritable(root); } catch { /* ignore */ } fs.rmSync(root, { recursive: true, force: true }); }
function parent() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r57-dst-'))); }

test('Round57 stage copies verified synthetic candidate manifest; per-file/tree exact; no source writes', async () => {
  const src = fixture(); const dstParent = parent(); let staged = null;
  try {
    const facts = await verifyNewInstanceExportSource({ sourceRoot: src });
    const before = facts.files.map((f) => ({ rel: f.rel, size: f.size, sha256: f.sha256, mtime: fs.lstatSync(path.join(src, f.rel)).mtimeMs }));
    staged = await stageVerifiedCandidateCopy({ sourceRoot: src, verifiedManifest: facts, stagingParent: dstParent });
    assert.equal(staged.status, 'staged_verified');
    assert.equal(staged.noPublish, true); assert.equal(staged.noDb, true); assert.equal(staged.noLaunch, true);
    assert.equal(staged.manifestDigest, facts.manifestDigest);
    for (const f of facts.files) {
      const st = fs.lstatSync(path.join(staged.stageRoot, f.rel));
      assert.equal(st.isFile(), true);
      assert.equal(st.mode & 0o777, 0o444);
      assert.equal(fs.readFileSync(path.join(staged.stageRoot, f.rel), 'utf8'), fs.readFileSync(path.join(src, f.rel), 'utf8'));
    }
    assert.equal(fs.existsSync(path.join(staged.stageRoot, 'stage-owner.json')), true);
    for (const f of before) {
      const st = fs.lstatSync(path.join(src, f.rel));
      assert.equal(st.size, f.size); assert.equal(st.mtimeMs, f.mtime);
    }
    // destination parent only has our fresh root; no other writes.
    assert.deepEqual(fs.readdirSync(dstParent), [path.basename(staged.stageRoot)]);
    console.log('ROUND57-STAGE ' + JSON.stringify({ files: staged.fileCount, dirs: staged.dirCount, digest: staged.manifestDigest, noPublish: true, noDb: true, noLaunch: true }));
  } finally { cleanup(staged?.stageRoot); cleanup(src); cleanup(dstParent); }
});

test('Round57 stage rejects unsafe manifest/path, source mismatch, parent inside source, cancel; cleans owned stage', async () => {
  const src = fixture(); const dstParent = parent();
  try {
    const facts = await verifyNewInstanceExportSource({ sourceRoot: src });
    let bad = { ...facts, files: [{ ...facts.files[0], rel: '../escape' }, ...facts.files.slice(1)] };
    await assert.rejects(() => stageVerifiedCandidateCopy({ sourceRoot: src, verifiedManifest: bad, stagingParent: dstParent }), (e) => e.code === 'EXPORT_STAGE_MANIFEST_INVALID');
    bad = { ...facts, manifestDigest: 'a'.repeat(64) };
    await assert.rejects(() => stageVerifiedCandidateCopy({ sourceRoot: src, verifiedManifest: bad, stagingParent: dstParent }), (e) => e.code === 'EXPORT_STAGE_MANIFEST_INVALID');
    await assert.rejects(() => stageVerifiedCandidateCopy({ sourceRoot: src, verifiedManifest: facts, stagingParent: path.join(src, 'world') }), (e) => e.code === 'EXPORT_STAGE_PARENT_INSIDE_SOURCE');
    const ac = new AbortController(); ac.abort();
    await assert.rejects(() => stageVerifiedCandidateCopy({ sourceRoot: src, verifiedManifest: facts, stagingParent: dstParent, signal: ac.signal }), (e) => e.code === 'EXPORT_STAGE_CANCELLED');

    // Source hardlink is rejected by the read-only source re-verification before staging.
    const hsrc = fixture(); const hdst = parent();
    try {
      const hfacts = await verifyNewInstanceExportSource({ sourceRoot: hsrc });
      fs.chmodSync(hsrc, 0o755); fs.chmodSync(path.join(hsrc, 'world'), 0o755);
      fs.linkSync(path.join(hsrc, 'world/level.dat'), path.join(hsrc, 'world/hard.dat'));
      fs.chmodSync(path.join(hsrc, 'world'), 0o555); fs.chmodSync(hsrc, 0o555);
      await assert.rejects(() => stageVerifiedCandidateCopy({ sourceRoot: hsrc, verifiedManifest: hfacts, stagingParent: hdst }), (e) => e.code === 'EXPORT_SOURCE_HARDLINK');
      assert.deepEqual(fs.readdirSync(hdst), []);
    } finally { cleanup(hsrc); cleanup(hdst); }
    // Source content mutation after facts: stage must not accept stale manifest.
    const leaf = path.join(src, 'world/level.dat');
    fs.chmodSync(path.dirname(leaf), 0o755); fs.chmodSync(leaf, 0o644); fs.writeFileSync(leaf, 'MUTATED'); fs.chmodSync(leaf, 0o444); fs.chmodSync(path.dirname(leaf), 0o555);
    await assert.rejects(() => stageVerifiedCandidateCopy({ sourceRoot: src, verifiedManifest: facts, stagingParent: dstParent }), (e) => e.code === 'EXPORT_STAGE_SOURCE_MISMATCH' || e.code === 'EXPORT_SOURCE_CHANGED');
    assert.deepEqual(fs.readdirSync(dstParent), [], 'failed staging must clean its own root');
  } finally { cleanup(src); cleanup(dstParent); }
});
