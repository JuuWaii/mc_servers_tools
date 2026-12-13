import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, link, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';

import { installComponent, listComponents, removalRevision } from '../components/install.mjs';
import { openDatabase } from '../db/database.js';
import { InstanceRepository } from '../db/repositories.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { OperationService } from '../runtime/operations.js';
import { createApp } from '../server/app.js';
import { EventBus } from '../server/events.js';
import { removeCached } from '../sources/cache.mjs';
import { MarketplaceAttempts } from '../sources/marketplace-attempts.mjs';
import { TransferCenter } from '../sources/transfer-center.mjs';

const sha = (bytes, algorithm = 'sha256') => createHash(algorithm).update(bytes).digest('hex');
const componentId = id => 'modrinth:' + id;
const action = (id, verb) => '/' + encodeURIComponent(componentId(id)) + '/' + verb;
const game = '1.21.4';
const pid = 'aBc12345';

async function replace(path, bytes) {
  await writeFile(path + '.replacement', bytes, { flag: 'wx' });
  await rename(path + '.replacement', path);
}

// A single stored descriptor. Real parser and rollback, no executable code.
function jar(version, plugin) {
  const name = Buffer.from(plugin ? 'plugin.yml' : 'fabric.mod.json');
  const data = Buffer.from(plugin ? 'name: Example\nversion: ' + version + '\nmain: example.Server\n'
    : JSON.stringify({ schemaVersion: 1, id: 'example', version }));
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc32(data), 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  local.copy(central, 6, 4);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + data.length, 16);
  return Buffer.concat([local, name, data, central, name, end]);
}

