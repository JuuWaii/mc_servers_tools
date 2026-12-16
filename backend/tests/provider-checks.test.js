import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { SessionStore } from '../auth/sessions.js';
import { ALL_SCOPES, generateToken } from '../auth/token.js';
import { openDatabase } from '../db/database.js';
import { OperationService } from '../runtime/operations.js';
import { createApp } from '../server/app.js';
import { EventBus } from '../server/events.js';
import { TransferCenter } from '../sources/transfer-center.mjs';

const endpoint = '/api/v1/transfers/check-source';
const addresses = [{ address: '93.184.216.34', family: 4 }, { address: '1.1.1.1', family: 4 }];
const catalogs = {
  mojang: ['launchermeta.mojang.com/mc/game/version_manifest_v2.json',
    { latest: { release: '1.21.4' }, versions: [{ type: 'release', id: '1.21.4', url: 'https://ignored.invalid/name' }] }],
  paper: ['fill.papermc.io/v3/projects/paper', { project: { id: 'paper' }, versions: { '1.21': ['1.21.4'] } }],
  fabric: ['meta.fabricmc.net/v2/versions/game', [{ stable: true, version: '1.21.4' }]],
  modrinth: ['api.modrinth.com/v2/search?limit=1&offset=0', { total_hits: 1, hits: [{ project_id: '123456Ab' }] }],
  adoptium: ['api.adoptium.net/v3/assets/latest/21/hotspot?image_type=jdk&vendor=eclipse',
    [{ version: { major: 21 }, vendor: 'eclipse', binary: { image_type: 'jdk', jvm_impl: 'hotspot', package: { size: 42 } } }]],
  forge: ['files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json', { promos: { '1.20.1-latest': '47.4.28' } }],
  neoforge: ['maven.neoforged.net/releases/net/neoforged/neoforge/maven-metadata.xml',
    '<?xml version="1.0" encoding="UTF-8"?>\n<metadata><groupId>net.neoforged</groupId><artifactId>neoforge</artifactId>' +
    '<versioning><versions><version>21.1.268</version></versions></versioning></metadata>'],
};
const sources = Object.keys(catalogs);
function respond(req, res) {
  const [, data] = Object.values(catalogs).find(([path]) => path === req.headers.host + req.url);
  const xml = typeof data === 'string';
  res.setHeader('content-type', xml ? 'application/xml' : 'application/json; charset=utf-8');
  res.end(xml ? data : JSON.stringify(data));
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'blockisle-checks-'));
  const db = openDatabase(join(root, 'db.sqlite'), fileURLToPath(new URL('../db/migrations/', import.meta.url)));
  const tokens = Object.fromEntries(['admin', 'other', 'limited', 'noRead', 'noOperate', 'noAdmin'].map(k => [k, generateToken()]));
  const tokenStore = new SessionStore({ db, staticToken: [
    { token: tokens.admin }, { token: tokens.other }, { token: tokens.limited, instanceIds: ['fixture'] },
    { token: tokens.noRead, scopes: ['operate', 'admin'] }, { token: tokens.noOperate, scopes: ['read', 'admin'] },
    { token: tokens.noAdmin, scopes: ['read', 'operate'] },
  ] });
  const { code } = tokenStore.createPairingCode({ scopes: ALL_SCOPES });
  tokens.paired = tokenStore.redeem({ code, clientName: 'static-local' }).token;
  const bus = new EventBus();
  const transfers = new TransferCenter(root);
  await transfers.initialize();
  const operations = new OperationService({ db, bus, transfers });
  const logs = [];
  const services = { operations, instances: { get() { assert.fail('no instance reads'); } } };
  const remote = 'https://paired.example';
  const { server, activeRequests } = createApp({ config: { dataDir: root, remoteEnabled: true, remoteOrigins: [remote],
    limits: { authFailuresPerMinute: 100, maxBodyBytes: 8192 } }, services, tokenStore, bus,
    logger: { error: (...args) => logs.push(args) } });
  const base = 'http://127.0.0.1:' + await listen(server);
  const calls = [], queries = [];
  // Real REST server, auth, DNS/HTTPS policy and streams. Substitute only
  // the DNS reply and socket so even the retry path stays on loopback.
  const f = { respond, resolve: async () => addresses };
  const upstream = http.createServer((req, res) => f.respond(req, res));
  const port = await listen(upstream);
  const lookup = t.mock.method(dns, 'lookup', async (host, options) => {
    queries.push(host);
    return f.resolve(host, options);
  });
  syncBuiltinESMExports();
  t.mock.method(https, 'request', (options, callback) => {
    options.lookup(options.hostname, {}, (err, ip) => {
      assert.ifError(err);
      calls.push({ ...options, ip });
    });
    const req = http.request({ hostname: '127.0.0.1', port, method: options.method, path: options.path,
      agent: false, headers: options.headers }, callback);
    if (f.transportError) req.destroy(Object.assign(new Error('private-ticket /private/path'), { code: f.transportError }));
    return req;
  });
  t.after(async () => {
    await Promise.all([server, upstream].map(s => new Promise(resolve => {
      s.close(resolve);
      s.closeAllConnections();
    })));
    lookup.mock.restore();
    syncBuiltinESMExports();
    db.close();
    await rm(root, { recursive: true, force: true });
    assert.deepEqual(logs, []);
  });
  async function request({ path = endpoint, method = 'POST', as = 'admin', headers, body, signal } = {}) {
    const res = await fetch(base + path, { method, headers: {
      ...(tokens[as] && { authorization: 'Bearer ' + tokens[as] }), 'content-type': 'application/json',
      'x-request-id': 'private-ticket', ...headers,
    }, body: typeof body === 'string' ? body : JSON.stringify(body), signal });
    const data = await res.json();
    if (path === endpoint) {
      assert.equal(res.headers.get('access-control-allow-origin'), null);
      assert.doesNotMatch(JSON.stringify(data), /private-ticket|\/private\/|127\.0\.0\.1|https?:|\.com|\.net|\.io/);
    }
    return { status: res.status, data };
  }
  const check = (source, opts) => request({ body: { source }, ...opts });
  const list = opts => request({ path: '/api/v1/transfers', method: 'GET', ...opts });
  return Object.assign(f, { calls, queries, remote, request, check, list, tokenStore, operations, services, activeRequests, db });
}

