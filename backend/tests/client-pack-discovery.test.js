import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import dns from 'node:dns/promises';
import { EventEmitter, once } from 'node:events';
import https from 'node:https';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SessionStore } from '../auth/sessions.js';
import { loadConfig } from '../core/config.js';
import { openDatabase } from '../db/database.js';
import { AuditRepository, InstanceRepository } from '../db/repositories.js';
import { InstanceService } from '../runtime/instance-service.js';
import { clientArchive } from '../runtime/client-pack/archive.js';
import { createApp } from '../server/app.js';
import { EventBus } from '../server/events.js';
import { zip } from './fixtures/component-audit.js';
import { modrinthLoopback } from './fixtures/modrinth-loopback.js';

const hash = (bytes, algo = 'sha256') => createHash(algo).update(bytes).digest('hex');
const preview = { action: 'preview' };
const lookup = snapshot => ({ action: 'lookup', snapshot, consent: true });
const files = { source: 'modrinth', step: 'files', action: 'lookup' };
const base = id => '/instances/' + id + '/client-pack';
const remote = 'https://remote.example';
const json = (res, data) => {
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
};

function mod(i, fabric = false) {
  const suffix = String(i).padStart(7, '0');
  const project = 'P' + suffix, id = 'V' + suffix;
  const bytes = fabric ? zip([['fabric.mod.json', JSON.stringify({ id: 'test_' + suffix, environment: '*' })]]) :
    Buffer.from('PRIVATE-CONTENT-' + suffix);
  const hashes = { sha1: hash(bytes, 'sha1'), sha512: hash(bytes, 'sha512') };
  const file = { size: bytes.length, filename: 'public.jar', hashes,
    url: 'https://cdn.modrinth.com/data/' + project + '/versions/' + id + '/public.jar' };
  return { bytes, file, key: hashes.sha512, row: { id, status: 'listed', project_id: project, files: [file],
    loaders: [fabric ? 'fabric' : 'forge'], game_versions: ['1.21.4'], dependencies: [] } };
}