async function fixture(t, core = 'paper') {
  const dataDir = await mkdtemp(join(tmpdir(), 'blockisle-updates-'));
  const db = openDatabase(join(dataDir, 'test.sqlite'), fileURLToPath(new URL('../db/migrations/', import.meta.url)));
  const instances = new InstanceRepository(db);
  const id = randomUUID();
  const root = join(dataDir, 'instances', id);
  await mkdir(root, { recursive: true });
  const now = Date.now();
  instances.insert({ id, rootDir: root, core, mcVersion: game, name: 'private-instance', state: 'stopped',
    port: 39501, createdAtMs: now, updatedAtMs: now });
  const instance = { id, state: 'stopped', isolation: { rootDir: root }, core: { type: core }, mcVersion: game };
  const bus = new EventBus();
  const transfers = new TransferCenter(dataDir);
  await transfers.initialize();
  const operations = new OperationService({ db, bus, transfers, audit: { append() {} } });
  const roles = {
    owner: { sessionId: 'private-session', scopes: ['read', 'operate'], instanceIds: [id] },
    reader: { scopes: ['read'], instanceIds: [id] },
    operator: { scopes: ['operate'], instanceIds: [id] },
    peer: { scopes: ['read', 'operate', 'admin'], instanceIds: [randomUUID()] },
  };
  const tokenStore = { verify: header => roles[header?.slice(7)], hasScope: (s, scope) => s.scopes.includes(scope) };
  const api = new Map(), files = new Map(), calls = [], control = {};
  const kind = core === 'fabric' ? 'mod' : 'plugin';
  function release(project, n, version = String(n)) {
    const versionId = project.slice(0, 5) + String(n).padStart(3, '0');
    const bytes = jar(version, kind === 'plugin');
    const filename = project + '-' + n + '.jar';
    const url = 'https://cdn.modrinth.com/data/' + project + '/versions/' + versionId + '/' + filename;
    files.set(url, bytes);
    return { id: versionId, project_id: project, status: 'listed', version_type: 'release', version_number: version,
      date_published: new Date(Date.UTC(2025, 0, n)).toISOString(), game_versions: [game], loaders: [core],
      dependencies: [], files: [{ filename, url, size: bytes.length, primary: true,
        hashes: { sha1: sha(bytes, 'sha1'), sha512: sha(bytes, 'sha512') } }] };
  }
  function project(key) {
    const info = { id: key, slug: 'fixture-' + key, project_type: 'mod', status: 'approved',
      title: 'Example', server_side: 'required', client_side: 'unsupported', license: { id: 'MIT' } };
    const current = release(key, 2), next = release(key, 3);
    const versions = [current, next];
    api.set('/v2/project/' + key, info);
    api.set('/v2/project/' + key + '/version', versions);
    return { info, current, next, versions };
  }
  const provider = {
    resolver: async () => [{ address: '93.184.216.34', family: 4 }],
    async requestImpl(url, { signal, headers }) {
      calls.push({ url, headers });
      await control.hook?.(url, signal);
      const metadata = api.get(new URL(url).pathname);
      const bytes = files.get(url) ?? (metadata ? Buffer.from(JSON.stringify(metadata)) : null);
      if (!bytes) throw new Error('unknown fixture URL');
      return { status: 200, headers: { 'content-length': String(bytes.length) }, stream: Readable.from([bytes]) };
    },
  };
  const services = { instances, operations, instanceLocks: new InstanceLocks({ db }),
    instanceService: { getOrThrow: key => key === id ? instance : null },
    marketplaceAttempts: new MarketplaceAttempts({ db, operations, instances }),
    marketplaceModrinthOptions: provider };
  const config = { dataDir, port: 0, limits: { authFailuresPerMinute: 30, maxBodyBytes: 65536 } };
  const { server } = createApp({ config, services, tokenStore, bus });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await Promise.allSettled(operations.beginShutdown().map(op => op.done));
    db.close();
    const cache = join(dataDir, 'cache/artifacts');
    for (const digest of await readdir(cache).catch(() => [])) await removeCached(cache, digest);
    await rm(dataDir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/api/v1';
  async function request(route, body, { token = 'owner', signal, key } = {}) {
    const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
    if (key) headers['idempotency-key'] = key;
    const url = route === '/meta' ? route : '/instances/' + id + '/components' + route;
    const response = await fetch(base + url, { headers, method: body === undefined ? 'GET' : 'POST',
      body: JSON.stringify(body), signal });
    return { status: response.status, body: await response.json() };
  }
  const check = (ids = [componentId(pid)], options) => request('/check-updates', { componentIds: ids }, options);
  async function settled(response, state = 'succeeded') {
    assert.equal(response.status, 202, JSON.stringify(response.body));
    const op = response.body.operation.id;
    await operations.whenSettled(op);
    const result = operations.get(op);
    assert.equal(result.state, state, JSON.stringify(result));
    return result;
  }
  async function install(key = pid) {
    const rows = project(key);
    const { current } = rows;
    await settled(await request('', { source: 'modrinth', kind, projectIdOrSlug: key, versionId: current.id,
      expectedSha512: current.files[0].hashes.sha512, confirm: true }, { key: randomUUID() }));
    const entry = (await listComponents(root))[componentId(key)];
    calls.length = 0;
    return { ...rows, entry, path: join(root, entry.path) };
  }
  return { root, id, calls, control, files, kind, release, roles, instance, instances, operations, transfers,
    request, check, install, settled };
}

function confirmation(item) {
  return { confirm: true, expectedCurrentSha256: item.currentSha256,
    versionId: item.candidate.versionId, expectedSha512: item.candidate.sha512 };
}

test('market receipt → manual check → identical plan → confirmed transfer → rollback, including disabled state', async t => {
  const f = await fixture(t);
  const { next, current, entry, versions } = await f.install();
  const before = f.files.get(current.files[0].url);
  const file = next.files[0];
  next.files.unshift({ ...file, primary: false, filename: 'other.jar', url: file.url.replace(file.filename, 'other.jar'),
    hashes: { sha1: '1'.repeat(40), sha512: '2'.repeat(128) } });
  versions.push(f.release(pid, 1, '999.0'), { ...f.release(pid, 6), version_type: 'beta' },
    { ...f.release(pid, 9), game_versions: ['1.20.1'] }, { ...f.release(pid, 5), loaders: ['fabric'] },
    { ...f.release(pid, 7), project_id: 'other123' }, { ...f.release(pid, 8), status: 'archived' });
  const client = f.release(pid, 10);
  client.files[0].env = { server: 'unsupported' };
  versions.unshift(client);
  assert.equal((await f.request('/meta')).body.capabilities.componentUpdates, true);
  assert.equal((await f.request('')).body.components[0].id, entry.id);
  assert.equal((await f.request(action(pid, 'disable'), {})).status, 200);
  assert.equal(f.calls.length, 0);
  f.instance.state = 'running';
  const checked = await f.check();
  assert.deepEqual(checked, { status: 200, body: { items: [{ componentId: entry.id, status: 'available',
    currentSha256: sha(before), candidate: { projectId: pid, versionId: next.id, version: '3',
      publishedAt: next.date_published, size: file.size, sha512: file.hashes.sha512 } }] } });
  assert.deepEqual(f.calls.map(c => c.url), ['https://api.modrinth.com/v2/project/' + pid,
    'https://api.modrinth.com/v2/project/' + pid + '/version?' +
      new URLSearchParams({ loaders: '["paper","spigot","bukkit"]', game_versions: '["1.21.4"]' })]);
  assert.doesNotMatch(JSON.stringify(f.calls), /private|Bearer|\.jar|modrinth:|[a-f0-9]{64}/);
  const confirm = confirmation(checked.body.items[0]);
  const upgrade = action(pid, 'upgrade');
  assert.equal((await f.request(upgrade, confirm)).status, 409);
  f.instance.state = 'stopped';
  const { plan } = (await f.request('/plan', { source: 'modrinth', kind: f.kind,
    projectIdOrSlug: pid, versionId: next.id })).body;
  assert.equal(plan.installable, true);
  assert.deepEqual([plan.project.id, plan.version.id, plan.file.sha512], [pid, confirm.versionId, confirm.expectedSha512]);
  assert.equal(f.calls.filter(c => c.url === file.url).length, 0);
  const op = await f.settled(await f.request(upgrade, confirm));
  assert.ok(f.transfers.list().some(task => task.id === op.id));
  assert.equal(f.calls.filter(c => c.url === file.url).length, 1);
  const after = (await listComponents(f.root))[entry.id];
  assert.equal(after.artifact.upstream.versionId, next.id);
  assert.equal(after.enabled, false);
  assert.deepEqual(await readFile(join(f.root, after.path)), f.files.get(file.url));
  assert.equal((await f.request(upgrade, confirm)).status, 409);
  assert.equal((await f.request(action(pid, 'rollback'), {})).status, 200);
  const restored = (await listComponents(f.root))[entry.id];
  assert.equal(restored.enabled, false);
  assert.equal(restored.artifact.upstream.versionId, current.id);
  assert.deepEqual(await readFile(join(f.root, restored.path)), before);
});

test('scope and request limits apply before any official query, and legacy version-only upgrade still works', async t => {
  const f = await fixture(t);
  const { entry, next } = await f.install();
  for (const token of ['peer', 'reader', 'operator']) {
    assert.equal((await f.check(undefined, { token })).status, 403);
  }
  assert.equal((await f.request('/check-updates')).status, 405);
  for (const ids of [[], [entry.id, entry.id], ['../file.jar'], [null], [true], 'id', Array.from({ length: 17 }, (_, i) => 'p' + i)]) {
    assert.equal((await f.check(ids)).status, 400);
  }
  assert.equal((await f.request('/check-updates', { componentIds: [entry.id], projectId: pid })).status, 400);
  assert.equal((await f.request('/check-updates?path=foo', { componentIds: [entry.id] })).status, 400);
  const upgrade = action(pid, 'upgrade');
  const confirm = { confirm: true, expectedSha512: next.files[0].hashes.sha512,
    expectedCurrentSha256: entry.sha256, versionId: next.id };
  for (const key of Object.keys(confirm)) {
    const partial = { ...confirm };
    delete partial[key];
    assert.equal((await f.request(upgrade, partial)).status, 400);
  }
  for (const change of [{ confirm: false }, { loader: 'forge' }, { expectedCurrentSha256: 'bad' },
    { expectedSha512: 'Z'.repeat(128) }, { versionId: '../path' }]) {
    assert.equal((await f.request(upgrade, { ...confirm, ...change })).status, 400);
  }
  assert.equal((await f.request(upgrade, confirm, { token: 'operator' })).status, 403);
  assert.equal((await f.request(upgrade, { ...confirm, expectedCurrentSha256: '0'.repeat(64) })).status, 409);
  assert.equal(f.calls.length, 0);
  await f.settled(await f.request(upgrade, { versionId: next.id }));
  assert.equal((await listComponents(f.root))[entry.id].artifact.upstream.versionId, next.id);
});

test('bounded batch preserves order and isolates unsupported, missing, offline, unchanged and unverified projects', async t => {
  const f = await fixture(t, 'fabric');
  const a = await f.install();
  const b = await f.install('bCd12345');
  const c = await f.install('cDe12345');
  const d = await f.install('dEf12345');
  const e = await f.install('eFg12345');
  const g = await f.install('gHi12345');
  b.versions.push(f.release(b.info.id, 4, '2')); // newer publication repeats the installed bytes
  d.current.files[0].hashes.sha512 = 'f'.repeat(128);
  await replace(e.path, 'private-data');
  g.versions.splice(1);
  const local = await installComponent({ instanceRoot: f.root, kind: 'mod', sourcePath: a.path,
    fileName: 'private-only.jar', sha256: a.entry.sha256, component: { source: 'local', project: { id: 'private-id' } } });
  let active = 0, peak = 0;
  f.control.hook = async url => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 3));
    active--;
    if (url.endsWith(c.info.id)) throw new Error('private network error');
  };
  const ids = [local.id, d.entry.id, a.entry.id, b.entry.id, c.entry.id, e.entry.id, g.entry.id,
    ...Array.from({ length: 9 }, (_, i) => 'modrinth:unknown' + i)];
  const result = await f.check(ids);
  assert.equal(result.status, 200);
  const { items } = result.body;
  assert.deepEqual(items.map(row => row.componentId), ids);
  assert.deepEqual(items.map(row => row.status), ['unsupported', 'unverified', 'available', 'current',
    'unavailable', 'unverified', 'current', ...Array(9).fill('unverified')]);
  assert.equal(peak, 2);
  assert.ok(items.filter(row => row.status !== 'available').every(row => Object.keys(row).length === 2));
  assert.doesNotMatch(JSON.stringify(items), /private network|\.jar|https:/);
  assert.doesNotMatch(JSON.stringify(f.calls), /private|unknown|eFg12345|\.jar|[a-f0-9]{64}/);
  assert.ok(f.calls.filter(c => c.url.includes('?')).every(c =>
    new URL(c.url).searchParams.get('loaders') === '["fabric"]'));
});

