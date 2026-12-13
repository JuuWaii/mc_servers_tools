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
    for (let n = start; n < end && !res.destroyed; n += 65536) {
      if (behavior.stopAfter && n - start >= behavior.stopAfter) return;
      if (behavior.cut && n - start >= behavior.cut) { res.destroy(); return; }
      let chunk = body.subarray(n, Math.min(end, n + 65536));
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

export { fixture, waitFor, MiB, data, url, resolver, digest };
