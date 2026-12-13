import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fetchJson, fetchText, pinnedHttpsRequest, safeGet, withMetadataCleanup } from '../../../backend/sources/http.mjs';
import { resolveServer as neoForge } from '../../../backend/sources/providers/neoforge.mjs';
import { listFoliaVersions } from '../../../backend/sources/providers/folia.mjs';

const host = 'maven.neoforged.net';
const url = 'https://' + host + '/test?private-ticket=fixture';
const addresses = ['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111'];
const answer = values => values.map(address => ({ address, family: address.includes(':') ? 6 : 4 }));
const resolver = async () => answer(addresses);
const options = { allowedHosts: [host], resolver };
const reset = (code = 'ECONNRESET') => Object.assign(new Error('private-ticket=fixture at /sensitive/path'), { code });
const response = (text = '{}', status = 200, headers = {}) =>
  ({ status, headers, stream: Readable.from([Buffer.from(text)]) });

function sanitized(code) {
  return error => {
    assert.equal(error.code, code);
    assert.doesNotMatch([error.message, error.stack, JSON.stringify(error)].join(' '),
      /private-ticket|sensitive\/path|maven\.neoforged\.net|127\.0\.0\.1/);
    return true;
  };
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return server.address().port;
}

test('NeoForge metadata survives a real pre-TLS reset and mid-body disconnect with rotated pins, then checks SHA-1', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'metadata-tls-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Both OpenSSL and the LibreSSL version on older macOS accept a config
  // file. No system or browser trust store is modified.
  await writeFile(join(dir, 'fixture.cnf'), [
    '[req]', 'distinguished_name=dn', 'prompt=no', 'x509_extensions=ext',
    '[dn]', 'CN=localhost', '[ext]', 'subjectAltName=DNS:localhost', '',
  ].join('\n'));
  execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256',
    '-keyout', 'fixture.key', '-out', 'fixture.crt', '-days', '1', '-config', 'fixture.cnf'],
  { cwd: dir, stdio: 'pipe' });
  const key = await readFile(join(dir, 'fixture.key'));
  const cert = await readFile(join(dir, 'fixture.crt'));
  const resetPort = await listen(t, createServer(socket => socket.destroy()));
  const paths = [];
  const tlsPort = await listen(t, https.createServer({ key, cert }, (req, res) => {
    paths.push(req.url);
    assert.equal(req.method, 'GET');
    if (paths.length === 1) {
      res.writeHead(200, { 'content-length': '256' });
      res.write('discard this truncated body');
      setTimeout(() => res.destroy(), 10);
    } else {
      res.end(req.url.endsWith('.sha1') ? 'a'.repeat(40) : '<metadata><version>26.3.0.109</version></metadata>');
    }
  }));
  const nativeRequest = https.request;
  const pins = [];
  let certificate = 'trusted';
  t.mock.method(https, 'request', (opts, callback) => {
    assert.equal(opts.hostname, host);
    assert.equal(opts.servername, host);
    assert.equal(opts.method, certificate === 'post-reset' ? 'POST' : 'GET');
    assert.notEqual(opts.rejectUnauthorized, false);
    if (opts.method === 'GET') assert.ok(opts.timeout > 0 && opts.timeout <= 12_000);
    opts.lookup(host, { all: true }, (error, pinned) => {
      assert.ifError(error);
      assert.equal(pinned.length, 1);
      pins.push(pinned[0].address);
    });
    // Replace only the final socket destination and test trust anchor. The
    // production HTTPS client must still validate the certificate and name.
    return nativeRequest({ ...opts, hostname: '127.0.0.1', port: pins.length === 1 || certificate === 'post-reset' ? resetPort : tlsPort,
      lookup: undefined, servername: certificate === 'wrong-name' ? 'other.test' : 'localhost',
      ca: certificate === 'untrusted' ? [] : [cert], rejectUnauthorized: true }, callback);
  });
  let lookups = 0;
  const result = await neoForge({ gameVersion: '26.3', opts: {
    timeoutMs: 12_000, resolver: async () => answer(++lookups === 2 ? [...addresses].reverse() : addresses),
  } });
  assert.deepEqual(pins, [...addresses, addresses[0]]);
  assert.equal(lookups, 4);
  assert.equal(paths.length, 3);
  assert.equal(paths[0], paths[1]);
  assert.match(paths[0], /maven-metadata\.xml$/);
  assert.match(paths[2], /26\.3\.0\.109-installer\.jar\.sha1$/);
  assert.equal(result.artifact.hashes.sha1, 'a'.repeat(40));
  for (certificate of ['untrusted', 'wrong-name']) {
    const previous = pins.length;
    await assert.rejects(fetchText(url, { ...options, timeoutMs: 12_000 }), sanitized('NETWORK_ERROR'));
    assert.equal(pins.length, previous + 1);
    assert.equal(paths.length, 3);
  }
  // A non-idempotent call through the same raw transport remains one attempt.
  certificate = 'post-reset';
  const before = pins.length;
  await assert.rejects(pinnedHttpsRequest(url, { ...options, method: 'POST', body: '{}' }), { code: 'NETWORK_ERROR' });
  assert.equal(pins.length, before + 1);
});