test('no recommendations based on labels, ambiguous identity, unsupported server targets or inconsistent evidence', async t => {
  const f = await fixture(t, 'folia');
  const { current, info, versions, next } = await f.install();
  const fresh = () => structuredClone([current, next]);
  for (const [name, mutate, status = 'unverified'] of [
    ['no current release', rows => rows.shift()],
    ['old version id reused', rows => rows.push(rows[0])],
    ['two new release candidates at one instant', rows => rows.push({ ...rows[1], id: 'duplicate' })],
    ['current hash drift', rows => { rows[0].files[0].hashes.sha1 = 'f'.repeat(40); }],
    ['wrong current project', rows => { rows[0].project_id = 'mismatch'; }],
    ['unsupported server', rows => { rows[0].files[0].env = { server: 'unsupported' }; }],
    ['missing date', rows => { delete rows[0].date_published; }],
    ['invalid calendar', rows => { rows[1].date_published = '2025-02-30T00:00:00Z'; }],
    ['older version labelled larger', rows => { rows[1] = f.release(pid, 1, '999.0'); }, 'current'],
    ['Paper does not imply Folia', rows => { rows[1].loaders = ['paper']; }, 'current'],
    ['incompatible version', rows => { rows[1].game_versions = ['1.22']; }, 'current'],
    ['beta', rows => { rows[1].version_type = 'beta'; }, 'current'],
    ['file explicitly client-only', rows => { rows[1].files[0].env = { server: 'unsupported' }; }, 'current'],
    ['wrong CDN path', rows => { rows[1].files[0].url = rows[0].files[0].url; }],
    ['invalid id', rows => { rows[1].id = 'invalid'; }],
    ['invalid SHA-512', rows => { rows[1].files[0].hashes.sha512 = '0'; }],
    ['unknown size', rows => { delete rows[1].files[0].size; }],
    ['ambiguous primary', rows => {
      rows[1].files.unshift({ ...rows[1].files[0], filename: 'other.jar', url: 'https://cdn.modrinth.com/other.jar' });
    }],
    ['mandatory dependency not installed', rows => { rows[1].dependencies = [{ dependency_type: 'required', project_id: 'abcd1234' }]; }],
  ]) {
    const rows = fresh();
    mutate(rows);
    versions.splice(0, versions.length, ...rows);
    assert.deepEqual((await f.check()).body.items, [{ componentId: componentId(pid), status }], name);
  }
  versions.splice(0, versions.length, ...fresh());
  info.server_side = 'unsupported';
  assert.equal((await f.check()).body.items[0].status, 'unverified');
  info.server_side = 'required';
  info.id = 'wrongpid';
  assert.equal((await f.check()).body.items[0].status, 'unverified');
  assert.ok(f.calls.every(c => new URL(c.url).hostname === 'api.modrinth.com'));
});

