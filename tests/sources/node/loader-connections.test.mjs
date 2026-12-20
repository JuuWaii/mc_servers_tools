import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { managedLoaderSpec } from '../../../backend/runtime/managed-loader-spec.js';
import { clientArchive } from '../../../backend/runtime/client-pack/archive.js';
import { importMrpack } from '../../../backend/imports/import.mjs';
import { inspectMrpack } from '../../../backend/imports/mrpack.mjs';
import { downloadWithRetries } from '../../../backend/sources/verified-transfer.mjs';
import { LoaderConnections, PackConnections } from '../../../backend/sources/loader-connections.mjs';
import { prepareLoaderLibraries } from '../../../backend/sources/loader-libraries.mjs';
import { downloadVerified, pinnedHttpsRequest, safeGet } from '../../../backend/sources/http.mjs';
import { TransferCenter } from '../../../backend/sources/transfer-center.mjs';
import { fixture } from '../pinned-tls-fixture.mjs';
import { waitFor } from '../transfer-fixture.mjs';

const host = 'maven.neoforged.net';
const first = 'https://' + host + '/releases/a.jar';
const other = 'https://libraries.minecraft.net/a.jar';
const ip = '93.184.216.34';
const resolve = async () => [{ address: ip, family: 4 }];
const pin = (name, data) => ['maven', 'dev.fixture:' + name + ':1', data.length,
  ...['sha1', 'sha256'].map(algo => createHash(algo).update(data).digest('hex'))];

function client(t) {
  const pool = new LoaderConnections([first, other, 'https://maven.minecraftforge.net/a.jar'].map(url => ({ url })));
  t.after(() => pool.close());
  const get = async (url, options = {}) => {
    const res = await pinnedHttpsRequest(url, {
      connectionPool: pool, resolver: resolve, allowedHosts: [new URL(url).hostname], ...options,
    });
    for await (const _ of res.stream) { /* drain */ }
  };
  return { get, pool };
}

test('reuse is scoped by plan, HTTPS origin, fresh public pin and authenticated certificate', async t => {
  const { sockets, requests } = await fixture(t, (_, res) => res.end('ok'));
  const { get, pool } = client(t);
  let lookups = 0;
  const resolver = async () => { lookups++; return resolve(); };
  await get(first, { resolver });
  await get(first, { resolver });
  assert.equal(lookups, 2);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].timeout, 5000);
  await get(other);
  await get(first);
  assert.equal(sockets.length, 2);
  assert.equal(requests[0].socket, requests[3].socket);
  assert.notEqual(requests[0].socket, requests[2].socket);
  await assert.rejects(get(first, { resolver: async () => [...await resolve(), { address: '127.0.0.1' }] }),
    { code: 'PRIVATE_ADDRESS' });
  await get(first, { resolver: async () => [{ address: '1.1.1.1', family: 4 }] });
  assert.equal(sockets[0].destroyed, true);
  assert.equal(sockets.at(-1).remoteAddress, '1.1.1.1');
  await get(first);
  const invalid = sockets.at(-1);
  const leaf = invalid.getPeerCertificate();
  t.mock.method(invalid, 'getPeerCertificate', () => ({ ...leaf, valid_to: 'Jan 1 00:00:00 2001 GMT' }));
  await get(first);
  assert.equal(invalid.destroyed, true);
  assert.equal(sockets.length, 5);
  const moved = sockets.at(-1);
  Object.defineProperty(moved, 'remotePort', { value: 8443 });
  await get(first);
  assert.equal(moved.destroyed, true);
  const independent = client(t);
  await independent.get(first);
  assert.notEqual(requests.at(-1).socket, requests.at(-2).socket);
  pool.close();
  assert.ok(sockets.slice(0, -1).every(s => s.destroyed));
  assert.equal(sockets.at(-1).destroyed, false);
  await assert.rejects(get(first), { code: 'URL_NOT_ALLOWED' });
});