function reported({ status, data }, source, expected = 'ok', retryAfterMs) {
  assert.equal(status, 200, JSON.stringify(data));
  const { elapsedMs, checkedAtMs } = data.result;
  assert.ok(Number.isSafeInteger(elapsedMs) && elapsedMs >= 0);
  assert.ok(Number.isSafeInteger(checkedAtMs) && checkedAtMs > 0 && checkedAtMs <= Date.now());
  assert.deepEqual(data, { result: { source, status: expected, elapsedMs, checkedAtMs, ...(retryAfterMs && { retryAfterMs }) } });
}

test('seven explicitly requested catalogs in pairs, only pinned public metadata, no ambient credentials, queue or storage writes', async t => {
  const f = await setup(t);
  const changes = () => f.db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  const list = await f.list();
  assert.equal(list.data.canCheckSources, true);
  assert.equal(f.queries.length, 0);
  for (let i = 0; i < sources.length; i += 2) {
    await Promise.all(sources.slice(i, i + 2).map(async source => {
      const result = await f.check(source, { headers: { cookie: 'private-ticket', referer: 'https://private.example/',
        'user-agent': 'private-ticket', 'x-identifier': 'private-ticket' } });
      reported(result, source);
    }));
  }
  assert.equal(f.calls.length, 7);
  assert.equal(f.queries.length, 7);
  assert.deepEqual(f.calls.map(call => call.hostname + call.path).sort(), sources.map(k => catalogs[k][0]).sort());
  for (const call of f.calls) {
    assert.equal(call.method, 'GET');
    assert.equal(call.protocol, 'https:');
    assert.equal(call.port, 443);
    assert.equal(call.servername, call.hostname);
    assert.equal(call.ip, addresses[0].address);
    assert.deepEqual(Object.keys(call.headers).sort(), ['accept-encoding', 'host', 'user-agent']);
    assert.doesNotMatch(JSON.stringify(call.headers), /private-ticket|private\.example/);
    assert.ok(call.timeout > 0 && call.timeout <= 12_000);
  }
  assert.deepEqual((await f.list()).data, list.data);
  assert.equal(f.operations.runs.size, 0);
  assert.equal(changes(), before);
});

test('only direct full local static admins may see or use the check; strict path, method, and single-field body', async t => {
  const f = await setup(t);
  for (const opts of [
    ...['limited', 'noAdmin', 'noOperate', 'paired'].map(as => ({ as })),
    { headers: { origin: f.remote } }, { headers: { via: 'gateway' } },
    { headers: { 'x-forwarded-host': 'forwarded.example' } }, { headers: { 'sec-fetch-site': 'cross-site' } },
  ]) {
    const list = await f.list(opts);
    assert.equal(list.status, 200);
    assert.ok(!('canCheckSources' in list.data));
    assert.equal((await f.check('paper', opts)).status, 403);
  }
  assert.equal((await f.check('paper', { as: 'noRead' })).status, 403);
  assert.equal((await f.check('paper', { as: 'anonymous' })).status, 401);
  for (const body of [null, [], {}, { source: false }, { source: ['paper'] }, { source: 'Paper' },
    { source: 'https://api.modrinth.com/v2' }, { source: 'modrinth', query: '' }, { source: 'paper', port: 443 },
    { source: '__proto__' }, { source: 'constructor' }, { source: 'purpur' },
    '{"source":"paper","source":"fabric"}', '{"source":"paper","\\u0073ource":"fabric"}', '{']) {
    assert.equal((await f.request({ body })).status, 400);
  }
  for (const path of [endpoint + '?port=443', endpoint + '/']) {
    assert.equal((await f.check('paper', { path })).status, 400);
  }
  assert.equal((await f.check('paper', { path: endpoint.replace('source', '%73ource') })).status, 404);
  assert.equal((await f.request({ body: ' '.repeat(129) })).status, 413);
  assert.equal((await f.request({ method: 'GET' })).status, 405);
  assert.equal((await f.check('paper', { method: 'PUT' })).status, 405);
  assert.equal((await f.check('paper', { headers: { 'content-type': 'text/plain' } })).status, 400);
  assert.equal((await f.check('paper', { headers: { 'content-encoding': 'gzip' } })).status, 400);
  assert.equal(f.queries.length, 0);
});