test('unsafe, ambiguous or changed local files never cause an upstream lookup', async t => {
  const f = await fixture(t);
  const { path, entry } = await f.install();
  const other = path + '.copy';
  await rename(path, other);
  for (const fn of [symlink, link]) {
    await fn(other, path);
    assert.equal((await f.check()).body.items[0].status, 'unverified');
    await rm(path);
  }
  await rename(other, path);
  const index = join(f.root, '.mc-components/index.json');
  const snapshot = JSON.parse(await readFile(index));
  for (const patch of [{ path: 'plugins/../private.jar' }, { kind: 'mod' }, { unverified: true },
    { history: [] }, { history: [{ sha256: '0'.repeat(64) }] }, { artifact: null },
    { artifact: { ...entry.artifact, url: entry.artifact.url + '?secret=1' } },
    { artifact: { ...entry.artifact, upstream: { ...entry.artifact.upstream, versionId: 'wrongver' } } }]) {
    const changed = structuredClone(snapshot);
    Object.assign(changed.components[entry.id], patch);
    await writeFile(index, JSON.stringify(changed));
    assert.ok(['unverified', 'unsupported'].includes((await f.check()).body.items[0].status));
  }
  await writeFile(index, 'not-an-index');
  assert.equal((await f.check()).body.items[0].status, 'unverified');
  assert.equal(f.calls.length, 0);
});