test('each GET and redirect pins one fresh DNS answer, including same-origin hops', async t => {
  const { requests, sockets } = await fixture(t, (_, res, n) => {
    if (n === 3) return res.end('ok');
    res.writeHead(302, { location: n === 2 ? other : '/releases/b.jar' }).end();
  }, { isolatedRequests: true });
  const hosts = [host, new URL(other).hostname];
  const calls = [];
  const addresses = [ip, '93.184.216.35', '93.184.216.36'];
  const options = {
    allowedHosts: hosts,
    resolver: async hostname => {
      calls.push(hostname);
      if (calls.length === 5) return [...await resolve(), { address: '127.0.0.1' }];
      return [{ address: addresses[(calls.length - 1) % 3], family: 4 }];
    },
    requestImpl: async (url, request) => {
      await assert.rejects(request.resolver('unrelated.test'), { code: 'URL_NOT_ALLOWED' });
      return pinnedHttpsRequest(url, request);
    },
  };
  const res = await safeGet(first, options);
  for await (const _ of res.stream) { /* drain */ }
  assert.deepEqual(calls, [host, host, hosts[1]]);
  assert.deepEqual(sockets.map(s => s.remoteAddress), addresses);
  await assert.rejects(safeGet(first, options), { code: 'PRIVATE_ADDRESS' });
  assert.deepEqual(calls.slice(3), [host, host]);
  assert.equal(requests.length, 4);
});

test('rotating DNS can retain an idle TLS peer only within the current public set and preferred family', async t => {
  const { sockets, requests } = await fixture(t, (_, res) => res.end('ok'));
  const { get } = client(t);
  const next = '93.184.216.35', v6 = '2606:4700:4700::1111';
  const fetch = (...addresses) => get(first, { resolver: async () => addresses.map(address => ({ address })) });
  await fetch(ip, next);
  await fetch(next, ip);
  assert.equal(requests[0].socket, requests[1].socket);
  await assert.rejects(fetch(next, ip, '::1'), { code: 'PRIVATE_ADDRESS' });
  assert.equal(requests.length, 2);
  await fetch(next, v6);
  assert.ok(sockets[0].destroyed);
  await fetch(v6);
  await fetch(v6, ip);
  assert.deepEqual(sockets.map(s => s.remoteAddress), [ip, next, v6, ip]);
  const moved = sockets.at(-1);
  Object.defineProperty(moved, 'remoteAddress', { value: next });
  await fetch(next, ip);
  assert.ok(moved.destroyed);
  assert.notEqual(requests.at(-1).socket, requests.at(-2).socket);
});

test('pool rejects credentialed or unreviewed requests and refuses an actual mismatched TLS name', async t => {
  const { sockets, requests } = await fixture(t, (_, res) => res.end('ok'));
  const { get } = client(t);
  await get(first);
  for (const url of [first + '?token=secret', first + '.other', first.replace('https:', 'http:'),
    first.replace(host, 'user@' + host), first.replace(host, host + ':8443')]) {
    await assert.rejects(get(url), { code: 'URL_NOT_ALLOWED' });
  }
  for (const options of [{ method: 'POST' }, { body: 'test' }, { userAgent: 'private' }, { headers: { cookie: 'private' } },
    { headers: { authorization: 'private' } }, { headers: { host: 'another.test' } }]) {
    await assert.rejects(get(first, options), { code: 'URL_NOT_ALLOWED' });
  }
  assert.equal(sockets.length, 1);
  await assert.rejects(get('https://maven.minecraftforge.net/a.jar'), { code: 'NETWORK_ERROR' });
  assert.equal(requests.length, 1);
});

test('a cut on a reused TLS connection resumes only the failed library and closes the plan', async t => {
  const firstBytes = Buffer.from('verified');
  const next = Buffer.alloc(128 * 1024, 91);
  let lookups = 0;
  const alternate = '93.184.216.35';
  let cut;
  const { root, requests, sockets } = await fixture(t, (req, res, n) => {
    if (n === 1) return res.end(firstBytes);
    if (n === 2) {
      res.writeHead(200, { 'content-length': next.length });
      cut = res;
      res.write(next.subarray(0, 4096));
      return;
    }
    const start = Number(req.headers.range?.match(/^bytes=(\d+)-$/)?.[1]);
    if (start !== 4096) return res.writeHead(400).end();
    res.writeHead(206, { 'content-range': 'bytes ' + start + '-' + (next.length - 1) + '/' + next.length });
    res.end(next.subarray(start));
  });
  const job = join(root, 'job'), work = join(job, 'work');
  await mkdir(work, { recursive: true });
  const entries = await prepareLoaderLibraries({
    managerRoot: root, job, work, spec: managedLoaderSpec('neoforge', '26.3'),
    resolver: async () => (++lookups === 1 ? [ip, alternate] : [alternate, ip]).map(address => ({ address })),
    // Synchronize on an actual write. Slow I/O or a busy event loop must
    // not change the prefix this test intentionally interrupts.
    progress({ libraryIndex, bytes, attempt }) {
      if (libraryIndex === 2 && attempt === 1 && bytes === firstBytes.length + 4096) cut.destroy();
    },
  }, [pin('first', firstBytes), pin('second', next)]);
  assert.equal(requests[2]?.headers.range, 'bytes=4096-');
  assert.deepEqual(await readFile(join(work, entries[1].path)), next);
  assert.equal(requests.length, 3);
  assert.equal(lookups, 3);
  assert.deepEqual(sockets.map(s => s.remoteAddress), [ip, alternate]);
  assert.equal(requests[0].socket, requests[1].socket);
  assert.notEqual(requests[1].socket, requests[2].socket);
  assert.equal(requests[1].url, requests[2].url);
  assert.ok(sockets.every(s => s.destroyed));
});

