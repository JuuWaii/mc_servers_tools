import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = path.join(HERE, 'round94-macos-exclusive-dir-rename.c');
const MAC = process.platform === 'darwin';

function tempRoot() {
  const raw = fs.mkdtempSync(path.join('/private/tmp', 'mc001-r94-rename-'));
  return fs.realpathSync(raw);
}
function compile(bin, extra = []) {
  execFileSync('/usr/bin/clang', ['-std=c11', '-Wall', '-Wextra', '-Werror', ...extra, '-o', bin, SOURCE], { stdio: ['ignore', 'pipe', 'pipe'] });
}
function ident(p) { const st = fs.lstatSync(p); return { dev: st.dev, ino: st.ino, mode: st.mode }; }
function run(bin, args) {
  const r = spawnSync(bin, args.map(String), { encoding: 'utf8', timeout: 10000 });
  let json = null; try { json = r.stdout.trim() ? JSON.parse(r.stdout) : null; } catch { /* raw */ }
  return { status: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr, json };
}
function setup() {
  const root = tempRoot(); const parent = path.join(root, 'parent');
  fs.mkdirSync(parent, { mode: 0o700 });
  return { root, parent };
}
function mkdir(parent, name, files = {}) {
  const root = path.join(parent, name); fs.mkdirSync(root, { mode: 0o700 });
  for (const [rel, body] of Object.entries(files)) { const abs = path.join(root, rel); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, body); }
  return root;
}
function args(srcParent, dstParent, srcName, srcId, dstName) { const sp = ident(srcParent); const dp = ident(dstParent); return [srcParent, sp.dev, sp.ino, srcName, srcId.dev, srcId.ino, dstParent, dp.dev, dp.ino, dstName]; }