test('successful status alone is insufficient for every provider', async t => {
  const f = await setup(t);
  const malformed = {
    mojang: { latest: { release: '1.21.4' }, versions: [{ id: '1.21.4', type: 'snapshot' }] },
    paper: { project: { id: 'folia' }, versions: { '1.21': ['1.21.4'] } },
    fabric: [{ stable: 'true', version: '1.21' }],
    modrinth: { total_hits: 1, hits: [{ project_id: 'private-ticket' }] },
    adoptium: [{ vendor: 'eclipse', version: { major: 21 }, binary: { image_type: 'jdk' } }],
    forge: { promos: { '1.20.1-latest': 'unknown' } },
    neoforge: '<!DOCTYPE metadata SYSTEM "https://ignored.invalid/">' + catalogs.neoforge[1],
  };
  for (const source of sources) {
    f.respond = (_, res) => {
      res.setHeader('content-type', source === 'neoforge' ? 'text/xml' : 'application/json');
      res.end(source === 'neoforge' ? malformed[source] : JSON.stringify(malformed[source]));
    };
    reported(await f.check(source), source, 'invalid');
  }
  assert.equal(f.calls.length, 7);
});

test('rejects error pages, bad encodings, duplicate types, truncated syntax, declared and streamed oversize without retries', async t => {
  const f = await setup(t);
  for (const [source, headers, body] of [
    ['mojang', { 'content-type': 'text/html' }, JSON.stringify(catalogs.mojang[1])],
    ['paper', { 'content-encoding': 'gzip' }, JSON.stringify(catalogs.paper[1])],
    ['fabric', { 'content-type': ['application/json', 'text/html'] }, JSON.stringify(catalogs.fabric[1])],
    ['modrinth', {}, '{"total_hits":1,"hits":['],
    ['adoptium', {}, Buffer.concat([Buffer.from('[{"x":"'), Buffer.of(0xff), Buffer.from('"},' + JSON.stringify(catalogs.adoptium[1][0]) + ']')])],
    ['forge', { 'content-length': 1024 * 1024 }, 'short'],
    ['neoforge', { 'content-type': 'application/xml', 'transfer-encoding': 'chunked' }, catalogs.neoforge[1] + ' '.repeat(256 * 1024)],
  ]) {
    f.respond = (_, res) => res.writeHead(200, { 'content-type': 'application/json', ...headers }).end(body);
    reported(await f.check(source), source, 'invalid');
  }
  assert.equal(f.calls.length, 7);
});

test('no redirects, cooldown for 429/503, no ambiguity between upstream HTTP and local rate limit', async t => {
  const f = await setup(t);
  for (const [source, code, headers, expected, cooldown] of [
    ['mojang', 302, { location: '/private/other.jar' }, 'unavailable'],
    ['paper', 301, { location: 'https://fill-data.papermc.io/private/path' }, 'unavailable'],
    ['fabric', 502, {}, 'unavailable'],
    ['adoptium', 403, {}, 'unavailable'],
    ['modrinth', 429, { 'retry-after': '75' }, 'rate-limited', 75_000],
    ['forge', 503, { 'retry-after': '31' }, 'unavailable', 31_000],
    ['neoforge', 429, { 'retry-after': ['0', 'private-ticket'] }, 'rate-limited', 60_000],
  ]) {
    f.respond = (_, res) => res.writeHead(code, headers).end('private-ticket /private/path');
    reported(await f.check(source), source, expected, cooldown);
    const again = await f.check(source, { as: 'other' });
    assert.equal(again.status, 429);
    assert.equal(again.data.error.code, 'RATE_LIMITED');
  }
  assert.equal(f.calls.length, 7);
  assert.equal(f.queries.length, 7);
  const now = performance.now.bind(performance);
  let offset = 32_000;
  t.mock.method(performance, 'now', () => now() + offset);
  f.respond = respond;
  reported(await f.check('forge'), 'forge');
  assert.equal((await f.check('modrinth')).status, 429);
  offset = 76_000;
  reported(await f.check('modrinth'), 'modrinth');
});

