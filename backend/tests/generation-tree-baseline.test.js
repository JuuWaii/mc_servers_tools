import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  collectGenerationTreeBaseline,
  collectGenerationPairBaseline,
  recheckGenerationTreeBaseline,
  recheckGenerationPairBaseline,
} from '../runtime/generation-tree-baseline.js';

const sha = (b) => createHash('sha256').update(b).digest('hex');
function rootDir(label) {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), `mc001-${label}-`));
  return fs.realpathSync(raw);
}
function makeTree(root, { files = {}, emptyDirs = [] } = {}) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const dir of emptyDirs) fs.mkdirSync(path.join(root, dir), { recursive: true, mode: 0o700 });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
    fs.writeFileSync(abs, content, { mode: 0o600 });
  }
}
function fullSnapshot(root) {
  const rows = [];
  (function walk(dir) {
    for (const name of fs.readdirSync(dir).sort()) {
      const abs = path.join(dir, name); const rel = path.relative(root, abs).split(path.sep).join('/'); const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) throw new Error('unexpected symlink');
      if (st.isDirectory()) { rows.push([rel, 'dir', st.ino, st.mtimeMs, st.ctimeMs]); walk(abs); }
      else rows.push([rel, 'file', st.size, st.ino, st.mtimeMs, st.ctimeMs, sha(fs.readFileSync(abs))]);
    }
  })(root);
  return sha(JSON.stringify(rows));
}
function cleanup(...roots) { for (const root of roots) { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } } }

test('pair baseline: includes files and empty dirs; collect/recheck leaves A/B bytes and identities unchanged', async () => {
  const a = rootDir('baseline-a'); const b = rootDir('baseline-b');
  try {
    makeTree(a, { files: { 'level.dat': 'level', 'region/r.0.0.mca': 'region', 'data/raids.dat': 'raids' }, emptyDirs: ['empty', 'nested/empty'] });
    makeTree(b, { files: { 'server/server.jar': 'jar', 'world/level.dat': 'candidate' }, emptyDirs: ['world/empty'] });
    const aBefore = fullSnapshot(a); const bBefore = fullSnapshot(b);
    const pair = await collectGenerationPairBaseline({ oldRoot: a, stagingRoot: b });
    assert.equal(pair.schemaVersion, 1);
    assert.equal(pair.kind, 'generation-pair-rollback-baseline');
    assert.equal(pair.old.fileCount, 3); assert.equal(pair.old.dirCount, 5);
    assert.deepEqual(pair.old.emptyDirs, ['empty', 'nested/empty']);
    assert.equal(pair.staging.fileCount, 2); assert.equal(pair.staging.dirCount, 3);
    assert.deepEqual(pair.staging.emptyDirs, ['world/empty']);
    assert.match(pair.old.digest, /^[0-9a-f]{64}$/);
    assert.match(pair.staging.digest, /^[0-9a-f]{64}$/);
    assert.equal(Object.isFrozen(pair), true);
    const recheck = await recheckGenerationPairBaseline({ oldRoot: a, stagingRoot: b, baseline: pair });
    assert.equal(recheck.status, 'pair_baseline_unchanged');
    assert.equal(recheck.noWrites, true);
    assert.equal(fullSnapshot(a), aBefore, 'A tree changed by baseline/recheck');
    assert.equal(fullSnapshot(b), bBefore, 'B tree changed by baseline/recheck');
  } finally { cleanup(a, b); }
});

test('symlink or hardlink in either root is rejected before any baseline', async () => {
  const a = rootDir('baseline-symlink'); const b = rootDir('baseline-hardlink');
  const outside = path.join(rootDir('baseline-outside'), 'outside.txt');
  try {
    fs.writeFileSync(outside, 'outside\n');
    makeTree(a, { files: { 'level.dat': 'level' } });
    fs.symlinkSync(outside, path.join(a, 'link.txt'));
    await assert.rejects(collectGenerationTreeBaseline({ root: a }), (e) => e.code === 'BASELINE_UNSAFE');

    makeTree(b, { files: { 'level.dat': 'level' } });
    fs.linkSync(path.join(b, 'level.dat'), path.join(b, 'hardlink.dat'));
    await assert.rejects(collectGenerationTreeBaseline({ root: b }), (e) => e.code === 'BASELINE_UNSAFE');
  } finally { cleanup(a, b, path.dirname(outside)); }
});