async function fixture(t, core = 'forge') {
  const dataDir = await mkdtemp(join(tmpdir(), 'discovery-test-'));
  const config = { ...loadConfig({ MC001_DATA_DIR: dataDir }), remoteEnabled: true, remoteOrigins: [remote] };
  const db = openDatabase(config.dbFile, fileURLToPath(new URL('../db/migrations/', import.meta.url)));
  const bus = new EventBus();
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir });
  const create = name => instanceService.create({ core, name, mcVersion: '1.21.4',
    loaderVersion: core === 'forge' ? '54.0.1' : '0.16.10' }).id;
  const a = create('PRIVATE-1'), b = create('PRIVATE-2');
  const root = instances.get(a).rootDir;
  const put = async (item, name = 'PRIVATE.jar', id = a) => {
    const path = join(instances.get(id).rootDir, 'mods', name);
    await writeFile(path, item.bytes);
    return path;
  };
  const token = randomBytes(32).toString('hex');
  const tokenStore = new SessionStore({ db, staticToken: token });
  const services = { instances, instanceService, audit };
  const errors = [];
  const { server } = createApp({ config, bus, services, tokenStore, logger: { error: (...args) => errors.push(args) } });
  const start = async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  };
  const close = () => new Promise(resolve => server.close(resolve));
  await start();
  t.after(async () => {
    await close();
    db.close();
    await rm(dataDir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  const sent = [];
  const ctx = { a, b, root, dataDir, db, bus, services, put, create, tokenStore,
    restart: async () => { await close(); await start(); },
    respond: (_req, res) => json(res, {}) };
  const requests = await modrinthLoopback(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    sent.push({ method: req.method, url: req.url, headers: req.headers, raw });
    await ctx.respond(req, res, raw ? JSON.parse(raw) : null);
  });
  const api = (path, { body, headers = {}, signal, method = body == null ? 'GET' : 'POST' } = {}) =>
    fetch('http://127.0.0.1:' + server.address().port + '/api/v1' + path, {
      method, signal, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : body == null ? undefined : JSON.stringify(body),
    });
  const call = async (body, status = 200, { id = a, suffix = '', ...options } = {}) => {
    const res = await api(base(id) + '/discover' + suffix, { body, ...options });
    const raw = await res.text();
    assert.equal(res.status, status, raw);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.doesNotMatch(raw, /PRIVATE|discovery-test-|\.jar|[a-f0-9]{128}|https?:|\/Users\//i);
    if (status !== 200) assert.doesNotMatch(raw, /[0-9a-f]{40}/);
    const result = JSON.parse(raw);
    if (status !== 200) return result.error;
    assert.deepEqual(Object.keys(result), ['discovery']);
    return result.discovery;
  };
  return Object.assign(ctx, { token, sent, requests, api, call, snapshot: async () => (await call(preview)).snapshot });
}

test('only a direct unrestricted static admin can see or use discovery, even when remote access is enabled', async t => {
  const f = await fixture(t);
  const meta = async headers => (await (await f.api('/meta', { headers })).json()).capabilities;
  assert.equal((await meta({})).clientPackDiscovery, true);
  const remoteAdmin = f.tokenStore.redeem(f.tokenStore.createPairingCode({ scopes: ['admin', 'read', 'operate'] }));
  for (const headers of [{ authorization: 'Bearer ' + remoteAdmin.token }, { origin: remote },
    { 'x-forwarded-for': '127.0.0.1' }, { via: 'proxy' }, { 'x-real-ip': '127.0.0.1' }]) {
    assert.equal(Object.hasOwn(await meta(headers), 'clientPackDiscovery'), false);
    await f.call(preview, 403, { headers });
    await f.call(preview, 403, { id: randomUUID(), headers });
  }
  const verify = f.tokenStore.verify.bind(f.tokenStore);
  for (const change of [{ instanceIds: [f.a] }, { scopes: ['read', 'operate'] }, { scopes: ['admin', 'read'] }]) {
    f.tokenStore.verify = header => ({ ...verify(header), ...change });
    assert.equal(Object.hasOwn(await meta({}), 'clientPackDiscovery'), false);
    await f.call(preview, 403);
  }
  f.tokenStore.verify = verify;
  await f.call(preview, 401, { headers: { authorization: '' } });
  await f.call(preview, 404, { id: randomUUID() });
  assert.equal(f.requests.length, 0);
});

test('strict explicit consent, no implicit requests, no injected identifiers, hashes, endpoints or ambiguous JSON', async t => {
  const f = await fixture(t);
  await f.put(mod(1));
  const { snapshot, count } = await f.call(preview);
  assert.match(snapshot, /^[a-f0-9]{64}$/);
  assert.equal(count, 1);
  const valid = lookup(snapshot);
  await f.call(undefined, 405);
  await f.call(preview, 400, { suffix: '?action=lookup' });
  await f.call(preview, 400, { suffix: '/' });
  await f.call(preview, 413, { body: ' '.repeat(513) });
  for (const headers of [{ 'content-type': 'text/plain' }, { 'content-encoding': 'identity' },
    { cookie: 'PRIVATE' }, { range: 'bytes=0-' }]) await f.call(preview, 400, { headers });
  for (const body of ['', 'null', '[]', '{', {}, { ...preview, consent: true }, { ...valid, consent: 1 },
    { ...valid, consent: false }, { ...valid, action: 'other' }, { action: 'lookup', snapshot },
    { ...valid, snapshot: ['x'] }, { ...valid, snapshot: 'A'.repeat(64) },
    { ...valid, url: 'https://example.invalid' }, { ...valid, hashes: [mod(2).key] },
    '{"action":"lookup","consent":false,"cons\\u0065nt":true,"snapshot":"' + snapshot + '"}']) {
    await f.call(body, 400);
  }
  await f.call(lookup('0'.repeat(64)), 409, { headers: { 'x-request-id': snapshot } });
  assert.equal((await (await f.api(base(f.a))).json()).code, 'SOURCE');
  assert.equal((await f.api(base(f.a) + '/download')).status, 409);
  assert.equal((await f.api(base(f.a) + '/reference', { body: valid })).status, 400);
  assert.equal((await f.api('/instances/' + f.a + '/pack-shares', { body: valid })).status, 400);
  assert.equal(f.requests.length, 0);
});

test('a renamed manual Fabric mod sends only its digest once, never managed/disabled files, and still needs a new reference check', async t => {
  const f = await fixture(t, 'fabric');
  const manual = mod(1, true), managed = mod(2, true), off = mod(3, true);
  await f.put(manual, 'PRIVATE-original.jar');
  await f.put(managed, 'managed.jar');
  await f.put(off, 'off.jar.disabled');
  const index = join(f.root, '.mc-components', 'index.json');
  await mkdir(join(f.root, '.mc-components'));
  const entry = (item, path, enabled) => ({
    path, enabled, kind: 'mod', source: 'modrinth', size: item.bytes.length, sha256: hash(item.bytes),
    artifact: { url: item.file.url, upstream: { versionId: item.row.id } }, project: { id: item.row.project_id },
  });
  await writeFile(index, JSON.stringify({ schemaVersion: 1, components: {
    known: entry(managed, 'mods/managed.jar', true), off: entry(off, 'mods/off.jar.disabled', false),
  } }));
  const before = await readFile(index);
  const tree = await readdir(f.root, { recursive: true });
  const events = f.bus.seq, audits = f.services.audit.list().length;
  const result = await f.call(preview);
  assert.deepEqual(Object.keys(result).sort(), ['count', 'snapshot']);
  assert.equal(result.count, 1);
  assert.equal(f.requests.length, 0);
  f.respond = (_req, res) => json(res, { [manual.key]: manual.row });
  assert.deepEqual(await f.call(lookup(result.snapshot)), { count: 1, versions: [manual.row.id], unmatched: 0 });
  await f.call(lookup(result.snapshot), 409);
  assert.equal(f.sent.length, 1);
  const [{ method, url, headers, raw }] = f.sent;
  assert.equal(method, 'POST');
  assert.equal(url, '/v2/version_files');
  assert.equal(headers.host, 'api.modrinth.com');
  assert.equal(headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(raw), { algorithm: 'sha512', hashes: [manual.key] });
  assert.equal(f.requests[0].protocol, 'https:');
  assert.equal(f.requests[0].port, 443);
  assert.equal(f.requests[0].servername, 'api.modrinth.com');
  for (const header of ['cookie', 'authorization', 'referer', 'origin', 'x-request-id']) assert.equal(headers[header], undefined);
  assert.ok(!JSON.stringify(f.sent).includes(f.token));
  assert.deepEqual(await readFile(index), before);
  assert.deepEqual(await readdir(f.root, { recursive: true }), tree);
  assert.equal(f.bus.seq, events);
  assert.equal(f.services.audit.list().length, audits);
  assert.equal((await (await f.api(base(f.a))).json()).code, 'SOURCE');
  assert.equal(f.requests.length, 1);
  f.respond = (req, res) => {
    if (req.url.startsWith('/v2/projects?')) return json(res, [manual, managed].map(item => ({
      id: item.row.project_id, status: 'approved', project_type: 'mod', title: 'Mod', client_side: 'required',
      server_side: 'required', license: { id: 'MIT' },
    })));
    const ids = JSON.parse(new URL(req.url, 'https://localhost').searchParams.get('ids'));
    return json(res, [manual.row, managed.row].filter(row => ids.includes(row.id)));
  };
  const reference = await (await f.api(base(f.a) + '/reference', { body: { versions: [manual.row.id] } })).json();
  assert.equal(reference.ready, true);
  assert.equal(reference.referenceMatches, 1);
  assert.ok(f.sent.slice(1).every(req => req.method === 'GET' && !req.raw && !req.url.includes(manual.key)));
  await f.put(off, 'duplicate.jar');
  assert.equal((await f.call(preview, 409)).details.code, 'DUPLICATE');
});

test('a challenge belongs to this server, actor, session and instance for five minutes; empty inventories grant nothing', async t => {
  const f = await fixture(t);
  const empty = await f.call(preview);
  assert.match(empty.snapshot, /^[a-f0-9]{64}$/);
  assert.equal(empty.count, 0);
  await f.call(lookup(empty.snapshot), 409);
  await f.put(mod(1));
  await f.put(mod(1), 'PRIVATE.jar', f.b);
  const challenge = lookup(await f.snapshot());
  await f.call(challenge, 409, { id: f.b });
  const verify = f.tokenStore.verify.bind(f.tokenStore);
  for (const change of [{ actor: 'new-admin' }, { sessionId: 'new-session' }]) {
    f.tokenStore.verify = header => ({ ...verify(header), ...change });
    await f.call(challenge, 409);
  }
  f.tokenStore.verify = verify;
  const later = Date.now() + 300_001;
  const now = t.mock.method(Date, 'now', () => later);
  assert.equal((await f.call(challenge, 409)).details.code, 'CHANGED');
  now.mock.restore();
  const old = lookup(await f.snapshot());
  await f.restart();
  await f.call(old, 409);
  assert.equal(f.requests.length, 0);
});

test('change of content, name, inode, instance or registration invalidates consent before any POST', async t => {
  const f = await fixture(t);
  const original = await f.put(mod(1));
  const stale = async mutate => {
    const body = lookup(await f.snapshot());
    await mutate();
    assert.equal((await f.call(body, 409)).details.code, 'CHANGED');
    await f.call(body, 409);
  };
  await stale(() => f.put(mod(2)));
  const moved = join(f.root, 'mods', 'PRIVATE-renamed.jar');
  await stale(() => rename(original, moved));
  await stale(async () => {
    const clone = await f.put(mod(2));
    await rename(clone, moved);
  });
  await stale(() => f.db.prepare('UPDATE instance SET loader_version=? WHERE id=?').run('54.0.2', f.a));
  assert.equal(f.requests.length, 0);
});

test('changed or ambiguous import records, duplicate files and links cannot become unregistered inputs', async t => {
  const f = await fixture(t);
  const item = mod(1);
  const file = await f.put(item);
  const record = join(f.root, '.mc-import.json');
  const body = lookup(await f.snapshot());
  await writeFile(record, JSON.stringify({ source: { kind: 'directory' }, files: [
    { path: 'mods/PRIVATE.jar', size: item.bytes.length, sha256: hash(item.bytes) },
  ] }));
  await f.call(body, 409);
  await f.call(preview, 409);
  await writeFile(record, 'null');
  await f.call(preview, 409);
  await rm(record);
  const copy = await f.put(item, 'copy.jar');
  assert.equal((await f.call(preview, 409)).details.code, 'DUPLICATE');
  await rm(copy);
  for (const make of [link, symlink]) {
    await make(file, copy);
    assert.equal((await f.call(preview, 409)).details.code, 'UNSAFE');
    await rm(copy);
  }
  assert.equal(f.requests.length, 0);
});

test('changed file or expired authorization during DNS stops disclosure; private DNS stays blocked', async t => {
  const f = await fixture(t);
  await f.put(mod(1));
  const original = f.tokenStore.verify.bind(f.tokenStore);
  for (const [change, status] of [
    [async () => { await f.put(mod(2)); }, 409],
    [async () => { f.tokenStore.verify = () => null; }, 403],
    [async () => '127.0.0.1', 502],
  ]) {
    dns.lookup.mock.mockImplementation(async () => [{ address: await change() ?? '93.184.216.34', family: 4 }]);
    const error = await f.call(lookup(await f.snapshot()), status);
    if (status === 502) assert.deepEqual(error.details, { ...files, reason: 'policy' });
    else if (status === 403) assert.equal(error.details, undefined);
    else assert.deepEqual(error.details, { code: 'CHANGED' });
    f.tokenStore.verify = original;
  }
  assert.equal(f.requests.length, 0);
});

test('a late DNS resolution cannot send after timeout or keep an export slot', { timeout: 6000 }, async t => {
  const f = await fixture(t);
  await f.put(mod(1));
  const body = lookup(await f.snapshot());
  const started = Promise.withResolvers(), answer = Promise.withResolvers();
  const deadline = new AbortController();
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  const timer = t.mock.method(AbortSignal, 'timeout', ms => ms === 10_000 ? deadline.signal : realTimeout(ms));
  dns.lookup.mock.mockImplementation(async () => {
    started.resolve();
    return answer.promise;
  });
  const pending = f.call(body, 502);
  await started.promise;
  deadline.abort();
  const error = await pending;
  assert.equal(error.code, 'NETWORK');
  assert.deepEqual(error.details, { ...files, reason: 'timeout' });
  timer.mock.restore();
  await f.call(body, 409);
  answer.resolve([{ address: '93.184.216.34', family: 4 }]);
  assert.equal((await f.call(preview)).count, 1);
  assert.equal(f.requests.length, 0);
});

test('lookup distinguishes DNS, certificate, socket timeout and network failures without trusting exception data', async t => {
  const f = await fixture(t);
  await f.put(mod(1));
  for (const [code, reason] of [['ENOTFOUND', 'dns'], ['CERT_HAS_EXPIRED', 'tls'], ['ETIMEDOUT', 'timeout'],
    ['ECONNRESET', 'network']]) {
    const cause = Object.assign(new Error('PRIVATE https://example.invalid/' + f.token), {
      code, status: 503, details: { upstreamStatus: 429, retryAfterMs: 600_000, hash: mod(1).key },
    });
    if (reason === 'dns') dns.lookup.mock.mockImplementationOnce(async () => { throw cause; });
    else if (reason === 'network') f.respond = (_req, res) => res.destroy();
    else https.request.mock.mockImplementationOnce(() => {
      const req = new EventEmitter();
      req.end = () => { req.emit('error', cause); req.emit('close'); };
      return req;
    });
    const body = lookup(await f.snapshot());
    const error = await f.call(body, 502);
    assert.equal(error.code, 'NETWORK');
    assert.deepEqual(error.details, { ...files, reason });
    assert.deepEqual((await f.call(body, 409)).details, { code: 'CHANGED' });
  }
  assert.equal(f.requests.length, 1);
});

test('a local inventory timeout reports the action and never implies an upstream response', async t => {
  const f = await fixture(t);
  await f.put(mod(1));
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => ms === 45_000 ? AbortSignal.abort() : realTimeout(ms));
  const error = await f.call(preview, 502);
  assert.equal(error.code, 'NETWORK');
  assert.deepEqual(error.details, { ...files, action: 'preview', reason: 'timeout' });
  assert.equal(f.requests.length, 0);
});

test('a stalled or disconnected 200 body cannot be mistaken for a complete lookup or an upstream 502', { timeout: 6000 }, async t => {
  const f = await fixture(t);
  await f.put(mod(1));
  const deadline = new AbortController();
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  const timer = t.mock.method(AbortSignal, 'timeout', ms => ms === 10_000 ? deadline.signal : realTimeout(ms));
  for (const reason of ['timeout', 'network']) {
    const closed = Promise.withResolvers();
    f.respond = (_req, res) => {
      res.once('close', () => closed.resolve());
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"PRIVATE":', () => setImmediate(() => reason === 'timeout' ? deadline.abort() : res.destroy()));
    };
    const body = lookup(await f.snapshot());
    const error = await f.call(body, 502);
    assert.equal(error.code, 'NETWORK');
    assert.deepEqual(error.details, { ...files, reason });
    await closed.promise;
    await f.call(body, 409);
    if (reason === 'timeout') timer.mock.restore();
  }
  f.respond = (_req, res) => json(res, {});
  assert.deepEqual(await f.call(lookup(await f.snapshot())), { count: 1, versions: [], unmatched: 1 });
  assert.equal(f.requests.length, 3);
});

test('original mrpack, optional client files and copied registered bytes never enter the hash request', async t => {
  const f = await fixture(t);
  const [installed, optional, manual] = [mod(1), mod(2), mod(3)];
  const row = (item, path, server) => ({
    path, downloads: [item.file.url], fileSize: item.bytes.length, hashes: item.file.hashes,
    env: { client: 'required', server },
  });
  const { archive } = clientArchive({ forge: '54.0.1', minecraft: '1.21.4' },
    [row(installed, 'mods/installed.jar', 'required'), row(optional, 'mods/optional.jar', 'optional')]);
  // Mirror the import route. On macOS tmpdir() may point into /var while
  // the recorded inbox path is under /private/var.
  const path = join(await realpath(f.dataDir), 'imports', 'original.mrpack');
  await mkdir(join(f.dataDir, 'imports'), { recursive: true });
  await writeFile(path, archive);
  await writeFile(join(f.root, '.mc-import.json'), JSON.stringify({
    archiveSha256: hash(archive), source: { kind: 'mrpack', sha256: hash(archive), path },
    files: [{ path: 'mods/installed.jar', size: installed.bytes.length, sha256: hash(installed.bytes) }],
  }));
  await f.put(installed, 'installed.jar');
  await f.put(manual);
  assert.deepEqual(await f.call(lookup(await f.snapshot())), { count: 1, unmatched: 1, versions: [] });
  assert.deepEqual(JSON.parse(f.sent[0].raw).hashes, [manual.key]);
  await f.put(optional, 'PRIVATE-copy.jar');
  assert.equal((await f.call(preview, 409)).details.code, 'DUPLICATE');
  assert.equal(f.requests.length, 1);
});

test('returns unique public versions only, never a filename, a partial digest match, a private or ambiguous release', async t => {
  const f = await fixture(t);
  const items = Array.from({ length: 17 }, (_, i) => mod(i + 1));
  for (const [i, item] of items.entries()) await f.put(item, 'PRIVATE-' + i + '.jar');
  const rows = Object.fromEntries(items.slice(1).map(({ key, row }) => [key, row]));
  items[1].row.status = 'unlisted';
  items[2].row.id = 'PRIVATE-ID';
  items[3].row.project_id = 'Mismatch';
  items[4].file.filename = 'PRIVATE.jar';
  items[5].file.url += '?key=PRIVATE';
  items[6].file.hashes.sha1 = items[0].file.hashes.sha1;
  items[7].file.size++;
  items[8].row.files.push(items[8].file);
  items[9].file.hashes.sha512 = items[10].key;
  items[11].file.file_type = 'required-resource-pack';
  items[12].file.url = items[12].file.url.replace('cdn.modrinth.com', 'cdn.modrinth.com.example');
  items[13].file.url = items[13].file.url.replace(items[13].row.id, items[14].row.id);
  items[13].row.id = items[14].row.id;
  f.respond = (_req, res) => json(res, rows);
  assert.deepEqual(await f.call(lookup(await f.snapshot())), {
    count: 17, versions: [items[15].row.id, items[16].row.id], unmatched: 15,
  });
  assert.equal(f.requests.length, 1);
});

test('bounded sequential batches recheck before sending another batch and before delivering results', async t => {
  const f = await fixture(t);
  const items = Array.from({ length: 41 }, (_, i) => mod(i + 1));
  const index = new Map(items.map(item => [item.key, item.row]));
  for (const [i, item] of items.entries()) await f.put(item, 'PRIVATE-' + i + '.jar');
  const sent = [];
  f.respond = (_req, res, { hashes }) => {
    sent.push(hashes);
    json(res, Object.fromEntries(hashes.map(key => [key, index.get(key)])));
  };
  assert.deepEqual(await f.call(lookup(await f.snapshot())), {
    count: 41, versions: items.map(item => item.row.id), unmatched: 0,
  });
  assert.deepEqual(sent.map(batch => batch.length), [40, 1]);
  assert.deepEqual(sent.flat(), [...index.keys()].sort());
  const body = lookup(await f.snapshot());
  f.respond = (_req, res, { hashes }) => {
    if (hashes.length === 1) return res.writeHead(502, { 'retry-after': '7200' }).end('PRIVATE');
    json(res, Object.fromEntries(hashes.map(key => [key, index.get(key)])));
  };
  const failure = await f.call(body, 502);
  assert.equal(failure.code, 'NETWORK');
  assert.deepEqual(failure.details, { ...files, reason: 'http', upstreamStatus: 502 });
  assert.deepEqual((await f.call(body, 409)).details, { code: 'CHANGED' });
  assert.equal(f.sent.length, 4);
  for (const at of [1, 2]) {
    let n = 0;
    f.respond = async (_req, res) => {
      if (++n === at) await f.put(mod(200 + at), 'PRIVATE-0.jar');
      json(res, {});
    };
    assert.equal((await f.call(lookup(await f.snapshot()), 409)).details.code, 'CHANGED');
    assert.equal(n, at);
  }
});

test('a failed lookup consumes consent; no redirects, unrequested results, oversized or malformed bodies, or retries', async t => {
  const f = await fixture(t);
  await f.put(mod(1));
  let now = 1_000;
  t.mock.method(performance, 'now', () => now);
  const invalid = { ...files, reason: 'invalid' };
  for (const [details, respond] of [
    [{ ...files, reason: 'http', upstreamStatus: 307 },
      (_req, res) => res.writeHead(307, { location: 'https://api.modrinth.com/PRIVATE' }).end()],
    [invalid, (_req, res) => json(res, { [mod(2).key]: mod(2).row })],
    [invalid, (_req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{"PRIVATE":')],
    [invalid, (_req, res) => res.writeHead(200, { 'content-type': 'application/json',
      'content-length': 4 * 1024 * 1024 + 1 }).end('PRIVATE')],
  ]) {
    const body = lookup(await f.snapshot());
    f.respond = respond;
    const error = await f.call(body, 502);
    assert.equal(error.code, 'NETWORK');
    assert.deepEqual(error.details, details);
    await f.call(body, 409);
    now += 1_000;
  }
  const local = await f.call(lookup(await f.snapshot()), 429);
  assert.equal(local.code, 'RATE_LIMITED');
  assert.deepEqual(local.details, { ...files, reason: 'local', retryAfterMs: 56_000 });
  assert.equal(f.requests.length, 4);
});

test('upstream throttling stops later requests and still permits local preview within its own budget', async t => {
  const f = await fixture(t);
  await f.put(mod(1));
  let now = 1_000;
  t.mock.method(performance, 'now', () => now);
  f.respond = (_req, res) => res.writeHead(429, { 'retry-after': '120' }).end('PRIVATE');
  const remote = await f.call(lookup(await f.snapshot()), 429);
  assert.equal(remote.code, 'RATE_LIMITED');
  assert.deepEqual(remote.details, { ...files, reason: 'http', upstreamStatus: 429, retryAfterMs: 120_000 });
  now += 1_000.5;
  const blocked = lookup(await f.snapshot());
  const local = await f.call(blocked, 429);
  assert.equal(local.code, 'RATE_LIMITED');
  assert.deepEqual(local.details, { ...files, reason: 'local', retryAfterMs: 119_000 });
  for (let i = 2; i < 24; i++) assert.equal((await f.call(preview)).count, 1);
  assert.deepEqual((await f.call(preview, 429)).details,
    { ...files, action: 'preview', reason: 'local', retryAfterMs: 59_000 });
  assert.equal(f.requests.length, 1);
  now = 121_000;
  assert.deepEqual((await f.call(blocked, 409)).details, { code: 'CHANGED' });
  f.respond = (_req, res) => json(res, { [mod(1).key]: mod(1).row });
  assert.deepEqual(await f.call(lookup(await f.snapshot())), { count: 1, versions: [mod(1).row.id], unmatched: 0 });
  assert.equal(f.requests.length, 2);
});

test('503 retains the one minute minimum even for missing, short or malformed Retry-After', async t => {
  const f = await fixture(t);
  await f.put(mod(1));
  let now = 1_000;
  t.mock.method(performance, 'now', () => now);
  for (const headers of [{}, { 'retry-after': '2' }, { 'retry-after': 'PRIVATE' }]) {
    f.respond = (_req, res) => res.writeHead(503, headers).end('PRIVATE');
    const error = await f.call(lookup(await f.snapshot()), 429);
    assert.equal(error.code, 'RATE_LIMITED');
    assert.deepEqual(error.details, { ...files, reason: 'http', upstreamStatus: 503, retryAfterMs: 60_000 });
    now += 59_999;
    assert.deepEqual((await f.call(lookup(await f.snapshot()), 429)).details,
      { ...files, reason: 'local', retryAfterMs: 1 });
    now++;
  }
  assert.equal(f.requests.length, 3);
});

test('concurrent throttles cannot shorten an active cooldown or allow a late success through', { timeout: 6000 }, async t => {
  const f = await fixture(t);
  let now = 1_000;
  t.mock.method(performance, 'now', () => now);
  const pending = [], responses = [];
  for (const id of [f.a, f.b, f.create('third')]) {
    await f.put(mod(1), 'PRIVATE.jar', id);
    const body = lookup((await f.call(preview, 200, { id })).snapshot);
    const received = Promise.withResolvers();
    f.respond = (_req, res) => received.resolve(res);
    pending.push(f.call(body, 429, { id }));
    responses.push(await received.promise);
  }
  responses[0].writeHead(503, { 'retry-after': '180' }).end();
  assert.deepEqual((await pending[0]).details, { ...files, reason: 'http', upstreamStatus: 503, retryAfterMs: 180_000 });
  now += 10_000;
  responses[1].writeHead(429, { 'retry-after': '1' }).end();
  assert.deepEqual((await pending[1]).details, { ...files, reason: 'http', upstreamStatus: 429, retryAfterMs: 170_000 });
  now += 10_000;
  json(responses[2], { [mod(1).key]: mod(1).row });
  assert.deepEqual((await pending[2]).details, { ...files, reason: 'local', retryAfterMs: 160_000 });
  assert.equal(f.requests.length, 3);
});

test('a revoked session cannot receive new diagnostics even if the upstream failure beats the monitor', async t => {
  const f = await fixture(t);
  await f.put(mod(1));
  const verify = f.tokenStore.verify.bind(f.tokenStore);
  f.respond = (_req, res) => {
    f.tokenStore.verify = header => ({ ...verify(header), instanceIds: [f.a] });
    res.writeHead(502).end('PRIVATE');
  };
  const body = lookup(await f.snapshot());
  assert.equal((await f.call(body, 403)).details, undefined);
  f.tokenStore.verify = verify;
  assert.deepEqual((await f.call(body, 409)).details, { code: 'CHANGED' });
  assert.equal(f.requests.length, 1);
});

test('three slots are shared with normal export and each instance permits one concurrent operation', { timeout: 6000 }, async t => {
  const f = await fixture(t);
  const ids = [f.a, f.b, f.create('third'), f.create('fourth')];
  const received = Promise.withResolvers();
  const responses = [];
  f.respond = (_req, res) => {
    responses.push(res);
    if (responses.length === 3) received.resolve();
  };
  const challenges = [];
  for (const id of ids) {
    await f.put(mod(1), 'PRIVATE.jar', id);
    challenges.push(lookup((await f.call(preview, 200, { id })).snapshot));
  }
  const pending = Promise.all(ids.slice(0, 3).map((id, i) => f.call(challenges[i], 200, { id })));
  try {
    await received.promise;
    for (const i of [0, 3]) {
      const id = ids[i];
      assert.equal((await f.call(challenges[i], 409, { id })).details.code, 'BUSY');
      assert.equal((await (await f.api(base(id))).json()).code, 'BUSY');
    }
  } finally {
    for (const res of responses) json(res, {});
  }
  assert.deepEqual(await pending, ids.slice(0, 3).map(() => ({ count: 1, versions: [], unmatched: 1 })));
  assert.equal((await f.call(challenges[0], 409)).details.code, 'CHANGED');
  assert.equal(f.requests.length, 3);
});

for (const reason of ['disconnect', 'revoke', 'different session', 'shutdown']) {
  test('cancels an outstanding upstream request on ' + reason + ' and releases the slot', { timeout: 6000 }, async t => {
    const f = await fixture(t);
    await f.put(mod(1));
    const started = Promise.withResolvers(), closed = Promise.withResolvers();
    const verify = f.tokenStore.verify.bind(f.tokenStore);
    f.respond = (_req, res) => {
      res.once('close', () => closed.resolve());
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{');
      started.resolve();
    };
    const body = lookup(await f.snapshot());
    const controller = new AbortController();
    const pending = f.api(base(f.a) + '/discover', { body, signal: controller.signal });
    await started.promise;
    if (reason === 'disconnect') {
      controller.abort();
      await assert.rejects(pending, { name: 'AbortError' });
    } else {
      if (reason === 'shutdown') f.services.isClosing = () => true;
      if (reason === 'different session') f.tokenStore.verify = header => ({ ...verify(header), sessionId: 'different' });
      if (reason === 'revoke') f.tokenStore.verify = () => null;
      const response = await pending;
      assert.equal(response.status, 403);
      assert.doesNotMatch(await response.text(), /PRIVATE|[a-f0-9]{40}/);
      f.tokenStore.verify = verify;
      f.services.isClosing = () => false;
    }
    await closed.promise;
    assert.equal((await f.call(body, 409)).details.code, 'CHANGED');
    assert.equal((await f.call(preview)).count, 1);
    assert.equal(f.requests.length, 1);
  });
}