test('refuses mixed DNS, distinguishes certificate rejection, preserves official retry and IP rotation', async t => {
  const f = await setup(t);
  f.resolve = async () => [...addresses, { address: '127.0.0.1', family: 4 }];
  reported(await f.check('mojang'), 'mojang', 'network');
  f.resolve = async () => { throw Object.assign(new Error('/private/path'), { code: 'ENOTFOUND' }); };
  reported(await f.check('modrinth'), 'modrinth', 'network');
  assert.equal(f.calls.length, 0);
  f.resolve = async () => addresses;
  f.transportError = 'ERR_TLS_CERT_ALTNAME_INVALID';
  reported(await f.check('adoptium'), 'adoptium', 'tls');
  f.transportError = 'UNKNOWN_ERROR';
  reported(await f.check('fabric'), 'fabric', 'network');
  assert.equal(f.calls.length, 2);
  f.transportError = null;
  let tries = 0;
  f.respond = (req, res) => {
    if (++tries === 1) return req.socket.destroy();
    if (tries === 2) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"private-ticket":');
      return setImmediate(() => res.destroy());
    }
    respond(req, res);
  };
  reported(await f.check('paper'), 'paper');
  assert.deepEqual(f.calls.slice(2).map(call => call.ip), [addresses[0].address, addresses[1].address, addresses[0].address]);
  f.respond = (req, res) => res.destroy();
  reported(await f.check('forge'), 'forge', 'network');
  assert.equal(f.calls.length, 8);
});

test('two slots across local sessions, no duplication, aborted body closes upstream and releases only its slot', { timeout: 5000 }, async t => {
  const f = await setup(t);
  const reached = Promise.withResolvers(), closed = Promise.withResolvers();
  let paper, fabric;
  f.respond = (req, res) => {
    if (req.headers.host === 'fill.papermc.io') {
      paper = res;
      res.once('close', closed.resolve);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"private-ticket":');
    } else if (req.headers.host === 'meta.fabricmc.net') {
      fabric = () => respond(req, res);
    } else return respond(req, res);
    if (paper && fabric) reached.resolve();
  };
  const abort = new AbortController();
  const a = f.check('paper', { signal: abort.signal });
  const b = f.check('fabric', { as: 'other' });
  await reached.promise;
  assert.equal((await f.check('paper', { as: 'other' })).status, 429);
  assert.equal((await f.check('forge')).status, 429);
  assert.equal(f.calls.length, 2);
  assert.deepEqual((await f.list()).data.items, []);
  const rejected = assert.rejects(a, { name: 'AbortError' });
  abort.abort();
  await Promise.all([rejected, closed.promise]);
  assert.equal((await f.check('paper')).status, 429);
  reported(await f.check('forge'), 'forge');
  fabric();
  reported(await b, 'fabric');
  assert.equal(f.calls.length, 3);
});

test('a disconnected client cannot open a socket from a late DNS answer', { timeout: 5000 }, async t => {
  const f = await setup(t);
  const reached = Promise.withResolvers(), finish = Promise.withResolvers();
  f.resolve = () => { reached.resolve(); return finish.promise; };
  const abort = new AbortController();
  const pending = f.check('paper', { signal: abort.signal });
  await reached.promise;
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  while (f.activeRequests()) await turn();
  finish.resolve(addresses);
  await turn();
  assert.equal(f.calls.length, 0);
});

test('live caller and transfer center checked after DNS and again after receiving a valid result', async t => {
  const f = await setup(t);
  const original = f.tokenStore.staticStore;
  f.resolve = async () => { f.tokenStore.staticStore = null; return addresses; };
  assert.equal((await f.check('paper')).status, 401);
  assert.equal(f.calls.length, 0);
  f.tokenStore.staticStore = original;
  f.resolve = async () => addresses;
  f.respond = (req, res) => { f.tokenStore.staticStore = null; respond(req, res); };
  assert.equal((await f.check('fabric')).status, 401);
  f.tokenStore.staticStore = original;
  f.respond = (req, res) => { f.services.operations.transfers.closing = true; respond(req, res); };
  assert.equal((await f.check('forge')).status, 409);
  assert.ok(!('canCheckSources' in (await f.list()).data));
  assert.equal(f.calls.length, 2);
});

test('one 12 second budget covers a hung directory response and closes the upstream', { timeout: 5000 }, async t => {
  const f = await setup(t);
  const started = Promise.withResolvers(), closed = Promise.withResolvers();
  f.respond = (_, res) => {
    res.once('close', closed.resolve);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('[', started.resolve);
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const check = f.check('fabric');
    await started.promise;
    await turn();
    t.mock.timers.tick(12_000);
    reported(await check, 'fabric', 'timeout');
    await closed.promise;
    assert.equal(f.calls.length, 1);
  } finally { t.mock.timers.reset(); }
});