test('paused and cancelled serial TLS dependencies release the registered transfer and reused socket', async t => {
  const { root, requests, sockets } = await fixture(t, (_, res, n) => {
    if (n === 1) res.end('done');
    else res.flushHeaders();
  });
  const center = new TransferCenter(root);
  await center.initialize();
  await center.configure({ parallelism: 1 });
  const op = { id: 'test', kind: 'core.installer.install', instanceId: 'A', progress: {}, state: 'running',
    controller: new AbortController(), cancellable: true };
  center.register(op);
  const job = join(root, 'job'), work = join(job, 'work');
  await mkdir(work, { recursive: true });
  const run = assert.rejects(prepareLoaderLibraries({
    managerRoot: root, job, work, spec: managedLoaderSpec('neoforge', '26.3'), resolver: resolve,
    signal: op.controller.signal,
  }, [pin('first', Buffer.from('done')), pin('second', Buffer.from('paused'))]), { code: 'CANCELED' });
  await waitFor(() => requests.length === 2);
  assert.equal(requests[0].socket, requests[1].socket);
  center.control(op.id, 'pause');
  await waitFor(() => sockets[0].destroyed);
  assert.equal(center.list()[0].state, 'paused');
  center.control(op.id, 'resume');
  await waitFor(() => requests.length === 3);
  op.controller.abort();
  await run;
  assert.ok(sockets.every(s => s.destroyed));
  assert.equal(requests[1].url, requests[2].url);
  center.finish(op);
});

test('a reused socket keeps the new header timeout, idle connections expire, and a failed digest closes the pool', async t => {
  const { root, sockets, requests } = await fixture(t, (_, res, n) => {
    if (n !== 2) res.end('wrong');
  });
  const { get } = client(t);
  await get(first);
  await assert.rejects(get(first, { timeoutMs: 150 }), { code: 'TIMEOUT' });
  assert.equal(requests[0].socket, requests[1].socket);
  await get(first);
  assert.equal(sockets.length, 2);
  await once(sockets[1], 'close', { signal: AbortSignal.timeout(7500) });
  assert.ok(sockets[1].destroyed);
  const job = join(root, 'job'), work = join(job, 'work');
  await mkdir(work, { recursive: true });
  await assert.rejects(prepareLoaderLibraries({
    managerRoot: root, job, work, spec: managedLoaderSpec('neoforge', '26.3'), resolver: resolve,
  }, [pin('incorrect', Buffer.from('right'))]), { code: 'HASH_MISMATCH' });
  assert.equal(sockets.length, 3);
  assert.ok(sockets.every(socket => socket.destroyed));
});

const packHost = 'cdn.modrinth.com';
function mod(name, data = Buffer.from(name)) {
  return {
    size: data.length,
    sha512: createHash('sha512').update(data).digest('hex'),
    downloads: ['https://' + packHost + '/data/ABC/versions/2/' + name + '.jar'],
  };
}

