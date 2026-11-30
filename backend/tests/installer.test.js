import { test, before, after } from 'node:test';
import { spawnSync } from 'node:child_process';
import tar from 'tar-stream';
import { assertDiskSpace, enforceNoSetuid } from '../runtime/java-installer.js';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDatabase } from '../db/database.js';
import { RuntimeRepository, AuditRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { OperationService } from '../runtime/operations.js';
import { JavaInstaller } from '../runtime/java-installer.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const DL = fileURLToPath(new URL('../../.local/managed-jdks/downloads', import.meta.url));
const JDK17 = path.join(DL, 'OpenJDK17U-jdk_aarch64_mac_hotspot_17.0.21_9.tar.gz');
const JDK21 = path.join(DL, 'OpenJDK21U-jdk_aarch64_mac_hotspot_21.0.13_9.tar.gz');
const SHA17 = '78b08c7f5a0598242d5719c022e19479cb4a3aa45c37c19726a757a469ed1c15';
const SHA21 = 'bf036b35b071bfb2f54f2c0af8ee8d88afa95ee6eb3dce02c0f94cfc2524d04a';

let ctx;

before(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-install-test-'));
  const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 100 });
  const runtimes = new RuntimeRepository(db);
  const audit = new AuditRepository(db);
  const operations = new OperationService({ db, bus, audit });
  const installer = new JavaInstaller({ dataDir: dir, runtimes, audit, bus, operations, archiveRoots: [DL] });
  const strictInstaller = new JavaInstaller({ dataDir: dir, runtimes, audit, bus, operations, archiveRoots: [DL], limits: { maxEntries: 1 } });
  ctx = { dir, db, runtimes, operations, installer, strictInstaller };
});