test('Round94 macOS exclusive directory rename primitive (isolated temp only)', { skip: !MAC ? 'macOS-only primitive explicitly declined on this platform' : false }, async () => {
  const root = tempRoot(); const binDir = path.join(root, 'bin'); fs.mkdirSync(binDir);
  const bin = path.join(binDir, 'round94-rename');
  const fsyncBin = path.join(binDir, 'round94-rename-fsync-fail');
  compile(bin); compile(fsyncBin, ['-DMC001_R94_TEST_FSYNC_FAIL']);
  try {
    // 1) success: exclusive move preserves source directory inode/content; parent fsync true.
    {
      const { parent } = setup(); const src = mkdir(parent, 'source', { 'world/level.dat': 'LEVEL' });
      const srcId = ident(src);
      const out = run(bin, args(parent, parent, 'source', srcId, 'dest'));
      assert.equal(out.status, 0, JSON.stringify(out));
      assert.equal(out.json.result, 'moved'); assert.equal(out.json.moved, true);
      assert.equal(out.json.sourceParentFsync, true); assert.equal(out.json.destParentFsync, true); assert.equal(out.json.exclusive, true);
      assert.equal(fs.existsSync(path.join(parent, 'source')), false);
      const destId = ident(path.join(parent, 'dest'));
      assert.equal(destId.dev, srcId.dev); assert.equal(destId.ino, srcId.ino);
      assert.equal(fs.readFileSync(path.join(parent, 'dest/world/level.dat'), 'utf8'), 'LEVEL');
    }
    // 1b) cross-parent exclusive move (different parents), both parents fsync'd.
    {
      const { root: r, parent: srcParent } = setup(); const dstParent = path.join(r, 'dest-parent'); fs.mkdirSync(dstParent, { mode: 0o700 });
      const src = mkdir(srcParent, 'source', { 'world/level.dat': 'CROSS' }); const srcId = ident(src);
      const out = run(bin, args(srcParent, dstParent, 'source', srcId, 'dest'));
      assert.equal(out.status, 0, JSON.stringify(out));
      assert.equal(out.json.result, 'moved'); assert.equal(out.json.sourceParentFsync, true); assert.equal(out.json.destParentFsync, true);
      assert.equal(fs.existsSync(path.join(srcParent, 'source')), false);
      assert.equal(ident(path.join(dstParent, 'dest')).ino, srcId.ino);
      assert.equal(fs.readFileSync(path.join(dstParent, 'dest/world/level.dat'), 'utf8'), 'CROSS');
    }
    // 2) existing destination: eexist, no overwrite, both identities/content preserved.
    {
      const { parent } = setup(); const src = mkdir(parent, 'source', { 's.txt': 'S' }); const dst = mkdir(parent, 'dest', { 'd.txt': 'D' });
      const srcId = ident(src); const dstId = ident(dst);
      const out = run(bin, args(parent, parent, 'source', srcId, 'dest'));
      assert.equal(out.status, 4, JSON.stringify(out));
      assert.equal(out.json.result, 'eexist');
      assert.equal(ident(src).ino, srcId.ino); assert.equal(ident(dst).ino, dstId.ino);
      assert.equal(fs.readFileSync(path.join(src, 's.txt'), 'utf8'), 'S');
      assert.equal(fs.readFileSync(path.join(dst, 'd.txt'), 'utf8'), 'D');
    }
    // 3) identity/canonical/alias rejection.
    {
      const { root: r, parent } = setup(); const src = mkdir(parent, 'source', {});
      const srcId = ident(src);
      const p = ident(parent);
      assert.equal(run(bin, [parent, p.dev, p.ino, 'source', srcId.dev, srcId.ino, parent, p.dev, p.ino, 'source']).status, 6); // alias
      assert.equal(run(bin, [parent, p.dev, p.ino, '../source', srcId.dev, srcId.ino, parent, p.dev, p.ino, 'dest']).status, 6);
      assert.equal(run(bin, [parent, p.dev, p.ino, 'source', srcId.dev, srcId.ino, parent, p.dev, p.ino, '/abs']).status, 6);
      const wrong = run(bin, [parent, p.dev + 1, p.ino, 'source', srcId.dev, srcId.ino, parent, p.dev, p.ino, 'dest']);
      assert.equal(wrong.status, 3, JSON.stringify(wrong)); assert.equal(wrong.json.stage, 'source-parent-identity-mismatch');
      const wrongSrc = run(bin, [parent, p.dev, p.ino, 'source', srcId.dev + 1, srcId.ino, parent, p.dev, p.ino, 'dest']);
      assert.equal(wrongSrc.status, 1, JSON.stringify(wrongSrc)); assert.equal(wrongSrc.json.stage, 'source-identity-mismatch');
      const wrongDst = run(bin, [parent, p.dev, p.ino, 'source', srcId.dev, srcId.ino, parent, p.dev + 1, p.ino, 'dest']);
      assert.equal(wrongDst.status, 3, JSON.stringify(wrongDst)); assert.equal(wrongDst.json.stage, 'dest-parent-identity-mismatch');
      const link = path.join(parent, 'source-link'); fs.symlinkSync(src, link);
      const linkId = ident(link);
      assert.equal(run(bin, [parent, p.dev, p.ino, 'source-link', linkId.dev, linkId.ino, parent, p.dev, p.ino, 'dest']).status, 1);
      const parentLink = path.join(r, 'parent-link'); fs.symlinkSync(parent, parentLink);
      assert.equal(run(bin, [parentLink, p.dev, p.ino, 'source', srcId.dev, srcId.ino, parent, p.dev, p.ino, 'dest']).status, 3);
    }
    // 4) move succeeded but parent fsync failed: distinct result/exit; destination retained.
    {
      const { parent } = setup(); const src = mkdir(parent, 'source', { 'x': 'X' }); const srcId = ident(src);
      const out = run(fsyncBin, args(parent, parent, 'source', srcId, 'dest'));
      assert.equal(out.status, 5, JSON.stringify(out));
      assert.equal(out.json.result, 'moved_fsync_failed'); assert.equal(out.json.moved, true); assert.equal(out.json.fsyncOk, false);
      assert.equal(fs.existsSync(path.join(parent, 'source')), false);
      const destId = ident(path.join(parent, 'dest')); assert.equal(destId.ino, srcId.ino);
      assert.equal(fs.readFileSync(path.join(parent, 'dest/x'), 'utf8'), 'X');
    }
    console.log('ROUND94-RENAME ' + JSON.stringify({ ok: true, macOSOnly: true, exclusive: true, noOverwrite: true, identity: true, parentFsyncFailureDistinct: true, testOnly: true }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