test('one check per instance, disconnect cancels metadata and releases the slot, revoked scope cannot continue', async t => {
  const f = await fixture(t);
  await f.install();
  const entered = Promise.withResolvers(), stopped = Promise.withResolvers();
  f.control.hook = (url, signal) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { stopped.resolve(); reject(signal.reason); }, { once: true });
    entered.resolve();
  });
  const client = new AbortController();
  const pending = f.check(undefined, { signal: client.signal });
  await entered.promise;
  assert.equal((await f.check()).status, 429);
  client.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await stopped.promise;
  f.calls.length = 0;
  f.control.hook = () => { f.roles.owner.scopes = ['read']; };
  assert.equal((await f.check()).status, 403);
  assert.equal(f.calls.length, 1);
  f.roles.owner.scopes = ['read', 'operate'];
  f.control.hook = null;
  assert.equal((await f.check()).body.items[0].status, 'available');
});

test('confirmation cannot switch releases or hashes, stale metadata and file changes fail closed', async t => {
  const f = await fixture(t);
  const { next, path, entry } = await f.install();
  const upgrade = action(pid, 'upgrade');
  const confirm = confirmation((await f.check()).body.items[0]);
  for (const patch of [{ versionId: 'fake1234' }, { expectedSha512: 'a'.repeat(128) }]) {
    assert.equal((await f.request(upgrade, { ...confirm, ...patch })).status, 409);
  }
  next.version_type = 'beta';
  assert.equal((await f.request(upgrade, confirm)).status, 409);
  next.version_type = 'release';
  f.control.hook = async url => {
    if (url.includes('/version?')) await replace(path, 'a newer local version');
  };
  assert.equal((await f.request(upgrade, confirm)).status, 409);
  assert.equal((await f.check()).body.items[0].status, 'unverified');
  assert.ok(f.calls.every(c => !c.url.includes('cdn.modrinth.com')));
  assert.equal((await listComponents(f.root))[entry.id].sha256, entry.sha256);
});

