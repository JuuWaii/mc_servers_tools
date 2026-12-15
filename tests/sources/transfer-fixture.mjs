import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, get } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { TransferCenter } from '../../backend/sources/transfer-center.mjs';
import { downloadWithRetries } from '../../backend/sources/verified-transfer.mjs';
import { removeCached } from '../../backend/sources/cache.mjs';

const MiB = 1024 ** 2;
const data = Buffer.alloc(16 * MiB + 37);
for (let n = 0; n < data.length; n += 65536) data.fill(n / 65536 % 251, n, Math.min(n + 65536, data.length));
const digest = buf => createHash('sha256').update(buf).digest('hex');
const url = 'https://piston-data.mojang.com/archive?private=not-for-display';
const resolver = async () => [{ address: '93.184.216.34', family: 4 }];

async function waitFor(condition) {
  for (let n = 0; n < 500; n++) {
    if (await condition()) return;
    await sleep(10);
  }
  assert.fail('transfer did not reach the expected state');
}

// The progress bar freezes on click. An already issued write can still
// complete before the ranges are flushed and the resume receipt is ready.
export async function savedAfterPause(f, file) {
  const frozen = file.view().bytes;
  await waitFor(() => file.view().pauseCheckpoint?.state === 'saved');
  const row = file.view();
  assert.equal(row.state, 'paused');
  assert.equal(row.bytes, frozen);
  assert.ok(row.pauseCheckpoint.bytes >= frozen);
  assert.equal((await f.leftovers()).length, 2);
  return { frozen, saved: row.pauseCheckpoint.bytes };
}

// Real HTTP sockets on loopback only. Injection replaces the HTTPS transport,
// not URL validation, range handling, the transfer queue or file I/O.
async function fixture(t, { size = 8 * MiB + 7, policy = () => ({}), delay = 0, Center = TransferCenter, download = downloadWithRetries } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'blockisle-ranges-'));
  const body = size > data.length ? Buffer.alloc(size, data) : data.subarray(0, size);
  const sha256 = digest(body);
  const requests = [];
  let active = 0;
  let peak = 0;
  let sent = 0;
  const server = createServer(async (req, res) => {
    const index = requests.length;
    const range = req.headers.range;
    const match = range?.match(/^bytes=(\d+)-(\d*)$/);
    const behavior = policy(index, req.headers);
    const partial = match && !behavior.full;
    const start = partial ? Number(match[1]) : 0;
    const end = partial && match[2] ? Number(match[2]) + 1 : size;
    requests.push({ range, guard: req.headers['if-range'], start, end, active });
    if (behavior.status) {
      res.writeHead(behavior.status, { 'retry-after': behavior.after ?? '0' });
      res.end();
      return;
    }
    active++;
    peak = Math.max(peak, active);
    res.once('close', () => active--);
    res.writeHead(partial ? 206 : 200, {
      'content-length': String(end - start), etag: behavior.tag ?? '"release1"',
      ...(partial && { 'content-range': behavior.invalid ? 'bytes 0-3/4' : 'bytes ' + start + '-' + (end - 1) + '/' + size }),
    });
    res.flushHeaders();
    if (behavior.stall) return;
    const chunkBytes = behavior.chunkBytes ?? 65536;
    for (let n = start; n < end && !res.destroyed; n += chunkBytes) {
      if (behavior.stopAfter && n - start >= behavior.stopAfter) return;
      if (behavior.cut && n - start >= behavior.cut) { res.destroy(); return; }
      let chunk = body.subarray(n, Math.min(end, n + chunkBytes));
      if (behavior.mapChunk) chunk = behavior.mapChunk(chunk, n);
      sent += chunk.length;
      if (!res.write(behavior.corrupt ? Buffer.alloc(chunk.length, 7) : chunk)) {
        if (!await new Promise(resolve => {
          const close = () => { res.off('drain', drain); resolve(false); };
          const drain = () => { res.off('close', close); resolve(true); };
          res.once('drain', drain).once('close', close);
        })) return;
      }
      if (delay || behavior.cut || behavior.delay) await sleep(behavior.delay ?? (delay || 1));
    }
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await removeCached(join(root, 'cache'), sha256);
    await rm(root, { recursive: true, force: true });
  });
  const requestImpl = (_, { headers, signal }) => new Promise((resolve, reject) => {
    get({ hostname: '127.0.0.1', port: server.address().port, headers, signal, agent: false },
      stream => resolve({ status: stream.statusCode, headers: stream.headers, stream })).on('error', reject);
  });
  let serial = 0;
  const center = new Center(root);
  await center.initialize();
  function task(service = center, kind = 'core.install', instanceId = 'A') {
    const id = 'op-' + ++serial;
    const op = { id, kind, instanceId, progress: { phase: 'download' }, cancellable: true, state: 'running', controller: new AbortController() };
    service.register(op);
    const dest = join(root, id + '.bin');
    const options = { size, dest, hashes: { sha256 }, requestImpl, resolver, retryDelayMs: 2, adaptive: true,
      signal: op.controller.signal, allowedHosts: ['piston-data.mojang.com'] };
    return { op, options, dest, start: overrides => download(url, { ...options, ...overrides }),
      view: () => service.list().find(row => row.id === id), control: action => service.control(id, action) };
  }
  return { center, root, requests, task, requestImpl, size, sha256, peak: () => peak, sent: () => sent,
    leftovers: async () => (await readdir(center.store.root)).filter(name => name !== 'preferences.json') };
}