test('retrying a redirected GET starts at the original URL and uses fresh validated addresses per hop', async () => {
  let lookups = 0;
  const trace = [];
  const target = 'https://' + host + '/redirect';
  const result = await fetchJson(url, {
    ...options, resolver: async () => { lookups++; return answer([addresses[0], addresses[0], addresses[1]]); },
    requestImpl: async (raw, opts) => {
      const [selected] = await opts.resolver(host);
      trace.push([raw, selected.address]);
      if (raw === url) return response('', 302, { location: target });
      if (trace.length === 2) throw reset();
      return response('{"ok":true}');
    },
  });
  assert.equal(lookups, 4);
  assert.deepEqual(trace, [[url, addresses[0]], [target, addresses[0]], [url, addresses[1]], [target, addresses[1]]]);
  assert.deepEqual(result.chain, [url, target]);
  assert.deepEqual(result.json, { ok: true });
});

test('no fallback to a mixed DNS set on a retry, including mapped or expanded private IPv6', async () => {
  for (const privateIp of ['127.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:0:0:1', 'fe80::1']) {
    let lookups = 0;
    let requests = 0;
    await assert.rejects(fetchText(url, {
      ...options, resolver: async () => answer(++lookups === 1 ? addresses : [...addresses, privateIp]),
      requestImpl: async () => { requests++; throw reset(); },
    }), sanitized('PRIVATE_ADDRESS'));
    assert.equal(lookups, 2);
    assert.equal(requests, 1);
  }
});

test('a temporary DNS error can recover; a permanent resolution error is sanitized and final', async () => {
  let reads = 0;
  const opts = { ...options, requestImpl: async () => response('ok') };
  const result = await fetchText(url, { ...opts, resolver: async () => {
    if (++reads === 1) throw reset('EAI_AGAIN');
    return answer(addresses);
  } });
  assert.equal(result.text, 'ok');
  assert.equal(reads, 2);
  reads = 0;
  await assert.rejects(fetchText(url, { ...opts, resolver: async () => { reads++; throw reset('ENOTFOUND'); } }),
    sanitized('DNS_FAILED'));
  assert.equal(reads, 1);
});

test('no retries on HTTP replies, validation errors, hostile redirects, unknown failures or parsed hash errors', async () => {
  for (const [code, factory] of [
    ...[404, 408, 429, 500, 502, 503].map(status => ['HTTP_ERROR', () => response('', status, { 'retry-after': '1' })]),
    ['REDIRECT_BLOCKED', () => response('', 302, { location: 'https://blocked.test/?private-ticket=fixture' })],
    ['REDIRECT_BLOCKED', () => response('', 302, { location: 'http://' + host + '/plain' })],
    ['BAD_JSON', () => response('private-ticket=fixture')],
    ['SIZE_MISMATCH', () => response('{}', 200, { 'content-length': '9' })],
    ['RESPONSE_TOO_LARGE', () => response('a'.repeat(80))],
    ['NETWORK_ERROR', () => { throw reset('UNABLE_TO_VERIFY_LEAF_SIGNATURE'); }],
    ['NETWORK_ERROR', () => { throw reset('ERR_TLS_CERT_ALTNAME_INVALID'); }],
    ['NETWORK_ERROR', () => { throw reset('UNKNOWN_FAILURE'); }],
  ]) {
    let requests = 0;
    await assert.rejects(fetchJson(url, { ...options, maxBytes: 32, requestImpl: async () => { requests++; return factory(); } }),
      sanitized(code));
    assert.equal(requests, 1, code);
  }
  let calls = 0;
  await assert.rejects(neoForge({ gameVersion: '26.3', build: '26.3.0.109', opts: { resolver,
    requestImpl: async () => response(++calls === 1 ? '<metadata/>' : 'bad-hash'),
  } }), { code: 'HASH_MISSING' });
  assert.equal(calls, 2);
});

test('only catalog metadata GETs get retries, with no outer multiplication in Folia', async () => {
  for (const [endpoint, opts] of [
    [url, { retryMetadata: false }],
    ['https://other.test/feed', { allowedHosts: ['other.test'] }],
    [url, { allowedHosts: [host, 'other.test'] }],
  ]) {
    let requests = 0;
    await assert.rejects(fetchJson(endpoint, {
      ...options, ...opts, requestImpl: async () => { requests++; throw reset(); },
    }), sanitized('NETWORK_ERROR'));
    assert.equal(requests, 1);
  }
  let requests = 0;
  const fail = async () => { requests++; throw reset(); };
  for (const input of [{ method: 'POST' }, { body: 'not metadata' }]) {
    await assert.rejects(fetchText(url, { ...options, ...input, requestImpl: fail }), { code: 'BAD_ARGUMENT' });
  }
  assert.equal(requests, 0);
  await assert.rejects(safeGet(url, { ...options, requestImpl: fail }), { code: 'ECONNRESET' });
  assert.equal(requests, 1);
  requests = 0;
  await assert.rejects(listFoliaVersions({ resolver, requestImpl: async raw => {
    if (raw.endsWith('/builds')) return fail();
    return response('{"versions":{"group":["1.21.4"]}}');
  } }), sanitized('NETWORK_ERROR'));
  assert.equal(requests, 3);
});