function corePreview(f, source = 'neoforge', as = 'admin') {
  f.services.instances.get = id => ({ id });
  f.services.instanceService = { getOrThrow: id => ({ id, mcVersion: '26.3', isolation: { rootDir: '/private/synthetic' } }) };
  return f.request({ path: '/api/v1/instances/test/core/plan', as, body: {
    source, gameVersion: '26.3', build: '26.3.0.109',
  } });
}

function fabricComponent(f) {
  const id = 'b005af67-cf62-4969-a104-098c667806fb';
  f.services.instances.get = id => ({ id });
  f.services.instanceService = { getOrThrow: id => ({ id, mcVersion: '1.21.4', state: 'stopped',
    core: { type: 'fabric' }, isolation: { rootDir: '/private/synthetic' } }) };
  const body = { source: 'modrinth', kind: 'mod', projectIdOrSlug: 'Project1', versionId: 'Version1' };
  const plan = (options = {}) => f.request({ path: '/api/v1/instances/' + id + '/components/plan', body, ...options });
  const search = signal => f.request({ method: 'GET', signal, path: '/api/v1/sources/marketplace?kind=mod&verifyRelease=1&instanceId=' +
    id + '&q=private-ticket' });
  return { plan, search };
}

test('Modrinth pinned component plan identifies project transport failures without inventing upstream HTTP', async t => {
  const f = await setup(t);
  const { plan } = fabricComponent(f);
  assert.equal((await plan({ as: 'noOperate' })).status, 403);
  assert.equal((await plan({ as: 'limited' })).status, 403);
  assert.equal(f.queries.length, 0);
  for (const [transport, reason, code, attempts] of [
    ['ENOTFOUND', 'dns', 'DNS_FAILED', 0],
    ['CERT_HAS_EXPIRED', 'tls', 'NETWORK_ERROR', 1],
    ['ETIMEDOUT', 'timeout', 'NETWORK_ERROR', 3],
    ['ECONNRESET', 'network', 'NETWORK_ERROR', 3],
  ]) {
    f.resolve = async () => {
      if (transport === 'ENOTFOUND') throw Object.assign(new Error('private-ticket'), { code: transport });
      return addresses;
    };
    f.transportError = transport;
    const before = f.calls.length;
    const result = await plan();
    assert.equal(result.status, 500);
    const { error } = result.data;
    assert.equal(error.code, code);
    assert.deepEqual(error.details, { source: 'modrinth', step: 'project', reason });
    assert.match(error.message, /Modrinth.*项目资料/);
    assert.doesNotMatch(JSON.stringify(result), /private|Project1|Version1|https?:|\.com|\.jar|上游返回|502/);
    assert.equal(f.calls.length - before, attempts);
  }
  assert.ok(f.calls.every(c => c.hostname === 'api.modrinth.com' && c.path === '/v2/project/Project1'));
  assert.equal(f.operations.runs.size, 0);
});

test('Modrinth version list carries only verified status and wait through the component plan', async t => {
  const f = await setup(t);
  const { plan } = fabricComponent(f);
  for (const [status, wait, retryAfterMs] of [[429, '21', 21000], [503, ['1', '3']], [502, '15'], [429, 'private-ticket']]) {
    f.respond = (req, res) => req.url === '/v2/project/Project1' ? res.end('{"id":"Project1"}')
      : res.writeHead(status, { 'retry-after': wait }).end('private-ticket /private/path');
    const before = f.calls.length;
    const result = await plan();
    assert.equal(result.status, 500);
    const { error } = result.data;
    assert.equal(error.code, 'HTTP_ERROR');
    assert.deepEqual(error.details, { source: 'modrinth', step: 'versions', reason: 'http',
      upstreamStatus: status, ...(retryAfterMs && { retryAfterMs }) });
    assert.match(error.message, /Modrinth.*版本目录.*上游返回 HTTP/);
    if (retryAfterMs) assert.match(error.message, /21 秒/);
    assert.doesNotMatch(JSON.stringify(result), /private|Project1|Version1|https?:|\.com/);
    assert.equal(f.calls.length - before, 2);
    assert.match(f.calls.at(-1).path, /^\/v2\/project\/Project1\/version\?/);
  }
  f.respond = (_, res) => res.writeHead(302, { location: 'https://untrusted.invalid/private-ticket' }).end();
  const blocked = await plan();
  assert.deepEqual(blocked.data.error.details, { source: 'modrinth', step: 'project', reason: 'policy' });
  assert.doesNotMatch(JSON.stringify(blocked), /private|untrusted/);
  assert.ok(!f.queries.includes('untrusted.invalid'));
});