test('small public pack files share only the TLS connection of this exact import', async t => {
  const { root, sockets, requests } = await fixture(t, (req, res) => {
    res.end(req.url.endsWith('/first.jar') ? 'first' : 'second');
  });
  const a = mod('first'), b = mod('second');
  const firstPack = new PackConnections([a, b]);
  const secondPack = new PackConnections([b]);
  t.after(() => { firstPack.close(); secondPack.close(); });
  let lookups = 0;
  const fetchFile = (pool, entry, name, address = ip) => downloadWithRetries(entry.downloads[0], {
    dest: join(root, name), allowedHosts: [packHost], size: entry.size,
    hashes: { sha512: entry.sha512 }, requestImpl: pool.requestFor(entry),
    resolver: async () => { lookups++; return [{ address, family: 4 }]; },
  });
  await fetchFile(firstPack, a, 'one');
  const resolved = lookups;
  await fetchFile(firstPack, b, 'two');
  assert.ok(lookups > resolved);
  assert.equal(lookups, 2);
  assert.equal(sockets.length, 1);
  assert.equal(requests[0].socket, requests[1].socket);
  assert.equal(await readFile(join(root, 'two'), 'utf8'), 'second');
  await fetchFile(secondPack, b, 'three');
  assert.equal(sockets.length, 2);
  assert.notEqual(requests[1].socket, requests[2].socket);
  secondPack.close();
  assert.ok(sockets[1].destroyed);
  assert.ok(!sockets[0].destroyed);
  await fetchFile(firstPack, a, 'four', '93.184.216.35');
  assert.equal(sockets.length, 3);
  assert.ok(sockets[0].destroyed);
  await assert.rejects(fetchFile(firstPack, mod('another'), 'unlisted'), { code: 'URL_NOT_ALLOWED' });
  firstPack.close();
  assert.ok(sockets.every(socket => socket.destroyed));
  await assert.rejects(fetchFile(firstPack, b, 'late'), { code: 'URL_NOT_ALLOWED' });
  assert.equal(requests.length, 4);
});

test('pack connection scope excludes unpinned, private, large and non-CDN files', async () => {
  const entry = mod('example');
  const url = entry.downloads[0];
  const excluded = [
    { ...entry, sha512: null }, { ...entry, sha512: 'x'.repeat(128) },
    ...[0, NaN, 8 * 1024 ** 2, 0.5].map(size => ({ ...entry, size })),
    ...[url + '?signature=fixture', url + '#fragment', url.replace('https:', 'http:'),
      url.replace(packHost, 'user@' + packHost), url.replace(packHost, host),
      url.replace('/data/', '/private/'), url.replace('/data/', '/data/../private/'),
    ].map(value => ({ ...entry, downloads: [value] })),
  ];
  const pool = new PackConnections([entry, ...excluded]);
  for (const file of excluded) assert.equal(pool.requestFor(file), undefined);
  const request = pool.requestFor(entry);
  for (const headers of [{ cookie: 'test' }, { authorization: 'private' }]) {
    await assert.rejects(request(url, { allowedHosts: [packHost], headers, resolver: resolve }),
      { code: 'URL_NOT_ALLOWED' });
  }
  pool.close();
});

test('pack import verifies each body, including the next response on an already trusted socket', async t => {
  const { root, sockets } = await fixture(t, (_, res) => res.end('first'));
  const files = [mod('first'), mod('wrong')];
  const pool = new PackConnections(files);
  async function save(file, name) {
    return downloadWithRetries(file.downloads[0], {
      dest: join(root, name), hashes: { sha512: file.sha512 }, size: file.size,
      resolver: resolve, allowedHosts: [packHost], requestImpl: pool.requestFor(file),
    });
  }
  try {
    await save(files[0], 'valid');
    await assert.rejects(save(files[1], 'bad'), { code: 'HASH_MISMATCH' });
    assert.equal(await readFile(join(root, 'valid'), 'utf8'), 'first');
    await assert.rejects(readFile(join(root, 'bad')), { code: 'ENOENT' });
    assert.equal(sockets.length, 1);
  } finally {
    pool.close();
  }
  assert.ok(sockets.every(socket => socket.destroyed));
});

test('a cut on the next mod retries only that body and leaves the verified file untouched', async t => {
  const start = Buffer.from('ready');
  const large = Buffer.alloc(128 * 1024, 76);
  const first = mod('ready', start);
  const next = mod('second', large);
  let cut;
  const { root, requests, sockets } = await fixture(t, (req, res, n) => {
    if (n === 1) return res.end(start);
    if (n === 2) {
      res.writeHead(200, { 'content-length': large.length });
      cut = res;
      res.write(large.subarray(0, 8192));
      return;
    }
    if (req.headers.range !== 'bytes=8192-') return res.writeHead(400).end();
    res.writeHead(206, { 'content-range': 'bytes 8192-' + (large.length - 1) + '/' + large.length });
    res.end(large.subarray(8192));
  });
  const pool = new PackConnections([first, next]);
  const receive = (file, label) => downloadWithRetries(file.downloads[0], {
    dest: join(root, label), allowedHosts: [packHost], size: file.size, adaptive: true,
    hashes: { sha512: file.sha512 }, requestImpl: pool.requestFor(file),
    resolver: resolve, retryDelayMs: 1,
    onProgress(bytes, _, attempt) {
      if (file === next && attempt === 1 && bytes === 8192) cut.destroy();
    },
  });
  try {
    assert.equal((await receive(first, 'ready.jar')).attempts, 1);
    assert.equal((await receive(next, 'second.jar')).attempts, 2);
    assert.equal(requests.length, 3);
    assert.equal(requests[0].socket, requests[1].socket);
    assert.notEqual(requests[1].socket, requests[2].socket);
    assert.equal(requests[1].url, requests[2].url);
    assert.deepEqual(await readFile(join(root, 'ready.jar')), start);
    assert.equal(requests[2].headers.range, 'bytes=8192-');
    assert.deepEqual(await readFile(join(root, 'second.jar')), large);
  } finally {
    pool.close();
  }
  assert.ok(sockets.every(socket => socket.destroyed));
});

