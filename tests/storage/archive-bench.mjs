// Manual, serial comparison on synthetic snapshots. Requires the pre-change
// Git object. node tests/storage/archive-bench.mjs [32|64|96|small|mixed|many]
// Cold = first export in a new process. Does not flush OS filesystem caches.
// The streaming sink measures server work up to the first body write and EOF,
// without keeping the archive, involving a client or adding a network limit.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createCipheriv, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { manifestFromEntries, writeManifest, writeMeta } from '../../backend/storage/manifest.js';

const revision = 'f4bf41fa3c52d039ca851a5ca1ef21bc5d0f45a4';
// Use the normal desktop daemon flags for both sides of the comparison.
const flags = ['--max-semi-space-size=4', '--optimize-for-size'];
const id = '00000000-0000-4000-8000-000000000001';
const MiB = 1024 ** 2;
const hash = () => createHash('sha256');

async function fixture(backups, shape) {
  const dir = join(backups, id);
  await mkdir(join(dir, 'data'), { recursive: true });
  const smallFiles = shape === 'many' ? 1024 : shape === 'small' || shape === 'mixed' ? 512 : 0;
  const regions = shape === 'mixed' ? 8 : smallFiles ? 0 : Number(shape) / 4;
  const entries = [];
  // Deterministic high-entropy sectors with a little zero padding.
  const input = Buffer.alloc(64 * 1024);
  const generator = createCipheriv('aes-256-ctr', Buffer.alloc(32), Buffer.alloc(16));
  for (let i = 0; i < smallFiles + regions; i++) {
    const small = i < smallFiles;
    const path = small ? i + '.dat' : 'r.' + i + '.0.mca';
    const file = await open(join(dir, 'data', path), 'wx');
    const size = shape === 'many' ? 32 * 1024 : small ? 4096 + i : 4 * MiB;
    const sha = hash();
    try {
      for (let pos = 0; pos < size; pos += input.length) {
        const bytes = generator.update(input.subarray(0, size - pos));
        if (!small) bytes.fill(0, bytes.length - 2048);
        sha.update(bytes);
        await file.writeFile(bytes);
      }
    } finally { await file.close(); }
    entries.push({ path, size, kind: 'file', sha256: sha.digest('hex') });
  }
  const manifest = manifestFromEntries(entries);
  const { sha256 } = await writeManifest(dir, manifest);
  await writeMeta(dir, { instance: { gameVersion: '1.21.4', core: { type: 'vanilla' } },
    manifest: { manifestHash: manifest.manifestHash } });
  return { backups, sha256, offset: Math.floor(manifest.totalBytes * 0.87) + 123 };
}

async function measure(download, { backups, sha256, offset }, prefix) {
  const snapshots = {
    get: () => ({ row: { createdAtMs: 1700000000000, manifestSha256: sha256 } }),
    layoutFor: () => ({ layout: { backups } }),
  };
  const all = hash(), suffix = hash(), blocks = hash();
  let block = hash(), bytes = 0, writes = 0, first;
  const sink = new Writable({ write(chunk, _, done) {
    first ??= performance.now();
    writes++;
    all.update(chunk);
    let i = 0;
    while (!prefix && i < chunk.length && bytes + i < offset) {
      const pos = bytes + i;
      const n = Math.min(chunk.length - i, MiB - pos % MiB, offset - pos);
      block.update(chunk.subarray(i, i + n));
      i += n;
      if ((pos + n) % MiB === 0 || pos + n === offset) {
        blocks.update(block.digest());
        block = hash();
      }
    }
    if (!prefix) suffix.update(chunk.subarray(i));
    bytes += chunk.length;
    done();
  } });
  sink.writeHead = status => { assert.equal(status, 200); sink.headersSent = true; };
  const resume = prefix && { offset, digest: Buffer.from(prefix, 'hex'), header: 'v1 ' + offset + ' ' + prefix };
  const cpu = process.cpuUsage();
  const start = performance.now();
  await download(snapshots, 'test', id, sink, { resume, signal: new AbortController().signal, authorize() {} });
  const ms = Math.round(performance.now() - start);
  const usage = process.cpuUsage(cpu);
  assert.ok(first && bytes > 0);
  return { ms, firstMs: Math.round(first - start), writes, cpuMs: Math.round((usage.system + usage.user) / 1000),
    peakMiB: Math.round(process.resourceUsage().maxRSS / 1024 * 10) / 10, bytes, digest: all.digest('hex'),
    ...(!prefix && { prefix: blocks.digest('hex'), suffix: suffix.digest('hex') }) };
}

async function worker({ before, spec, prefix, resumeFirst }) {
  const target = new URL('../../backend/storage/archive.js', import.meta.url);
  const source = before
    ? execFileSync('git', ['show', revision + ':backend/storage/archive.js'], { cwd: import.meta.dirname })
    : readFileSync(target);
  registerHooks({ load(url, ctx, next) {
    return url === target.href ? { format: 'module', source, shortCircuit: true } : next(url, ctx);
  } });
  const { downloadBackupArchive } = await import(target);
  const rows = [];
  for (const resume of [resumeFirst, !resumeFirst]) {
    const row = await measure(downloadBackupArchive, spec, resume ? prefix : undefined);
    prefix ??= row.prefix;
    rows.push({ resume, ...row });
  }
  process.stdout.write(JSON.stringify(rows));
}

async function compare(shape) {
  assert.ok(['32', '64', '96', 'small', 'mixed', 'many'].includes(shape));
  const backups = await mkdtemp(join(await realpath(tmpdir()), 'archive-bench-'));
  try {
    const spec = await fixture(backups, shape);
    console.log(JSON.stringify({ node: process.version, revision, flags, shape, offset: spec.offset }));
    let reference;
    // Both cold orders see both comparisons (AB and BA). The very first
    // export is always the old full archive, which supplies the proof.
    for (const [round, resumeFirst] of [false, true, false, true].entries()) {
      for (const before of round === 0 || round === 3 ? [true, false] : [false, true]) {
        const rows = JSON.parse(execFileSync(process.execPath, [...flags, import.meta.filename, '--worker'], {
          input: JSON.stringify({ before, spec, prefix: reference?.prefix, resumeFirst }),
        }));
        for (const [n, { resume, bytes, digest, prefix, suffix, ...metrics }] of rows.entries()) {
          reference ??= { bytes, digest, prefix, suffix };
          assert.equal(bytes, reference.bytes - (resume ? spec.offset : 0));
          assert.equal(digest, resume ? reference.suffix : reference.digest);
          if (!resume) assert.equal(prefix, reference.prefix);
          console.log(JSON.stringify({ before, cold: !n, resume, bytes, ...metrics }));
        }
      }
    }
  } finally { await rm(backups, { recursive: true, force: true }); }
}

if (process.argv[2] === '--worker') await worker(JSON.parse(readFileSync(0, 'utf8')));
else await compare(process.argv[2] ?? '32');