test('the original deadline covers DNS, backoff, headers and body; late DNS cannot initiate a socket', async () => {
  let resolveDns;
  let reads = 0;
  const lookup = new Promise(resolve => { resolveDns = resolve; });
  await assert.rejects(fetchText(url, { ...options, timeoutMs: 50, resolver: () => lookup,
    requestImpl: async () => { reads++; return response(); },
  }), sanitized('TIMEOUT'));
  resolveDns(answer(addresses));
  await delay(10);
  assert.equal(reads, 0);

  const timeouts = [];
  const body = new PassThrough();
  const started = performance.now();
  await assert.rejects(fetchText(url, { ...options, timeoutMs: 400, requestImpl: async (_, { timeoutMs }) => {
    timeouts.push(timeoutMs);
    if (timeouts.length === 1) throw reset();
    return { status: 200, headers: {}, stream: body };
  } }), sanitized('TIMEOUT'));
  assert.equal(timeouts.length, 2);
  assert.ok(timeouts[0] <= 400 && timeouts[1] < 300);
  assert.ok(performance.now() - started < 1000);
  assert.equal(body.destroyed, true);
});

test('caller abort interrupts each stage without a late retry or exception detail', async () => {
  for (const phase of ['before', 'dns', 'headers', 'body', 'backoff']) {
    const abort = new AbortController();
    let requests = 0;
    const body = new PassThrough();
    const hang = () => new Promise(() => {});
    if (phase === 'before') abort.abort(reset());
    const pending = fetchJson(url, { ...options, signal: abort.signal, timeoutMs: 1500,
      resolver: phase === 'dns' ? hang : resolver, requestImpl: async () => {
        requests++;
        if (phase === 'headers') return hang();
        if (phase === 'backoff') throw reset();
        return { status: 200, stream: body, headers: {} };
      } });
    const stopped = assert.rejects(pending, sanitized('CANCELED'));
    await delay(20);
    abort.abort(reset());
    await stopped;
    if (phase === 'body') assert.equal(body.destroyed, true);
    if (phase === 'backoff') await delay(180);
    assert.equal(requests, ['before', 'dns'].includes(phase) ? 0 : 1);
  }
});

test('cancelled queue workers keep their own cleanup barrier only until the GET deadline', { timeout: 3000 }, async () => {
  const abort = new AbortController();
  let started, finish, calls = 0, waiting = true;
  const entered = new Promise(resolve => { started = resolve; });
  const responsePending = new Promise(resolve => { finish = resolve; });
  const worker = withMetadataCleanup(abort.signal, () => fetchText(url, {
    ...options, signal: abort.signal, timeoutMs: 250,
    requestImpl: async () => { calls++; started(); return responsePending; },
  }));
  const rejected = assert.rejects(worker, sanitized('CANCELED')).then(() => { waiting = false; });
  await entered;
  abort.abort();
  // A different source job must still run, even while this transport hangs.
  const next = new AbortController();
  const result = await withMetadataCleanup(next.signal, () => fetchText(url, {
    ...options, signal: next.signal, requestImpl: async () => response('ready'),
  }));
  assert.equal(result.text, 'ready');
  assert.equal(waiting, true);
  await rejected;
  const late = response('discard');
  finish(late);
  await delay(5);
  assert.equal(late.stream.destroyed, true);
  assert.equal(calls, 1);
});

test('a slow but healthy release redirect is not interrupted at four seconds', { timeout: 15_000 }, async () => {
  const calls = [];
  const { text } = await fetchText(url, { ...options, requestImpl: async (current, { signal, timeoutMs }) => {
    calls.push(new URL(current).pathname);
    assert.ok(timeoutMs > 12_000 && timeoutMs <= 30_000);
    if (calls.length === 1) return response('', 302, { location: '/checksums' });
    await delay(4300, null, { signal });
    return response('verified');
  } });
  assert.equal(text, 'verified');
  assert.deepEqual(calls, ['/test', '/checksums']);
});

test('a hanging TLS/header attempt yields to another IP inside one metadata budget', { timeout: 8000 }, async () => {
  const pins = [];
  const budgets = [];
  let first;
  const { text } = await fetchText(url, { ...options, timeoutMs: 6000,
    requestImpl: async (_, { signal, resolver: pin, timeoutMs }) => {
      const [selected] = await pin(host);
      pins.push(selected.address);
      budgets.push(timeoutMs);
      if (pins.length === 1) {
        first = signal;
        return new Promise(() => {});
      }
      return response('ok');
    } });
  assert.equal(text, 'ok');
  assert.equal(first.aborted, true);
  assert.deepEqual(pins, addresses.slice(0, 2));
  assert.ok(budgets[0] <= 6000 && budgets[1] < 2300);
});