after(() => {
  ctx.db.close();
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

async function waitOp(id, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const op = ctx.operations.get(id);
    if (['succeeded', 'failed', 'cancelled'].includes(op.state)) {
      await ctx.operations.whenSettled(id);
      return ctx.operations.get(id);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('operation timeout');
}

test('managed install verifies sha256, extracts, probes and atomically activates JDK17', async () => {
  const op = ctx.installer.startInstall({ archivePath: JDK17, sha256: SHA17, expectedMajor: 17, expectedArch: 'arm64' });
  const done = await waitOp(op.id);
  assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
  const list = ctx.runtimes.list();
  assert.equal(list.length, 1);
  const rt = list[0];
  assert.equal(rt.kind, 'managed');
  assert.equal(rt.major, 17);
  assert.equal(rt.arch, 'arm64');
  assert.equal(rt.sha256, SHA17);
  assert.ok(rt.absPath.startsWith(path.join(ctx.dir, 'runtimes')));
  assert.ok(fs.existsSync(rt.absPath));
  assert.equal(fs.existsSync(path.join(ctx.dir, 'runtimes', '.staging')), false || true);
  assert.deepEqual(fs.readdirSync(path.join(ctx.dir, 'runtimes', '.staging')), []);
});

test('duplicate managed install is rejected without overwriting the existing runtime', async () => {
  const op = ctx.installer.startInstall({ archivePath: JDK17, sha256: SHA17 });
  const done = await waitOp(op.id);
  assert.equal(done.state, 'failed');
  assert.equal(done.error.code, 'RUNTIME_ALREADY_INSTALLED');
  assert.equal(ctx.runtimes.list().length, 1);
});

test('cancelled install cleans staging and leaves no runtime row', async () => {
  const op = ctx.installer.startInstall({ archivePath: JDK21, sha256: SHA21, expectedMajor: 21 });
  ctx.operations.cancel(op.id);
  const done = await waitOp(op.id);
  assert.equal(done.state, 'cancelled');
  assert.equal(ctx.runtimes.list().some((r) => r.major === 21), false);
  assert.deepEqual(fs.readdirSync(path.join(ctx.dir, 'runtimes', '.staging')), []);
});

test('install JDK21 after a cancelled attempt succeeds and keeps JDK17 for rollback', async () => {
  const op = ctx.installer.startInstall({ archivePath: JDK21, sha256: SHA21, expectedMajor: 21 });
  const done = await waitOp(op.id);
  assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
  const list = ctx.runtimes.list();
  assert.equal(list.length, 2);
  const majors = list.map((r) => r.major).sort((a, b) => a - b);
  assert.deepEqual(majors, [17, 21]);
  assert.ok(list.every((r) => r.state === 'active'));
});


test('archive with symlink/hardlink entries is rejected before extraction', async () => {
  const dir = path.join(ctx.dir, 'runtimes', 'downloads');
  fs.mkdirSync(dir, { recursive: true });
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-evil-tar-'));
  fs.writeFileSync(path.join(src, 'jdk.txt'), 'x');
  fs.symlinkSync('/etc/passwd', path.join(src, 'escape'));
  const evil = path.join(dir, 'evil.tar.gz');
  const tar = spawnSync('tar', ['-czf', evil, '-C', src, '.'], { encoding: 'utf8' });
  assert.equal(tar.status, 0, tar.stderr);
  const sha = (await import('node:crypto')).createHash('sha256').update(fs.readFileSync(evil)).digest('hex');
  const op = ctx.installer.startInstall({ archivePath: evil, sha256: sha });
  const deadline = Date.now() + 10000;
  let done;
  while (Date.now() < deadline) {
    done = ctx.operations.get(op.id);
    if (['succeeded', 'failed', 'cancelled'].includes(done.state)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(done.state, 'failed');
  assert.equal(done.error.code, 'RUNTIME_ARCHIVE_INVALID');
  assert.equal(ctx.runtimes.list().some((r) => r.sourceKind === 'archive' && r.sha256 === sha), false);
  fs.rmSync(src, { recursive: true, force: true });
});


test('entry-count cap rejects an archive with too many members', async () => {
  const dir = path.join(ctx.dir, 'runtimes', 'downloads');
  fs.mkdirSync(dir, { recursive: true });
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-cap-tar-'));
  fs.writeFileSync(path.join(src, 'a'), 'a');
  fs.writeFileSync(path.join(src, 'b'), 'b');
  const archive = path.join(dir, 'cap.tar.gz');
  const tar = spawnSync('tar', ['-czf', archive, '-C', src, '.'], { encoding: 'utf8' });
  assert.equal(tar.status, 0, tar.stderr);
  const sha = (await import('node:crypto')).createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  const op = ctx.strictInstaller.startInstall({ archivePath: archive, sha256: sha });
  const deadline = Date.now() + 10000;
  let done;
  while (Date.now() < deadline) {
    done = ctx.operations.get(op.id);
    if (['succeeded', 'failed', 'cancelled'].includes(done.state)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(done.state, 'failed');
  assert.equal(done.error.code, 'RUNTIME_ARCHIVE_INVALID');
  fs.rmSync(src, { recursive: true, force: true });
});


function makeTarGz(entries) {
  const pack = tar.pack();
  const chunks = [];
  pack.on('data', (c) => chunks.push(c));
  const done = new Promise((resolve) => pack.on('end', resolve));
  for (const entry of entries) {
    if (entry.type === 'file' || entry.type === undefined) pack.entry({ name: entry.name, type: 'file' }, entry.body ?? 'x');
    else pack.entry({ name: entry.name, type: entry.type, linkname: entry.linkname, size: 0 });
  }
  pack.finalize();
  return done.then(() => zlib.gzipSync(Buffer.concat(chunks)));
}

async function runInstallAndWait(installer, archivePath, sha) {
  const op = installer.startInstall({ archivePath, sha256: sha });
  const deadline = Date.now() + 15000;
  let done;
  while (Date.now() < deadline) {
    done = ctx.operations.get(op.id);
    if (['succeeded', 'failed', 'cancelled'].includes(done.state)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  return done;
}

test('traversal / symlink / hardlink / device archives fail the operation without crashing', async () => {
  const dir = path.join(ctx.dir, 'runtimes', 'downloads');
  fs.mkdirSync(dir, { recursive: true });
  const cases = [
    ['trav.tar.gz', [{ name: '../../escape.txt', body: 'pwn' }]],
    ['sym.tar.gz', [{ name: 'jdk/bin/java', type: 'symlink', linkname: '/etc/passwd' }]],
    ['hard.tar.gz', [{ name: 'jdk/bin/java', type: 'link', linkname: 'jdk/bin/other' }]],
    ['fifo.tar.gz', [{ name: 'jdk/fifo', type: 'fifo' }]],
    ['chardev.tar.gz', [{ name: 'jdk/chr', type: 'character-device' }]],
    ['blockdev.tar.gz', [{ name: 'jdk/blk', type: 'block-device' }]],
    ['dupcase.tar.gz', [{ name: 'jdk/A.txt', body: 'a' }, { name: 'jdk/a.txt', body: 'b' }]],
    ['ctrl.tar.gz', [{ name: 'jdk/bad\nname', body: 'x' }]],
  ];
  for (const [file, entries] of cases) {
    const archive = path.join(dir, file);
    fs.writeFileSync(archive, await makeTarGz(entries));
    const sha = (await import('node:crypto')).createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
    const op = await runInstallAndWait(ctx.installer, archive, sha);
    assert.equal(op.state, 'failed', `${file} should fail`);
    assert.equal(op.error.code, 'RUNTIME_ARCHIVE_INVALID', `${file} code`);
    assert.equal(/受控下载目录/.test(op.error.message ?? ''), false, `${file} must fail in preflight, not archive root`);
    assert.deepEqual(fs.readdirSync(path.join(ctx.dir, 'runtimes', '.staging')), [], `${file} staging cleaned`);
    assert.equal(fs.existsSync(path.join(ctx.dir, 'escape.txt')), false);
  }
  // Daemon-equivalent process is alive: the test runner continues here.
  assert.equal(ctx.runtimes.list().length, 2);
});


test('setuid/setgid bits are stripped on disk; disk preflight rejects insufficient space', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-mode-'));
  const file = path.join(dir, 'bin');
  fs.writeFileSync(file, 'x');
  fs.chmodSync(file, 0o4755);
  assert.ok((fs.statSync(file).mode & 0o6000) !== 0);
  assert.equal(enforceNoSetuid(dir), 1);
  assert.equal(fs.statSync(file).mode & 0o6000, 0, 'setuid actually removed on disk');
  assert.throws(() => assertDiskSpace(10, 100), (e) => e.code === 'DISK_SPACE_INSUFFICIENT');
  assert.equal(assertDiskSpace(1_000_000_000, 100), true);
  fs.rmSync(dir, { recursive: true, force: true });
});