test('a malformed legacy Modrinth descriptor keeps the route code but not the filename or parser error', async t => {
  const f = await setup(t);
  const { plan } = fabricComponent(f);
  for (const [file, code] of [[{ filename: 'private-ticket.jar' }, 'HASH_MISSING'], [null, 'COMPONENT_ERROR']]) {
    f.respond = (req, res) => res.end(JSON.stringify(req.url === '/v2/project/Project1'
      ? { id: 'Project1', project_type: 'mod' } : [{ id: 'Version1', files: [file] }]));
    const { status, data } = await plan();
    assert.equal(status, 500);
    assert.equal(data.error.code, code);
    assert.deepEqual(data.error.details, { source: 'modrinth', step: 'versions', reason: 'invalid' });
    assert.doesNotMatch(JSON.stringify(data), /private|Project1|Version1|filename|TypeError|Cannot read/);
  }
});

function searchHits(res) {
  const hits = Array.from({ length: 9 }, (_, i) => ({ project_id: 'Project' + i, server_side: 'required' }));
  res.end(JSON.stringify({ hits, total_hits: hits.length }));
}

test('marketplace returns only verified matches and a safe partial diagnostic on upstream cooldown', async t => {
  const f = await setup(t);
  const { search } = fabricComponent(f);
  f.respond = (req, res) => {
    if (req.url.startsWith('/v2/search?')) return searchHits(res);
    if (req.url.includes('Project1')) return res.writeHead(503, { 'retry-after': '71' }).end('private-ticket');
    if (req.url.includes('Project2')) return res.writeHead(429).end('private-ticket');
    if (req.url.includes('Project3')) return res.end('[]');
    res.end(JSON.stringify([{ id: 'Version0', loaders: ['fabric'], game_versions: ['1.21.4'],
      files: [{ filename: 'private-ticket.jar', hashes: { sha1: 'a'.repeat(40), sha512: 'b'.repeat(128) } }] }]));
  };
  const { status, data } = await search();
  assert.equal(status, 200);
  assert.equal(f.calls.length, 5);
  assert.deepEqual(data.results.map(row => row.id), ['Project0']);
  assert.equal(data.incomplete, true);
  assert.deepEqual(data.verificationIssue, { source: 'modrinth', step: 'versions', reason: 'http',
    upstreamStatus: 503, retryAfterMs: 71000 });
  assert.doesNotMatch(JSON.stringify(data), /private-ticket|\.jar|https?:|Project[1-8]/);
});

test('disconnecting a marketplace client releases the active wave without starting another', { timeout: 5000 }, async t => {
  const f = await setup(t);
  const { search } = fabricComponent(f);
  const started = Promise.withResolvers(), closed = Promise.withResolvers();
  let active = 0;
  f.respond = (req, res) => {
    if (req.url.startsWith('/v2/search?')) return searchHits(res);
    res.once('close', () => { if (!--active) closed.resolve(); });
    res.write('[');
    if (++active === 4) started.resolve();
  };
  const abort = new AbortController();
  const pending = search(abort.signal);
  await started.promise;
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await closed.promise;
  assert.equal(active, 0);
  assert.equal(f.calls.length, 5);
});

test('Modrinth search and failed release checks keep separate evidence, even for multiple upstream replies', async t => {
  const f = await setup(t);
  const { search } = fabricComponent(f);
  f.respond = (_, res) => res.writeHead(429, { 'retry-after': '12' }).end('private-ticket');
  const error = feedback(await search(), 'HTTP_ERROR', { source: 'modrinth', step: 'search',
    reason: 'http', upstreamStatus: 429, retryAfterMs: 12000 });
  assert.deepEqual(error.detail, { status: 429 });
  assert.match(error.message, /Modrinth.*搜索结果/);
  f.respond = (req, res) => {
    if (req.url.startsWith('/v2/search?')) return res.end(JSON.stringify({ hits: [
      { project_id: 'Project1' }, { project_id: 'Project2' }, { project_id: 'Project3' },
    ], total_hits: 3 }));
    if (req.url.includes('Project1')) return res.end('private-ticket');
    if (req.url.includes('Project2')) return res.writeHead(503, { 'retry-after': '19' }).end();
    return res.writeHead(429, { 'retry-after': '6' }).end();
  };
  feedback(await search(), 'MARKETPLACE_RELEASES_UNAVAILABLE', { source: 'modrinth', step: 'versions',
    reason: 'http', upstreamStatus: 503, retryAfterMs: 19000 });
  assert.equal(f.calls.length, 5);
  f.respond = (_, res) => res.end('{"hits":"private-ticket"}');
  feedback(await search(), 'SOURCE_ERROR', { source: 'modrinth', step: 'search', reason: 'invalid' });

  // A user catalog may have the same name and even the same host.
  f.services.instances.db = f.db;
  f.respond = (_, res) => res.writeHead(429, { 'retry-after': '12' }).end('private-ticket');
  const custom = await f.request({ path: '/api/v1/sources/custom', body: { name: 'Modrinth', kinds: ['mod'],
    manifestUrl: 'https://api.modrinth.com/private-ticket', trustConfirmed: true } });
  assert.equal(custom.data.error.code, 'CUSTOM_SOURCE_MANIFEST_FETCH_FAILED');
  assert.doesNotMatch(JSON.stringify(custom), /details|private|modrinth/i);
});