test('drift: file content, added file, removed/added empty dir, root replacement and new links are detected', async () => {
  const a = rootDir('baseline-drift-a'); const b = rootDir('baseline-drift-b');
  try {
    makeTree(a, { files: { 'level.dat': 'level', 'data/raids.dat': 'raids' }, emptyDirs: ['empty'] });
    makeTree(b, { files: { 'level.dat': 'candidate' } });
    let pair = await collectGenerationPairBaseline({ oldRoot: a, stagingRoot: b });
    fs.writeFileSync(path.join(a, 'level.dat'), 'changed', { mode: 0o600 });
    await assert.rejects(recheckGenerationPairBaseline({ oldRoot: a, stagingRoot: b, baseline: pair }), (e) => e.code === 'BASELINE_DRIFT' && e.path === 'level.dat');
    fs.writeFileSync(path.join(a, 'level.dat'), 'level', { mode: 0o600 });
    pair = await collectGenerationPairBaseline({ oldRoot: a, stagingRoot: b });
    fs.writeFileSync(path.join(a, 'added.txt'), 'added', { mode: 0o600 });
    await assert.rejects(recheckGenerationPairBaseline({ oldRoot: a, stagingRoot: b, baseline: pair }), (e) => e.code === 'BASELINE_DRIFT' && e.path === 'added.txt');
    fs.rmSync(path.join(a, 'added.txt'));
    pair = await collectGenerationPairBaseline({ oldRoot: a, stagingRoot: b });
    fs.rmdirSync(path.join(a, 'empty'));
    await assert.rejects(recheckGenerationPairBaseline({ oldRoot: a, stagingRoot: b, baseline: pair }), (e) => e.code === 'BASELINE_DRIFT' && e.path === 'empty');
    fs.mkdirSync(path.join(a, 'empty'));
    pair = await collectGenerationPairBaseline({ oldRoot: a, stagingRoot: b });
    fs.mkdirSync(path.join(a, 'new-empty'));
    await assert.rejects(recheckGenerationPairBaseline({ oldRoot: a, stagingRoot: b, baseline: pair }), (e) => e.code === 'BASELINE_DRIFT' && e.path === 'new-empty');
    fs.rmdirSync(path.join(a, 'new-empty'));
    pair = await collectGenerationPairBaseline({ oldRoot: a, stagingRoot: b });
    fs.symlinkSync(path.join(b, 'level.dat'), path.join(a, 'late-link'));
    await assert.rejects(recheckGenerationPairBaseline({ oldRoot: a, stagingRoot: b, baseline: pair }), (e) => e.code === 'BASELINE_UNSAFE');
    fs.unlinkSync(path.join(a, 'late-link'));
    pair = await collectGenerationPairBaseline({ oldRoot: a, stagingRoot: b });
    fs.linkSync(path.join(a, 'level.dat'), path.join(a, 'late-hardlink'));
    await assert.rejects(recheckGenerationPairBaseline({ oldRoot: a, stagingRoot: b, baseline: pair }), (e) => e.code === 'BASELINE_UNSAFE');
    fs.unlinkSync(path.join(a, 'late-hardlink'));
    pair = await collectGenerationPairBaseline({ oldRoot: a, stagingRoot: b });
    const moved = `${a}-moved`;
    fs.renameSync(a, moved);
    fs.mkdirSync(a, { mode: 0o700 });
    await assert.rejects(recheckGenerationPairBaseline({ oldRoot: a, stagingRoot: b, baseline: pair }), (e) => e.code === 'BASELINE_ROOT_CHANGED');
    cleanup(moved);
  } finally { cleanup(a, b); }
});

test('pair roots must be disjoint and same volume', async () => {
  const a = rootDir('baseline-pair-a');
  try {
    makeTree(a, { files: { 'x': 'x' } });
    await assert.rejects(collectGenerationPairBaseline({ oldRoot: a, stagingRoot: a }), (e) => e.code === 'BASELINE_ROOT_OVERLAP');
    await assert.rejects(collectGenerationPairBaseline({ oldRoot: a, stagingRoot: path.join(a, 'child') }), (e) => e.code === 'BASELINE_ROOT_INVALID' || e.code === 'BASELINE_ROOT_OVERLAP');
  } finally { cleanup(a); }
});
