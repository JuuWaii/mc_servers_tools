// Manual, offline comparison. The HTTP sender and each measured receiver use
// separate processes. Everything, including the old source snapshot, is temporary.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TransferCenter, transferFor } from '../../backend/sources/transfer-center.mjs';

const base = '76cc5237c44c8509d421c13bec9ca70664e939ce';
const repo = fileURLToPath(new URL('../../', import.meta.url));
const MiB = 1024 ** 2;
const large = process.argv.includes('--large');
const size = (large ? 192 : 96) * MiB + 137;
const block = 65536;
const round = value => Math.round(value * 100) / 100;
const git = (...args) => execFileSync('git', args, { cwd: repo });
const oldFile = file => git('show', base + ':' + file);
const url = 'https://piston-data.mojang.com/fixture';
const resolver = async () => [{ address: '93.184.216.34', family: 4 }];

async function receive({ port, root, legacy, sha256, lanes, mode }) {
  const { downloadWithRetries } = lanes === 0
    ? await import(pathToFileURL(join(legacy, 'verified-transfer.mjs')))
    : await import('../../backend/sources/verified-transfer.mjs');
  const center = new TransferCenter(root);
  const op = { id: mode, controller: new AbortController(), kind: 'core.install', instanceId: 'sample',
    progress: { phase: 'download' }, state: 'running', cancellable: true };
  if (lanes) {
    await center.initialize();
    assert.deepEqual(center.list(), []);
    if (mode === 'resume') assert.equal(center.parallelism, lanes);
    else await center.configure({ parallelism: lanes });
    center.register(op);
  }
  const { signal } = op.controller;
  const dest = join(root, 'verified.bin');
  const requestImpl = (_, { signal: local, headers }) => new Promise((resolve, reject) => {
    get({ hostname: '127.0.0.1', port, headers, signal: local, agent: false },
      stream => resolve({ status: stream.statusCode, headers: stream.headers, stream })).on('error', reject);
  });
  const baseline = process.memoryUsage.rss();
  let peak = baseline;
  let updates = 0;
  let paused = false;
  let resumed = false;
  const sample = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage.rss());
    const task = transferFor(signal);
    if (mode === 'pause' && !paused && task.bytes >= 8 * MiB) {
      center.control(op.id, 'pause');
      paused = true;
    }
    if (paused && !resumed && task.waiters.size) {
      resumed = true;
      setTimeout(() => center.control(op.id, 'resume'), 300);
    }
  }, 10);
  try {
    const start = performance.now();
    const result = await downloadWithRetries(url, {
      dest, size, hashes: { sha256 }, allowedHosts: ['piston-data.mojang.com'], resolver,
      requestImpl, signal, adaptive: true, onProgress() { updates++; },
    });
    const elapsed = performance.now() - start;
    peak = Math.max(peak, process.memoryUsage.rss());
    if (mode === 'pause') assert.ok(resumed && result.resumedFrom > 0);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(dest)) hash.update(chunk);
    assert.equal(hash.digest('hex'), sha256);
    if (lanes) assert.deepEqual(await readdir(center.store.root), ['preferences.json']);
    const transferred = mode === 'resume' ? size - result.resumedFrom : size;
    return { ms: Math.round(elapsed), MiBs: round(transferred * 1000 / MiB / elapsed),
      rssStartMiB: round(baseline / MiB), rssGrowthMiB: round((peak - baseline) / MiB),
      updates, attempts: result.attempts, reused: result.resumedFrom ?? 0 };
  } finally { clearInterval(sample); }
}

async function upgrade(root, legacy) {
  const { openDatabase } = await import('../../backend/db/database.js');
  const { InstanceRepository } = await import('../../backend/db/repositories.js');
  const migrations = join(legacy, 'migrations');
  await mkdir(migrations);
  const old = git('ls-tree', '--name-only', base + ':backend/db/migrations').toString().trim().split('\n');
  for (const name of old.filter(n => /^\d+.*\.sql$/.test(n))) {
    await writeFile(join(migrations, name), oldFile('backend/db/migrations/' + name));
  }
  const path = join(root, 'data', 'mc001.sqlite');
  const world = join(root, 'instances', 'sample', 'world');
  await mkdir(world, { recursive: true });
  await writeFile(join(world, 'level.dat'), 'synthetic save');
  const db = openDatabase(path, migrations);
  let before;
  try {
    const instances = new InstanceRepository(db);
    instances.insert({ id: 'sample', name: '合成实例', mcVersion: '1.21.4', core: 'vanilla',
      rootDir: join(root, 'instances', 'sample'), state: 'stopped', port: 45867, createdAtMs: 1, updatedAtMs: 1 });
    before = instances.get('sample');
  } finally { db.close(); }

  const upgraded = openDatabase(path, join(repo, 'backend/db/migrations'));
  try {
    const center = new TransferCenter(root);
    await center.initialize();
    assert.deepEqual(center.list(), []);
    assert.deepEqual(new InstanceRepository(upgraded).get('sample'), before);
    assert.equal(await readFile(join(world, 'level.dat'), 'utf8'), 'synthetic save');
    assert.equal(upgraded.prepare('SELECT count(*) AS n FROM operation').get().n, 0);
    console.log(JSON.stringify({ upgrade: '0.2.0', previous: old.length,
      current: upgraded.prepare('SELECT count(*) AS n FROM schema_migrations').get().n, retained: true }));
  } finally { upgraded.close(); }
}