function feedback({ status, data }, code, expected) {
  assert.equal(status, 502);
  assert.equal(data.error.code, code);
  assert.deepEqual(data.error.details, expected);
  assert.doesNotMatch(JSON.stringify(data.error), /private-ticket|\/private\/|127\.0\.0\.1|https?:|\.com|\.net|\.io/);
  return data.error;
}

test('NeoForge preview distinguishes catalog transport, real HTTP replies, and installer checksum failures', async t => {
  const f = await setup(t);
  assert.equal((await corePreview(f, 'neoforge', 'noOperate')).status, 403);
  assert.equal((await corePreview(f, 'neoforge', 'limited')).status, 403);
  assert.equal(f.queries.length, 0);
  const catalog = { source: 'neoforge', step: 'versions' };
  f.transportError = 'ECONNRESET';
  const reset = feedback(await corePreview(f), 'NETWORK_ERROR', { ...catalog, reason: 'network' });
  assert.match(reset.message, /NeoForge.*版本目录/);
  assert.doesNotMatch(reset.message, /502|HTTP/);
  assert.equal(reset.detail, null);
  assert.equal(f.calls.length, 3);
  f.transportError = 'CERT_HAS_EXPIRED';
  feedback(await corePreview(f), 'NETWORK_ERROR', { ...catalog, reason: 'tls' });
  f.transportError = null;
  f.respond = (_, res) => res.writeHead(502).end('private-ticket');
  const http = feedback(await corePreview(f), 'HTTP_ERROR', { ...catalog, reason: 'http', upstreamStatus: 502 });
  assert.deepEqual(http.detail, { status: 502 });
  assert.match(http.message, /上游.*502/);
  assert.equal(f.calls.length, 5);

  const checksum = { source: 'neoforge', step: 'checksum' };
  for (const [status, value, wait] of [[429, '17', 17000], [503, ['1', '20']], [503, 'private-ticket'], [500, '10']]) {
    f.respond = (req, res) => req.url.endsWith('.sha1')
      ? res.writeHead(status, { 'retry-after': value }).end('private-ticket /private/path')
      : respond(req, res);
    const before = f.calls.length;
    const error = feedback(await corePreview(f), 'HTTP_ERROR', {
      ...checksum, reason: 'http', upstreamStatus: status, ...(wait && { retryAfterMs: wait }),
    });
    assert.match(error.message, /NeoForge.*校验文件/);
    if (wait) assert.match(error.message, /17 秒/);
    assert.equal(f.calls.length - before, 2);
  }
  f.respond = (req, res) => req.url.endsWith('.sha1') ? res.end('private-ticket /private/path') : respond(req, res);
  feedback(await corePreview(f), 'HASH_MISSING', { ...checksum, reason: 'invalid' });
  assert.equal(f.operations.runs.size, 0);
});

test('version picker and library preserve error codes, reject unsafe replies and keep successful fallback behavior', async t => {
  const f = await setup(t);
  const get = path => f.request({ path: '/api/v1/' + path, method: 'GET', headers: { 'x-request-id': 'fixture' } });
  const versions = s => get('core-versions?source=' + s);
  f.resolve = async () => { throw Object.assign(new Error('private-ticket'), { code: 'ENOTFOUND' }); };
  for (const source of ['mojang', 'paper', 'folia', 'purpur', 'fabric', 'forge', 'neoforge']) {
    feedback(await versions(source), 'CORE_VERSION_CATALOG_UNAVAILABLE', { source, step: 'versions', reason: 'dns' });
  }
  assert.equal(f.calls.length, 0);
  assert.equal((await versions('custom')).status, 400);
  f.resolve = async () => addresses;
  f.respond = (_, res) => res.end('private-ticket');
  feedback(await versions('paper'), 'CORE_VERSION_CATALOG_UNAVAILABLE', { source: 'paper', step: 'versions', reason: 'invalid' });
  f.respond = respond;
  assert.deepEqual((await versions('paper')).data.versions, ['1.21.4']);

  const builds = () => get('sources/core-library/builds?source=paper&gameVersion=1.21.4');
  f.respond = (_, res) => res.writeHead(503, { 'retry-after': '33' }).end('private-ticket');
  feedback(await builds(), 'CORE_LIBRARY_BUILDS_UNAVAILABLE',
    { source: 'paper', step: 'builds', reason: 'http', upstreamStatus: 503, retryAfterMs: 33000 });
  f.respond = (_, res) => res.writeHead(404).end();
  assert.deepEqual((await builds()).data.builds, []);
  f.respond = (req, res) => req.url.endsWith('/builds')
    ? res.writeHead(302, { location: 'https://untrusted.invalid/private/private-ticket' }).end() : respond(req, res);
  const plan = await f.request({ path: '/api/v1/sources/core-library/plan',
    body: { source: 'paper', gameVersion: '1.21.4', build: '232' } });
  feedback(plan, 'CORE_LIBRARY_PLAN_UNAVAILABLE', { source: 'paper', step: 'builds', reason: 'policy' });
  assert.ok(!f.queries.includes('untrusted.invalid'));
});