// A rate change applies to new grants. A grant already being written to
// disk belongs to the old policy even if the progress event arrives later.
// Observe both boundaries without replacing the clock, HTTP, limiter or disk.
export function observeRates(t, center, files) {
  const limiter = center.bandwidth;
  const take = limiter.take.bind(limiter);
  const granted = new Map(files.map(file => [file.op, 0]));
  // Account for intervals with outstanding grants directly. No diagnostic
  // timer: an additional wakeup could affect the jitter being measured.
  let waiting = 0, since = 0, waited = 0, longest = 0;
  const settle = () => {
    const now = performance.now();
    waited += now - since;
    longest = Math.max(longest, now - since);
    since = now;
    waiting--;
  };
  limiter.take = (task, bytes, signal) => {
    const record = count => {
      granted.set(task.op, granted.get(task.op) + count);
      return count;
    };
    const n = take(task, bytes, signal);
    if (typeof n === 'number') return record(n);
    if (!waiting++) since = performance.now();
    return n.then(count => { settle(); return record(count); }, error => { settle(); throw error; });
  };
  const counts = () => files.map(file => granted.get(file.op));
  const writes = () => files.map(file => file.view().bytes);
  const sum = values => values.reduce((a, b) => a + b, 0);

  async function sample(cap) {
    assert.equal(limiter.limitKiBps, cap);
    const switched = performance.now();
    since = switched;
    waited = longest = 0;
    const cpu = process.cpuUsage();
    const loop = performance.eventLoopUtilization();
    const before = counts();
    const outstanding = sum(before) - sum(writes());
    assert.ok(outstanding >= 0);
    // Drain only bytes already authorized. The grant check below includes
    // this interval, so even the first grants after a switch are measured.
    await waitFor(() => writes().every((n, i) => n >= before[i]));
    const base = writes();
    const start = performance.now();
    await sleep(3000);
    const end = performance.now();
    const rates = writes().map((n, i) => (n - base[i]) * 1000 / (end - start) / 1024);
    const total = sum(rates);
    const allocated = (sum(counts()) - sum(before)) / 1024;
    const grantRate = allocated * 1000 / (end - switched);
    const pending = waiting ? end - since : 0;
    const usage = process.cpuUsage(cpu);
    t.diagnostic(JSON.stringify({ cap, outstanding, files: rates.map(Math.round),
      totalKiBps: Math.round(total), grantedKiBps: Math.round(grantRate), elapsedMs: Math.round(end - start),
      grantWindowMs: Math.round(end - switched), waitingForBudgetMs: Math.round(waited + pending),
      longestBudgetGapMs: Math.round(Math.max(longest, pending)),
      cpuPct: Math.round((usage.user + usage.system) / (end - switched) / 10),
      busyPct: Math.round(performance.eventLoopUtilization(loop).utilization * 100) }));
    assert.equal(limiter.limitKiBps, cap);
    // At most one grant from the 50 ms scheduling window (75 ms with jitter)
    // can straddle the left endpoint; there is no accumulated idle allowance.
    assert.ok(allocated <= cap * (end - switched + 75) / 1000 + 1);
    assert.ok(total > cap * 0.8 && total < cap * 1.1);
    assert.ok(rates.every(n => n > total * 0.4 && n < total * 0.6));
  }
  return { sample, counts };
}

// Always settle both streams before fixture cleanup, including assertion failures.
export async function withActivePair(files, run) {
  const pending = [files[0].start(), files[1].start({ adaptive: false })];
  const settled = Promise.allSettled(pending);
  try {
    await waitFor(() => files.every(file => file.view().bytes > 0));
    assert.equal(files[0].view().connections, 4);
    assert.equal(files[1].view().connections, 1);
    await run();
    return await Promise.all(pending);
  } catch (error) {
    for (const file of files) file.op.controller.abort();
    await settled;
    throw error;
  }
}

export { fixture, waitFor, MiB, data, url, resolver, digest };