async function benchmark(root) {
  const legacy = join(root, 'legacy');
  await mkdir(legacy);
  for (const name of ['catalog.mjs', 'http.mjs', 'verified-transfer.mjs']) {
    await writeFile(join(legacy, name), oldFile('backend/sources/' + name));
  }
  await upgrade(join(root, 'upgrade'), legacy);
  // Offset-specific data prevents accidental range swaps looking identical.
  const blocks = Array.from({ length: 251 }, (_, i) => Buffer.alloc(block, i));
  function piece(offset, end) {
    return blocks[Math.floor(offset / block) % blocks.length]
      .subarray(offset % block, Math.min(block, offset % block + end - offset));
  }
  const hash = createHash('sha256');
  for (let i = 0; i < size; i += block) hash.update(piece(i, size));
  const sha256 = hash.digest('hex');

  async function trial(lanes, mode) {
    const rootDir = join(root, mode === 'resume' ? 'crash' + lanes : mode + lanes);
    if (mode !== 'resume') await mkdir(rootDir);
    let sent = 0;
    let requests = 0;
    let cuts = 0;
    const quarters = [];
    let segmentAt;
    let segmentBytes = 0;
    const active = new Set();
    const server = createServer(async (req, res) => {
      const match = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
      const start = match ? Number(match[1]) : 0;
      const end = match?.[2] ? Number(match[2]) + 1 : size;
      requests++;
      active.add(res);
      res.once('close', () => active.delete(res));
      res.writeHead(match ? 206 : 200, {
        'content-length': end - start, etag: '"synthetic"',
        ...(match && { 'content-range': 'bytes ' + start + '-' + (end - 1) + '/' + size }),
      });
      for (let cursor = start; cursor < end && !res.destroyed;) {
        if (mode === 'cut' && cuts < 3 && sent >= (cuts + 1) * 20 * MiB) {
          cuts++;
          for (const socket of active) socket.destroy();
          return;
        }
        const chunk = piece(cursor, end);
        cursor += chunk.length;
        segmentAt ??= performance.now();
        sent += chunk.length;
        if (mode === 'normal' && sent >= Math.ceil(size * (quarters.length + 1) / 4)) {
          const now = performance.now();
          quarters.push(round((sent - segmentBytes) / MiB * 1000 / (now - segmentAt)));
          segmentAt = now;
          segmentBytes = sent;
        }
        // Bounded producer, including if the receiving process has just died.
        if (!res.write(chunk)) {
          while (res.writableNeedDrain && !res.destroyed) await sleep(1);
        }
        await sleep(mode === 'crash' ? 4 : 2);
      }
      if (!res.destroyed) res.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    let child;
    let timer;
    let watchdog;
    let checkpoint;
    let result;
    try {
      child = fork(fileURLToPath(import.meta.url), ['--receiver', ...(large ? ['--large'] : [])], {
        execArgv: ['--max-semi-space-size=4', '--optimize-for-size'], env: {},
      });
      const exit = once(child, 'exit');
      watchdog = setTimeout(() => child.kill('SIGKILL'), 90_000);
      child.once('message', output => { result = output; });
      child.send({ port: server.address().port, root: rootDir, legacy, sha256, lanes, mode });
      if (mode === 'crash') {
        const parts = join(rootDir, 'transfer-parts');
        const inspect = async () => {
          if (child.exitCode !== null || child.signalCode) return;
          const file = (await readdir(parts).catch(() => [])).find(name => /^[a-f0-9]{64}\.json$/.test(name));
          if (!file) { timer = setTimeout(inspect, 10); return; }
          const meta = JSON.parse(await readFile(join(parts, file), 'utf8'));
          checkpoint = meta.parts.reduce((n, part) => n + part.next - part.start, 0);
          child.kill('SIGKILL'); // Only the isolated receiver owned by this benchmark.
        };
        timer = setTimeout(inspect, 100);
      }
      const [code, signal] = await exit;
      if (mode === 'crash') {
        assert.equal(signal, 'SIGKILL');
        assert.ok(checkpoint > 0 && checkpoint < size);
        assert.ok(!(await readdir(rootDir)).includes('verified.bin'));
      } else {
        assert.equal(code, 0);
        assert.ok(result);
        if (mode === 'resume') assert.equal(sent + result.reused, size);
        if (mode === 'normal') assert.equal(sent, size);
        if (mode === 'cut') assert.equal(cuts, 3);
      }
      console.log(JSON.stringify({ mode, lanes: lanes || '0.2.0', requests, sent, cuts, checkpoint,
        ...(mode === 'normal' && { quarterMiBs: quarters }), ...result }));
      return checkpoint ?? result.reused;
    } finally {
      clearTimeout(timer);
      clearTimeout(watchdog);
      if (child && child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }
  if (large) {
    for (const lanes of [0, 2, 4]) await trial(lanes, 'normal');
    return;
  }
  for (const lanes of [0, 1, 2, 4]) await trial(lanes, 'normal');
  for (const lanes of [0, 2]) await trial(lanes, 'cut');
  await trial(2, 'pause');
  const checkpoint = await trial(2, 'crash');
  assert.equal(await trial(2, 'resume'), checkpoint);
}

if (process.send && process.argv[2] === '--receiver') {
  process.once('message', async input => {
    const result = await receive(input);
    process.send(result, () => process.disconnect());
  });
} else {
  const root = await mkdtemp(join(tmpdir(), 'blockisle-bench-'));
  try { await benchmark(root); }
  finally { await rm(root, { recursive: true, force: true }); }
}
