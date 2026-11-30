import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifyNewInstanceExportSource } from '../runtime/new-instance-export-source.js';

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r55-source-')));
  fs.mkdirSync(path.join(root, 'server'));
  fs.mkdirSync(path.join(root, 'world'));
  fs.writeFileSync(path.join(root, 'server/server.jar'), 'SYNTHETIC-JAR');
  fs.writeFileSync(path.join(root, 'world/level.dat'), 'SYNTHETIC-WORLD');
  fs.writeFileSync(path.join(root, 'readme.txt'), 'synthetic');
  for (const d of ['server', 'world']) fs.chmodSync(path.join(root, d), 0o555);
  for (const f of ['server/server.jar', 'world/level.dat', 'readme.txt']) fs.chmodSync(path.join(root, f), 0o444);
  fs.chmodSync(root, 0o555);
  return root;
}
function cleanup(root) {
  const makeWritable = (dir) => {
    try { fs.chmodSync(dir, 0o755); } catch { /* ignore */ }
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { /* ignore */ }
    for (const ent of entries) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) makeWritable(p);
      else { try { fs.chmodSync(p, 0o644); } catch { /* ignore */ } }
    }
  };
  makeWritable(root);
  fs.rmSync(root, { recursive: true, force: true });
}

test('Round55 source verifier: canonical read-only synthetic root, exact manifest, no writes', async () => {
  const root = fixture();
  try {
    const before = new Map();
    for (const rel of ['server/server.jar', 'world/level.dat', 'readme.txt']) {
      const st = fs.lstatSync(path.join(root, rel)); before.set(rel, { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs });
    }
    const a = await verifyNewInstanceExportSource({ sourceRoot: root });
    assert.equal(a.status, 'source_verified');
    assert.equal(a.readOnly, true);
    assert.equal(a.stableDuringScan, true);
    assert.equal(a.tamperGuarantee, false);
    assert.equal('immutable' in a, false);
    assert.equal('manifestDigestInput' in a, false);
    assert.equal(a.noCopy, true);
    assert.equal(a.noWrites, true);
    assert.equal(a.fileCount, 3);
    assert.match(a.manifestDigest, /^[0-9a-f]{64}$/);
    assert.deepEqual(a.files.map((f) => f.rel), ['readme.txt', 'server/server.jar', 'world/level.dat']);
    const b = await verifyNewInstanceExportSource({ sourceRoot: root });
    assert.equal(b.manifestDigest, a.manifestDigest, 'digest stable');
    for (const [rel, snap] of before) {
      const st = fs.lstatSync(path.join(root, rel));
      assert.equal(st.ino, snap.ino); assert.equal(st.size, snap.size); assert.equal(st.mtimeMs, snap.mtimeMs);
    }
    console.log('ROUND55-SOURCE-VERIFIED ' + JSON.stringify({ files: a.fileCount, dirs: a.dirCount, digest: a.manifestDigest, noCopy: true }));
  } finally { cleanup(root); }
});

test('Round55 rejects noncanonical root, writable source, symlink and hardlink', async () => {
  {
    const root = fixture();
    try {
      const viaSymlink = path.join(fs.realpathSync(os.tmpdir()), `r55-link-${process.pid}`);
      fs.symlinkSync(root, viaSymlink);
      await assert.rejects(() => verifyNewInstanceExportSource({ sourceRoot: viaSymlink }), (e) => e.code === 'EXPORT_SOURCE_ROOT_INVALID');
      fs.unlinkSync(viaSymlink);
    } finally { cleanup(root); }
  }
  {
    const root = fixture();
    try {
      fs.chmodSync(path.join(root, 'readme.txt'), 0o644);
      await assert.rejects(() => verifyNewInstanceExportSource({ sourceRoot: root }), (e) => e.code === 'EXPORT_SOURCE_NOT_READONLY');
    } finally { cleanup(root); }
  }
  {
    const root = fixture();
    try {
      fs.chmodSync(root, 0o755);
      fs.chmodSync(path.join(root, 'world'), 0o755);
      fs.symlinkSync(path.join(root, 'world/level.dat'), path.join(root, 'world/link.dat'));
      fs.chmodSync(path.join(root, 'world'), 0o555);
      fs.chmodSync(root, 0o555);
      await assert.rejects(() => verifyNewInstanceExportSource({ sourceRoot: root }), (e) => e.code === 'EXPORT_SOURCE_SYMLINK');
    } finally { cleanup(root); }
  }
  {
    const root = fixture();
    try {
      fs.chmodSync(root, 0o755);
      fs.chmodSync(path.join(root, 'world'), 0o755);
      fs.linkSync(path.join(root, 'world/level.dat'), path.join(root, 'world/hard.dat'));
      fs.chmodSync(path.join(root, 'world'), 0o555);
      fs.chmodSync(root, 0o555);
      await assert.rejects(() => verifyNewInstanceExportSource({ sourceRoot: root }), (e) => e.code === 'EXPORT_SOURCE_HARDLINK');
    } finally { cleanup(root); }
  }
});

test('Round55 cancellation path rejects before walk', async () => {
  const root = fixture();
  try {
    const ac = new AbortController(); ac.abort();
    await assert.rejects(() => verifyNewInstanceExportSource({ sourceRoot: root, signal: ac.signal }), (e) => e.code === 'EXPORT_SOURCE_SCAN_CANCELLED');
  } finally { cleanup(root); }
});


test('Round55 truly bounded traversal: entry count and depth fail closed', async () => {
  {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r55-many-')));
    try {
      for (let i = 0; i < 10002; i++) fs.mkdirSync(path.join(root, `d${String(i).padStart(5, '0')}`));
      fs.chmodSync(root, 0o555);
      await assert.rejects(() => verifyNewInstanceExportSource({ sourceRoot: root }), (e) => e.code === 'EXPORT_SOURCE_LIMIT');
    } finally { cleanup(root); }
  }
  {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r55-deep-')));
    try {
      let cur = root;
      for (let i = 0; i < 35; i++) { cur = path.join(cur, 'd'); fs.mkdirSync(cur); }
      for (let p = cur; p !== root; p = path.dirname(p)) fs.chmodSync(p, 0o555);
      fs.chmodSync(root, 0o555);
      await assert.rejects(() => verifyNewInstanceExportSource({ sourceRoot: root }), (e) => e.code === 'EXPORT_SOURCE_LIMIT');
    } finally { cleanup(root); }
  }
});

test('Round55 async scan can abort promptly while hashing a large synthetic file', async () => {
  const root = fixture();
  try {
    fs.chmodSync(root, 0o755); fs.chmodSync(path.join(root, 'world'), 0o755);
    const big = path.join(root, 'world/big.bin');
    fs.writeFileSync(big, Buffer.alloc(32 * 1024 * 1024, 0x5a));
    fs.chmodSync(big, 0o444);
    fs.chmodSync(path.join(root, 'world'), 0o555); fs.chmodSync(root, 0o555);
    const ac = new AbortController();
    const p = verifyNewInstanceExportSource({ sourceRoot: root, signal: ac.signal });
    setTimeout(() => ac.abort(), 0);
    await assert.rejects(p, (e) => e.code === 'EXPORT_SOURCE_SCAN_CANCELLED');
  } finally { cleanup(root); }
});