for (const drift of ['old bytes', 'enable state', 'running instance', 'changed core', 'bad download']) {
  test('lock and verification preserve the original when the download races with ' + drift, async t => {
    const f = await fixture(t);
    const { next, path, entry, current } = await f.install();
    const confirm = confirmation((await f.check()).body.items[0]);
    const changed = Buffer.from('private replacement');
    f.control.hook = async url => {
      if (url !== next.files[0].url) return;
      if (drift === 'old bytes') await replace(path, changed);
      if (drift === 'enable state') assert.equal((await f.request(action(pid, 'disable'), {})).status, 200);
      if (drift === 'running instance') f.instance.state = 'running';
      if (drift === 'changed core') f.instances.updateVersion(f.id, { core: 'purpur', mcVersion: game }, Date.now());
      if (drift === 'bad download') f.files.set(url, Buffer.alloc(next.files[0].size, 0x3f));
    };
    const op = await f.settled(await f.request(action(pid, 'upgrade'), confirm), 'failed');
    if (['old bytes', 'enable state', 'changed core'].includes(drift)) assert.equal(op.error.code, 'COMPONENT_UPDATE_STALE');
    assert.equal(f.calls.filter(c => c.url === next.files[0].url).length, 1);
    const after = (await listComponents(f.root))[entry.id];
    assert.equal(after.sha256, entry.sha256);
    assert.equal(after.enabled, drift !== 'enable state');
    assert.deepEqual(await readFile(join(f.root, after.path)), drift === 'old bytes' ? changed : f.files.get(current.files[0].url));
    assert.equal(after.artifact.upstream.versionId, current.id);
    assert.doesNotMatch(JSON.stringify(op.error), /private replacement/);
  });
}

test('final staging detects replaced rollback bytes before publication, even for same-size changes', async t => {
  const f = await fixture(t);
  const { entry, path, next } = await f.install();
  const sourcePath = join(f.root, 'staged.jar');
  const bytes = f.files.get(next.files[0].url);
  await writeFile(sourcePath, bytes);
  await assert.rejects(installComponent({ instanceRoot: f.root, kind: f.kind, sourcePath,
    fileName: next.files[0].filename, sha256: sha(bytes), component: { source: entry.source, project: entry.project },
    expectedRevision: removalRevision(entry), copyFileImpl: async (src, dest) => {
      await copyFile(src, dest);
      if (src === path) await replace(dest, Buffer.alloc(entry.size));
    } }), { code: 'COMPONENT_STATE_DRIFT' });
  assert.equal(sha(await readFile(path)), entry.sha256);
  assert.deepEqual((await listComponents(f.root))[entry.id], entry);
  assert.deepEqual(await readdir(join(f.root, 'plugins')), [entry.file]);
});