test('an interrupted next mod before the first write retries from zero on a fresh connection', async t => {
  const data = Buffer.from('complete');
  const files = [mod('ready', data), mod('retry', data)];
  const { root, requests, sockets } = await fixture(t, (_req, res, n) => {
    if (n === 2) return res.destroy();
    res.end(data);
  });
  const pool = new PackConnections(files);
  try {
    for (const [index, file] of files.entries()) {
      const dest = join(root, index + '.jar');
      const result = await downloadWithRetries(file.downloads[0], {
        dest, allowedHosts: [packHost], size: file.size, adaptive: true,
        hashes: { sha512: file.sha512 }, requestImpl: pool.requestFor(file),
        resolver: resolve, retryDelayMs: 1,
      });
      assert.equal(result.attempts, index + 1);
      assert.deepEqual(await readFile(dest), data);
    }
    assert.equal(requests.length, 3);
    assert.equal(requests[0].socket, requests[1].socket);
    assert.notEqual(requests[1].socket, requests[2].socket);
    assert.equal(requests[1].url, requests[2].url);
    assert.equal(requests[2].headers.range, undefined);
    assert.deepEqual(await readFile(join(root, '0.jar')), data);
  } finally {
    pool.close();
  }
  assert.ok(sockets.every(socket => socket.destroyed));
});

test('two TLS pack downloads become zero requests after restart, then one for a mixed pack', async t => {
  const { root, requests, sockets } = await fixture(t, (req, res) => {
    const name = req.url.split('/').at(-1).split('.')[0];
    res.end(Buffer.from(name.repeat(8192)));
  });
  const prepare = async name => {
    const center = new TransferCenter(root);
    await center.initialize();
    if (name === 'cold') await center.configurePackCache(true, () => true);
    const files = (name === 'mixed' ? ['first', 'third'] : ['first', 'second']).map(key => {
      const data = Buffer.from(key.repeat(8192));
      const source = mod(key, data);
      return { path: 'mods/' + name + key + '.jar', fileSize: source.size, downloads: source.downloads,
        hashes: { sha1: createHash('sha1').update(data).digest('hex'), sha512: source.sha512 } };
    });
    const archive = join(root, name + '.mrpack');
    await writeFile(archive, clientArchive({ minecraft: '1.21.4' }, files).archive);
    const plan = await inspectMrpack(archive);
    const pool = new PackConnections(plan.files);
    const op = { id: name, kind: 'import.commit', controller: new AbortController(), instanceId: null,
      state: 'running', progress: {}, cancellable: true };
    center.register(op);
    try {
      await importMrpack({
        dataDir: root, instanceId: name, plan, confirmed: true, signal: op.controller.signal,
        downloadImpl: (url, options) => downloadVerified(url, { ...options, resolver: resolve,
          requestImpl: pool.requestFor(plan.files.find(f => f.downloads[0] === url)) }),
      });
      op.state = 'succeeded';
      return center.list()[0].pack;
    } finally {
      center.finish(op);
      pool.close();
    }
  };
  assert.equal((await prepare('cold')).reusedFiles, undefined);
  assert.equal(requests.length, 2);
  assert.equal(sockets.length, 1);
  const hot = await prepare('hot');
  assert.equal(requests.length, 2);
  assert.equal(hot.reusedFiles, 2);
  assert.equal(hot.reusedBytes, 11 * 8192);
  assert.equal(hot.verifiedBytes, hot.totalBytes);
  const mixed = await prepare('mixed');
  assert.equal(requests.length, 3);
  assert.equal(sockets.length, 2);
  assert.equal(mixed.reusedFiles, 1);
  assert.equal(mixed.reusedBytes, 5 * 8192);
  assert.equal(mixed.receivedBytes, 10 * 8192);
  assert.ok(sockets.every(socket => socket.destroyed));
});