test('only the active built-in metadata step contributes evidence to a core plan', async t => {
  const f = await setup(t);
  const fail = res => res.writeHead(503).end('private-ticket');
  for (const [source, step, first] of [
    ['mojang', 'version', { versions: [{ id: '26.3', url: 'https://piston-meta.mojang.com/private/private-ticket' }] }],
    ['paper', 'builds', { versions: { current: ['26.3'] } }],
    ['folia', 'builds', { versions: { current: ['26.3'] } }],
    ['purpur', 'build', { versions: ['26.3'] }],
    ['fabric', 'installers', [{ loader: { stable: true, version: '0.19.0' } }]],
    ['forge', 'checksum', { promos: {} }],
  ]) {
    let calls = 0;
    f.respond = (_, res) => ++calls === 1 ? res.end(JSON.stringify(first)) : fail(res);
    feedback(await corePreview(f, source), 'HTTP_ERROR', { source, step, reason: 'http', upstreamStatus: 503 });
    assert.equal(calls, 2);
  }
  f.respond = (_, res) => fail(res);
  feedback(await corePreview(f, 'fabric'), 'HTTP_ERROR',
    { source: 'fabric', step: 'loaders', reason: 'http', upstreamStatus: 503 });
  assert.equal((await corePreview(f, 'custom')).data.error.details, undefined);
  assert.equal((await f.list()).data.items.length, 0);
});

test('a stalled catalog body reports a local timeout, never an upstream HTTP error', { timeout: 5000 }, async t => {
  const f = await setup(t);
  const started = Promise.withResolvers(), closed = Promise.withResolvers();
  f.respond = (_, res) => {
    res.once('close', closed.resolve);
    res.write('<metadata>', started.resolve);
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pending = corePreview(f);
    await started.promise;
    await turn();
    t.mock.timers.tick(30_000);
    feedback(await pending, 'TIMEOUT', { source: 'neoforge', step: 'versions', reason: 'timeout' });
    await closed.promise;
    assert.equal(f.calls.length, 1);
  } finally { t.mock.timers.reset(); }
});

test('a missing build keeps the old supported versions without echoing untrusted input', async t => {
  const f = await setup(t);
  f.respond = (req, res) => req.url.endsWith('/builds') ? res.writeHead(404).end('private-ticket')
    : res.end(JSON.stringify({ versions: { group: ['26.3', '1.21.4', 'private-ticket', 'https://untrusted.invalid/'] } }));
  const missing = await corePreview(f, 'paper');
  assert.equal(missing.status, 404);
  const { error } = missing.data;
  assert.equal(error.code, 'VERSION_NOT_FOUND');
  assert.deepEqual(error.detail, { project: 'paper', requested: '26.3', supportedVersions: ['26.3', '1.21.4'], reason: 'no-builds' });
  assert.deepEqual(error.details, { source: 'paper', step: 'builds', reason: 'http', upstreamStatus: 404 });
  assert.doesNotMatch(JSON.stringify(error), /private-ticket|https:/);
  const unknown = await corePreview(f, 'https://untrusted.invalid/private-ticket');
  assert.equal(unknown.data.error.code, 'UNSUPPORTED_SOURCE');
  assert.doesNotMatch(JSON.stringify(unknown.data), /private-ticket|https:|"details"/);
  assert.equal(f.calls.length, 2);
  f.respond = (_, res) => res.end('{"versions":{"private-ticket":true}}');
  const malformed = await corePreview(f, 'mojang');
  assert.equal(malformed.data.error.code, 'SOURCE_ERROR');
  assert.match(malformed.data.error.message, /无法核验/);
  assert.doesNotMatch(JSON.stringify(malformed.data), /TypeError|private-ticket|upstreamStatus/);
});

test('a failed optional Mojang lookup leaves a successful core plan usable', async t => {
  const f = await setup(t);
  f.respond = (req, res) => {
    if (req.headers.host === 'launchermeta.mojang.com') return res.writeHead(503).end('private-ticket');
    if (req.url.endsWith('.sha1')) return res.end('a'.repeat(40));
    respond(req, res);
  };
  const { status, data } = await corePreview(f);
  assert.equal(status, 200);
  assert.equal(data.plan.source, 'neoforge');
  assert.ok(data.plan.warnings.some(warning => warning.code === 'JAVA_MAJOR_UNKNOWN'));
  assert.equal(f.calls.length, 3);
  assert.doesNotMatch(JSON.stringify(data), /private-ticket|upstreamStatus|retryAfterMs/);
});