test('a failed index commit restores the original even when the new managed JAR is read-only and has the same name', async t => {
  const f = await fixture(t);
  const { entry, path, next } = await f.install();
  const sourcePath = join(f.root, 'new.jar');
  const bytes = f.files.get(next.files[0].url);
  await writeFile(sourcePath, bytes, { mode: 0o444 });
  let writes = 0;
  await assert.rejects(installComponent({ instanceRoot: f.root, kind: f.kind, sourcePath, fileName: entry.file,
    sha256: sha(bytes), component: { source: entry.source, project: entry.project },
    expectedRevision: removalRevision(entry), writeIndexImpl: async () => {
      if (++writes === 1) throw new Error('simulated index failure');
    } }), /simulated index failure/);
  assert.equal(writes, 2);
  assert.equal(sha(await readFile(path)), entry.sha256);
  assert.deepEqual((await listComponents(f.root))[entry.id], entry);
  assert.deepEqual(await readdir(join(f.root, 'plugins')), [entry.file]);
});

test('an accepted upgrade cannot be submitted twice while in flight, and cancellation releases the target', async t => {
  const f = await fixture(t);
  const { entry, path, next } = await f.install();
  const upgrade = action(pid, 'upgrade');
  const confirm = confirmation((await f.check()).body.items[0]);
  const entered = Promise.withResolvers();
  f.control.hook = (url, signal) => {
    if (url !== next.files[0].url) return;
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      entered.resolve();
    });
  };
  const first = await f.request(upgrade, confirm);
  assert.equal(first.status, 202);
  await entered.promise;
  const count = f.calls.length;
  const duplicate = await f.request(upgrade, confirm);
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.error.code, 'COMPONENT_UPDATE_PENDING');
  assert.equal(f.calls.length, count);
  f.operations.cancel(first.body.operation.id);
  await f.settled(first, 'cancelled');
  assert.equal(sha(await readFile(path)), entry.sha256);
  f.control.hook = null;
  await f.settled(await f.request(upgrade, confirm));
});

test('closing an update plan stops metadata without downloading or accepting a task', async t => {
  const f = await fixture(t);
  const { next } = await f.install();
  const entered = Promise.withResolvers(), stopped = Promise.withResolvers();
  f.control.hook = (url, signal) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { stopped.resolve(); reject(signal.reason); }, { once: true });
    entered.resolve();
  });
  const client = new AbortController();
  const plan = f.request('/plan', { source: 'modrinth', kind: f.kind,
    projectIdOrSlug: pid, versionId: next.id }, { signal: client.signal });
  await entered.promise;
  client.abort();
  await assert.rejects(plan, { name: 'AbortError' });
  await stopped.promise;
  assert.equal(f.calls.length, 1);
  assert.ok(!f.transfers.list().some(task => task.kind === 'components.upgrade'));
});

test('a new file occupying the reviewed destination during staging is not replaced', async t => {
  const f = await fixture(t);
  const { entry, path, next } = await f.install();
  const sourcePath = join(f.root, 'new.jar');
  const bytes = f.files.get(next.files[0].url);
  const dest = join(f.root, 'plugins', next.files[0].filename);
  await writeFile(sourcePath, bytes);
  await assert.rejects(installComponent({ instanceRoot: f.root, kind: f.kind, sourcePath,
    fileName: next.files[0].filename, sha256: sha(bytes), component: { source: entry.source, project: entry.project },
    expectedRevision: removalRevision(entry), copyFileImpl: async (src, target) => {
      await copyFile(src, target);
      if (src === path) await writeFile(dest, 'other component', { flag: 'wx' });
    } }), { code: 'COMPONENT_STATE_DRIFT' });
  assert.equal(await readFile(dest, 'utf8'), 'other component');
  assert.equal(sha(await readFile(path)), entry.sha256);
  assert.deepEqual((await listComponents(f.root))[entry.id], entry);
});
