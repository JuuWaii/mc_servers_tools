import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { Agent, createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:tls';
import test from 'node:test';

import { managedLoaderSpec } from '../../../backend/runtime/managed-loader-spec.js';
import { LoaderConnections } from '../../../backend/sources/loader-connections.mjs';
import { prepareLoaderLibraries } from '../../../backend/sources/loader-libraries.mjs';
import { pinnedHttpsRequest } from '../../../backend/sources/http.mjs';
import { TransferCenter } from '../../../backend/sources/transfer-center.mjs';
import { waitFor } from '../transfer-fixture.mjs';

const host = 'maven.neoforged.net';
const first = 'https://' + host + '/releases/a.jar';
const other = 'https://libraries.minecraft.net/a.jar';
const ip = '93.184.216.34';
const resolve = async () => [{ address: ip, family: 4 }];
const pin = (name, data) => ['maven', 'dev.fixture:' + name + ':1', data.length,
  ...['sha1', 'sha256'].map(algo => createHash(algo).update(data).digest('hex'))];

// Real TLS and Agent lifecycle. Route only the TCP dial to loopback and
// report its synthetic public endpoint, preserving SNI and certificate checks.
async function fixture(t, handler) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'loader-https-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=' + host, '-addext', 'subjectAltName=DNS:' + host + ',DNS:libraries.minecraft.net',
    '-keyout', 'test.key', '-out', 'test.crt'], { cwd: root, stdio: 'pipe' });
  const cert = await readFile(join(root, 'test.crt'));
  const requests = [], sockets = [];
  const server = createServer({ cert, key: await readFile(join(root, 'test.key')) }, (req, res) => {
    requests.push(req);
    handler(req, res, requests.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  t.mock.method(Agent.prototype, 'createConnection', function (options) {
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.port, 443);
    assert.equal(this.maxCachedSessions, 0);
    let endpoint;
    options.lookup(options.host, {}, (error, address) => { assert.ifError(error); endpoint = address; });
    const socket = connect({
      host: '127.0.0.1', port: server.address().port, ca: cert, servername: options.servername,
      rejectUnauthorized: options.rejectUnauthorized,
    });
    Object.defineProperties(socket, {
      remoteAddress: { value: endpoint, configurable: true }, remotePort: { value: 443, configurable: true },
    });
    sockets.push(socket);
    return socket;
  });
  return { root, sockets, requests };
}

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
  const { root, requests, sockets } = await fixture(t, (req, res, n) => {
    if (n === 1) return res.end(firstBytes);
    if (n === 2) {
      res.writeHead(200, { 'content-length': next.length });
      res.write(next.subarray(0, 4096));
      setTimeout(() => res.destroy(), 40);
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
    managerRoot: root, job, work, spec: managedLoaderSpec('neoforge', '26.3'), resolver: resolve,
  }, [pin('first', firstBytes), pin('second', next)]);
  assert.deepEqual(await readFile(join(work, entries[1].path)), next);
  assert.equal(requests.length, 3);
  assert.equal(requests[0].socket, requests[1].socket);
  assert.notEqual(requests[1].socket, requests[2].socket);
  assert.equal(requests[1].url, requests[2].url);
  assert.ok(sockets.every(s => s.destroyed));
});

test('paused and cancelled TLS dependencies release the registered transfer and all sockets', async t => {
  const { root, requests, sockets } = await fixture(t, (_, res, n) => {
    if (n === 1) res.end('done');
    else res.flushHeaders();
  });
  const center = new TransferCenter(root);
  await center.initialize();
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
