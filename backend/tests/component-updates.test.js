import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { copyFile, link, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import https from 'node:https';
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
    api.set('/v2/search', { hits: [{ project_id: key, project_type: info.project_type, server_side: info.server_side }], total_hits: 1 });
    api.set('/v2/project/' + key, info);
    api.set('/v2/project/' + key + '/version', versions);
    return { info, current, next, versions };
  }
  const provider = {
    resolver: async () => [{ address: '93.184.216.34', family: 4 }],
    async requestImpl(url, { signal, headers }) {
      calls.push({ url, headers });
      const override = await control.hook?.(url, signal);
      if (override) return override;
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
    const url = route === '/meta' || route.startsWith('/sources/') ? route : '/instances/' + id + '/components' + route;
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
  return { dataDir, provider, root, id, calls, control, files, kind, release, roles, instance, instances, operations, transfers,
    request, check, project, install, settled };
}

function confirmation(item) {
  return { confirm: true, expectedCurrentSha256: item.currentSha256,
    versionId: item.candidate.versionId, expectedSha512: item.candidate.sha512 };
}

function prerequisite(f, version) {
  return { source: 'modrinth', kind: f.kind, projectIdOrSlug: pid, newProjectOnly: true,
    ...(version && { versionId: version.id }) };
}

function confirmed(f, version) {
  return { ...prerequisite(f, version), confirm: true, expectedSha512: version.files[0].hashes.sha512 };
}

for (const core of ['paper', 'fabric']) {
  test(core + ': the verified release list, default plan and unpinned install agree, while upgrade honors a pinned preview', async t => {
    const f = await fixture(t, core);
    const { next, versions } = f.project(pid);
    const snapshot = { ...f.release(pid, 10, 'SNAPSHOT'), version_type: 'alpha' };
    const beta = { ...f.release(pid, 8), version_type: 'beta' };
    versions.unshift(snapshot, beta);
    if (core === 'paper') {
      for (const row of versions) row.loaders = ['folia', 'paper', 'velocity'];
    }
    const query = '/sources/marketplace?kind=' + f.kind + '&verifyRelease=1&instanceId=' + f.id;
    const search = await f.request(query);
    assert.equal(search.status, 200);
    assert.deepEqual(f.calls.map(c => new URL(c.url).pathname), ['/v2/search', '/v2/project/' + pid + '/version']);
    const [hit] = search.body.results;
    const [choice] = hit.compatibleVersions;
    assert.equal(choice.id, next.id);
    assert.equal(hit.compatibleVersionId, choice.id);
    const body = { source: 'modrinth', kind: f.kind, projectIdOrSlug: pid };
    const fallback = (await f.request('/plan', { source: 'modrinth', projectIdOrSlug: pid })).body.plan;
    assert.equal(fallback.version.id, choice.id);
    const { plan } = (await f.request('/plan', body)).body;
    assert.equal(plan.installable, true);
    assert.deepEqual({ id: plan.version.id, version: plan.version.versionNumber, channel: plan.version.channel,
      publishedAt: plan.version.datePublished, size: plan.file.size, sha512: plan.file.sha512 }, choice);
    assert.equal(plan.version.channel, 'release');
    assert.equal(f.calls.some(c => f.files.has(c.url)), false);

    versions.reverse();
    await f.settled(await f.request('', body));
    const entry = (await listComponents(f.root))[componentId(pid)];
    assert.equal(entry.artifact.upstream.versionId, choice.id);
    assert.equal(sha(await readFile(join(f.root, entry.path)), 'sha512'), choice.sha512);
    const pinned = (await f.request('/plan', { ...body, versionId: beta.id })).body.plan;
    assert.equal(pinned.version.channel, 'beta');
    await f.settled(await f.request(action(pid, 'upgrade'), { versionId: beta.id }));
    const updated = (await listComponents(f.root))[entry.id];
    assert.equal(updated.artifact.upstream.versionId, beta.id);
    assert.equal(sha(await readFile(join(f.root, updated.path)), 'sha512'), pinned.file.sha512);
    assert.deepEqual(f.calls.filter(c => f.files.has(c.url)).map(c => c.url), [next.files[0].url, beta.files[0].url]);
  });
}

test('a failed pinned Fabric preview can be explicitly retried without switching versions or installing', async t => {
  const f = await fixture(t, 'fabric');
  const { current } = f.project(pid);
  const required = prerequisite(f, current);
  const { newProjectOnly, ...ordinary } = required;
  const failure = (status, text) => ({ status, headers: { 'retry-after': '9' },
    stream: Readable.from([Buffer.from(text)]) });
  const checkPrivate = body => assert.doesNotMatch(JSON.stringify(body),
    /private|https?:|\.com|\.jar|aBc12345|TypeError|undefined|null is not/i);
  for (const body of [ordinary, required]) {
    const attempt = () => f.request('/plan', body);
    f.control.hook = url => url.includes('/version?') ? failure(429, 'private-ticket') : null;
    const limit = await attempt();
    assert.equal(limit.status, body.newProjectOnly ? 200 : 500);
    const problem = body.newProjectOnly ? limit.body.plan.blockers[0] : limit.body.error;
    assert.equal(problem.code, body.newProjectOnly ? 'COMPONENT_METADATA_UNAVAILABLE' : 'HTTP_ERROR');
    assert.deepEqual(problem.details, { source: 'modrinth', step: 'versions', reason: 'http',
      upstreamStatus: 429, retryAfterMs: 9000 });
    checkPrivate(limit.body);

    f.control.hook = () => failure(200, 'not-json /private/path');
    const invalid = await attempt();
    const issue = body.newProjectOnly ? invalid.body.plan.blockers[0] : invalid.body.error;
    assert.deepEqual(issue.details, { source: 'modrinth', step: 'project', reason: 'invalid' });
    assert.equal(issue.code, body.newProjectOnly ? 'COMPONENT_METADATA_UNAVAILABLE' : 'BAD_JSON');
    checkPrivate(invalid.body);

    f.control.hook = url => url.includes('/version?') ? failure(200, '{"details":"private-ticket"}') : null;
    const malformed = await attempt();
    assert.equal(malformed.status, 200);
    assert.equal(malformed.body.plan.installable, false);
    const [stale] = malformed.body.plan.blockers;
    assert.equal(stale.code, 'MARKETPLACE_PLAN_STALE');
    assert.deepEqual(stale.details, { source: 'modrinth', step: 'versions', reason: 'invalid' });
    checkPrivate(malformed.body);

    f.control.hook = null;
    const { plan } = (await attempt()).body;
    assert.equal(plan.installable, true);
    assert.equal(plan.version.id, current.id);
    assert.equal(plan.file.sha512, current.files[0].hashes.sha512);
    assert.equal(f.calls.length, 7);
    assert.ok(f.calls.every(c => new URL(c.url).hostname === 'api.modrinth.com'));
    f.calls.length = 0;
  }
  assert.equal(f.operations.runs.size, 0);
  assert.deepEqual(await listComponents(f.root), {});
});

test('preview-only plans label the channel and never substitute a disappeared, ambiguous or changed selection', async t => {
  const f = await fixture(t);
  const { current, next, versions } = f.project(pid);
  current.version_type = 'beta';
  next.version_type = 'alpha';
  const body = { source: 'modrinth', kind: 'plugin', projectIdOrSlug: pid };
  const { plan } = (await f.request('/plan', body)).body;
  assert.equal(plan.version.id, next.id);
  assert.equal(plan.version.channel, 'alpha');
  const pinned = { ...body, versionId: next.id };
  const confirm = { ...pinned, confirm: true, expectedSha512: plan.file.sha512 };
  const submit = () => f.request('', confirm, { key: randomUUID() });
  for (const replacements of [[], [next, next], [{ ...next, project_id: 'Other123' }], [{ ...next, status: 'unlisted' }]]) {
    versions.splice(1, Infinity, ...replacements);
    const blocked = (await f.request('/plan', pinned)).body.plan;
    assert.equal(blocked.installable, false);
    assert.equal(blocked.blockers[0].code, 'MARKETPLACE_PLAN_STALE');
    assert.ok(!('details' in blocked.blockers[0]));
    assert.equal((await f.settled(await submit(), 'failed')).error.code, 'MARKETPLACE_PLAN_STALE');
  }
  versions.splice(1, Infinity, next);
  next.files[0].hashes.sha512 = '0'.repeat(128);
  assert.equal((await f.settled(await submit(), 'failed')).error.code, 'MARKETPLACE_PLAN_STALE');
  assert.ok(f.calls.every(c => c.url.startsWith('https://api.modrinth.com/')));
  assert.deepEqual(await listComponents(f.root), {});
});

for (const core of ['fabric', 'paper']) {
  test(core + ': plan a missing prerequisite, install exactly one reviewed artifact, then refresh the original plan', async t => {
    const f = await fixture(t, core);
    const { next } = f.project(pid);
    const parent = f.project('other789').current;
    const original = { source: 'modrinth', kind: f.kind, projectIdOrSlug: parent.project_id, versionId: parent.id };
    parent.dependencies = [{ project_id: pid, version_id: next.id, dependency_type: 'required' },
      { version_id: 'Only1234', dependency_type: 'required', file_name: 'manual.jar' }];
    const first = (await f.request('/plan', original)).body.plan;
    assert.equal(first.installable, false);
    assert.equal(first.newProjectOnly, undefined);
    assert.deepEqual(first.dependencies.missing, [
      { projectId: pid, versionId: next.id, type: 'required', fileName: null, installed: false },
      { projectId: null, versionId: 'Only1234', type: 'required', fileName: 'manual.jar', installed: false },
    ]);
    const latest = (await f.request('/plan', prerequisite(f))).body.plan;
    assert.equal(latest.version.id, next.id);
    const { plan } = (await f.request('/plan', prerequisite(f, next))).body;
    assert.equal(plan.newProjectOnly, true);
    assert.equal(plan.project.id, pid);
    assert.equal(plan.version.id, next.id);
    assert.equal(plan.installable, true);
    assert.equal(plan.autoInstall, false);
    assert.equal(plan.file.sha512, next.files[0].hashes.sha512);
    assert.equal(f.calls.some(c => f.files.has(c.url)), false);
    const options = { key: randomUUID() };
    const body = confirmed(f, next);
    const accepted = await f.request('', body, options);
    const op = await f.settled(accepted);
    assert.equal((await f.request('', body, options)).body.operation.id, op.id);
    const { newProjectOnly, ...ordinary } = body;
    assert.equal((await f.request('', ordinary, options)).status, 409);
    assert.deepEqual(f.calls.filter(c => f.files.has(c.url)).map(c => c.url), [next.files[0].url]);
    const record = (await listComponents(f.root))[componentId(pid)];
    assert.equal(record.artifact.upstream.versionId, next.id);
    assert.deepEqual(record.history.map(e => e.action), ['install']);
    assert.deepEqual(await readFile(join(f.root, record.path)), f.files.get(next.files[0].url));
    const revisited = (await f.request('/plan', original)).body.plan;
    assert.deepEqual(revisited.dependencies.missing, first.dependencies.missing.slice(1));
    parent.dependencies.pop();
    assert.equal((await f.request('/plan', original)).body.plan.installable, true);
    assert.deepEqual(Object.keys(await listComponents(f.root)), [componentId(pid)]);
  });
}

test('an unpinned prerequisite selects the latest listed compatible release by date, never a preview or array position', async t => {
  const f = await fixture(t);
  const { current, next, versions } = f.project(pid);
  const snapshot = { ...f.release(pid, 12, 'SNAPSHOT'), version_type: 'alpha' };
  const beta = { ...f.release(pid, 10, '999.0'), version_type: 'beta' };
  const other = { ...f.release(pid, 9), loaders: ['velocity'] };
  const incompatible = { ...f.release(pid, 8), game_versions: ['1.20.1'] };
  const hidden = { ...f.release(pid, 7), status: 'unlisted' };
  const client = f.release(pid, 6);
  client.files[0].env = { server: 'unsupported' };
  current.version_number = '888';
  versions.splice(0, versions.length, snapshot, current, beta, other, incompatible, hidden, client, next);
  const plan = async version => (await f.request('/plan', prerequisite(f, version))).body.plan;
  assert.equal((await plan()).version.id, next.id);
  versions.reverse();
  assert.equal((await plan()).version.id, next.id);
  assert.equal((await plan(current)).version.id, current.id);
  const pinnedBeta = await plan(beta);
  assert.equal(pinnedBeta.version.id, beta.id);
  assert.equal(pinnedBeta.version.channel, 'beta');
  const tied = { ...f.release(pid, 15), date_published: next.date_published };
  versions.push(tied);
  assert.equal((await plan()).installable, false);
  tied.date_published = 'not a date';
  assert.equal((await plan()).installable, false);
  versions.splice(0, versions.length, snapshot, beta, other, incompatible, hidden, client);
  const unavailable = await plan();
  assert.equal(unavailable.installable, false);
  assert.equal(unavailable.blockers[0].code, 'COMPONENT_RELEASE_NOT_FOUND');
  assert.equal(f.calls.some(c => f.files.has(c.url)), false);
  const exact = await f.settled(await f.request('', confirmed(f, snapshot), { key: randomUUID() }));
  assert.equal(exact.state, 'succeeded');
  assert.equal((await listComponents(f.root))[componentId(pid)].artifact.upstream.versionId, snapshot.id);
});

test('prerequisites require strict project, kind, pinned confirmation, permission, stop and idempotency', async t => {
  const f = await fixture(t);
  const { next } = f.project(pid);
  const plan = prerequisite(f, next);
  const body = confirmed(f, next);
  const attempt = (request, token) => f.request('', request, { key: randomUUID(), token });
  for (const patch of [{ source: 'local' }, { source: 'custom' }, { source: undefined }, { loader: 'paper' },
    { kind: 'datapack' }, { kind: undefined }, { newProjectOnly: false }, { newProjectOnly: 'true' },
    { projectIdOrSlug: 'some-slug' }, { projectIdOrSlug: [pid] }, { versionId: null }, { versionId: 'abc' },
    { url: 'https://example.invalid/a.jar' }, { projectId: 'Other123' }, { path: '/user/data' }]) {
    assert.equal((await f.request('/plan', { ...plan, ...patch })).status, 400, JSON.stringify(patch));
    assert.equal((await attempt({ ...body, ...patch })).status, 400, JSON.stringify(patch));
  }
  for (const patch of [{ confirm: false }, { expectedSha512: undefined }, { versionId: undefined }, { expectedSha512: 'a' }]) {
    assert.equal((await attempt({ ...body, ...patch })).status, 400);
  }
  assert.equal((await f.request('', body)).status, 400);
  assert.equal((await f.request(action(pid, 'upgrade'), body)).status, 400);
  for (const token of ['reader', 'peer']) {
    assert.equal((await f.request('/plan', plan, { token })).status, 403);
    assert.equal((await attempt(body, token)).status, 403);
  }
  f.instance.state = 'running';
  assert.equal((await attempt(body)).status, 409);
  assert.deepEqual(f.calls, []);
});

test('pinned prerequisites cannot map to a slug, another release, a different file, or a missing dependency', async t => {
  const f = await fixture(t);
  const rows = f.project(pid);
  const body = confirmed(f, rows.next);
  for (const change of [
    ({ info }) => Object.assign(info, { id: 'other123', slug: pid }),
    ({ next }) => { next.id = 'other123'; },
    ({ next }) => { next.project_id = 'other123'; },
    ({ next }) => { next.loaders = ['fabric']; },
    ({ next }) => { next.files[0].url = next.files[0].url.replace(pid, 'other123'); },
    ({ next }) => { next.files[0].url = next.files[0].url.replace(next.id, 'other123'); },
    ({ next }) => { next.files[0].url += '?secret=1'; },
    ({ next, versions }) => { versions.push(next); },
  ]) {
    change(f.project(pid));
    const { plan } = (await f.request('/plan', prerequisite(f, rows.next))).body;
    assert.equal(plan.installable, false);
    assert.equal(plan.blockers[0].code, 'MARKETPLACE_PLAN_STALE');
    const failed = await f.settled(await f.request('', body, { key: randomUUID() }), 'failed');
    assert.equal(failed.error.code, 'MARKETPLACE_PLAN_STALE');
  }
  const { next } = f.project(pid);
  const failed = await f.settled(await f.request('', { ...body, expectedSha512: '0'.repeat(128) }, { key: randomUUID() }), 'failed');
  assert.equal(failed.error.code, 'MARKETPLACE_PLAN_STALE');
  next.dependencies = [{ project_id: 'other123', dependency_type: 'required' }];
  const blocked = (await f.request('/plan', prerequisite(f, next))).body.plan;
  assert.equal(blocked.installable, false);
  assert.equal(blocked.newProjectOnly, true);
  assert.equal(blocked.dependencies.missing[0].projectId, 'other123');
  assert.equal((await f.settled(await f.request('', body, { key: randomUUID() }), 'failed')).error.code,
    'COMPONENT_PREFLIGHT_FAILED');
  assert.ok(f.calls.every(c => c.url.startsWith('https://api.modrinth.com/v2/project/' + pid)));
  assert.deepEqual(await listComponents(f.root), {});
});

test('guarded installs reject older and disabled projects without upgrading, including legacy receipt identities', async t => {
  const f = await fixture(t, 'fabric');
  const { entry, current, next } = await f.install();
  const request = prerequisite(f, next);
  const index = join(f.root, '.mc-components/index.json');
  const blocked = async () => {
    const { plan } = (await f.request('/plan', request)).body;
    assert.equal(plan.newProjectOnly, true);
    assert.equal(plan.installable, false);
    assert.equal(plan.blockers[0].code, 'COMPONENT_PROJECT_EXISTS');
    assert.match(plan.blockers[0].message, /已有安装记录/);
  };
  await blocked();
  assert.equal((await f.request(action(pid, 'disable'), {})).status, 200);
  await blocked();
  const before = await readFile(index);
  const op = await f.settled(await f.request('', confirmed(f, next), { key: randomUUID() }), 'failed');
  assert.equal(op.error.code, 'COMPONENT_PROJECT_EXISTS');
  assert.deepEqual(await readFile(index), before);
  assert.deepEqual(await readFile(join(f.root, entry.path + '.disabled')), f.files.get(current.files[0].url));
  assert.deepEqual(f.calls, []);
  const { newProjectOnly, ...normal } = request;
  const regular = (await f.request('/plan', normal)).body.plan;
  assert.equal(regular.installable, true);
  assert.equal(regular.newProjectOnly, undefined);
  for (const legacy of [{ projectId: pid }, { project: { id: pid } }, { source: 'modrinth', project: { slug: entry.project.slug } },
    { artifact: { upstream: { projectId: pid } } }, { artifact: { url: current.files[0].url } }]) {
    await replace(index, JSON.stringify({ schemaVersion: 1, components: { legacy: { ...legacy, enabled: false } } }));
    await blocked();
  }
  assert.equal(f.calls.some(c => f.files.has(c.url)), false);
});

test('imported overrides and older incompatible releases are recognized by receipt, without uploading private information', async t => {
  const f = await fixture(t, 'fabric');
  const { current, next } = f.project(pid);
  current.game_versions = ['1.20.1'];
  const previous = f.files.get(current.files[0].url);
  const info = join(f.root, '.mc-import.json');
  const imported = { path: 'mods/private-name.jar.disabled', size: previous.length,
    sha256: sha(previous), ...current.files[0].hashes };
  const receipt = row => JSON.stringify({ schemaVersion: 2, source: { kind: 'mrpack', path: 'private-path' }, files: [row] });
  await writeFile(info, receipt(imported));
  const { plan } = (await f.request('/plan', prerequisite(f, next))).body;
  assert.equal(plan.installable, false);
  assert.equal(plan.blockers[0].code, 'COMPONENT_PROJECT_EXISTS');
  const op = await f.settled(await f.request('', confirmed(f, next), { key: randomUUID() }), 'failed');
  assert.equal(op.error.code, 'COMPONENT_PROJECT_EXISTS');
  assert.deepEqual(await listComponents(f.root), {});
  assert.doesNotMatch(JSON.stringify([plan, op.error, f.calls]), /private|\.jar|[a-f0-9]{40}/);
  assert.ok(f.calls.every(c => c.url.startsWith('https://api.modrinth.com/')));
  const unrelated = { ...imported, path: 'mods/other.jar', sha512: 'c'.repeat(128), sha1: 'b'.repeat(40) };
  await replace(info, receipt(unrelated));
  assert.equal((await f.request('/plan', prerequisite(f, next))).body.plan.installable, true);
  await replace(info, '{broken');
  assert.equal((await f.request('/plan', prerequisite(f, next))).body.plan.blockers[0].code, 'COMPONENT_STATE_DRIFT');
  await rename(info, info + '.private');
  await symlink(info + '.private', info);
  assert.equal((await f.request('/plan', prerequisite(f, next))).body.plan.blockers[0].code, 'COMPONENT_STATE_DRIFT');
});

test('a competing ordinary install during the download wins without being upgraded, renamed or backed up', async t => {
  const f = await fixture(t);
  const { current, next } = f.project(pid);
  const key = randomUUID();
  let winner;
  f.control.hook = async url => {
    if (url !== next.files[0].url) return;
    const { newProjectOnly, ...ordinary } = confirmed(f, current);
    await f.settled(await f.request('', ordinary, { key: randomUUID() }));
    winner = await listComponents(f.root);
  };
  const body = confirmed(f, next);
  const op = await f.settled(await f.request('', body, { key }), 'failed');
  assert.equal(op.error.code, 'COMPONENT_PROJECT_EXISTS');
  assert.equal((await f.request('', body, { key })).body.operation.id, op.id);
  assert.deepEqual(await listComponents(f.root), winner);
  assert.deepEqual(await readdir(join(f.root, 'plugins')), [current.files[0].filename]);
  assert.deepEqual(await readdir(join(f.root, '.mc-backups/components')), []);
  assert.equal(f.calls.filter(c => f.files.has(c.url)).length, 2);
});

test('a project registered while resolving official metadata prevents even the artifact request', async t => {
  const f = await fixture(t);
  const { next } = f.project(pid);
  const winner = { components: { imported: { source: 'import', enabled: false, project: { id: pid } } } };
  f.control.hook = async url => {
    if (!url.includes('/version?')) return;
    await mkdir(join(f.root, '.mc-components'));
    await writeFile(join(f.root, '.mc-components/index.json'), JSON.stringify(winner));
  };
  const op = await f.settled(await f.request('', confirmed(f, next), { key: randomUUID() }), 'failed');
  assert.equal(op.error.code, 'COMPONENT_PROJECT_EXISTS');
  assert.deepEqual(await listComponents(f.root), winner.components);
  assert.equal(f.calls.some(c => f.files.has(c.url)), false);
});

test('recheck the planning session before returning official component information', async t => {
  const f = await fixture(t);
  const { next } = f.project(pid);
  f.control.hook = () => { f.roles.owner.scopes = ['read']; };
  const result = await f.request('/plan', prerequisite(f, next));
  assert.equal(result.status, 403);
  assert.equal(result.body.plan, undefined);
  assert.equal(f.calls.some(c => f.files.has(c.url)), false);
});

test('a ZIP receipt with only SHA-256 is matched after download, before publication', async t => {
  const f = await fixture(t);
  const { next } = f.project(pid);
  const bytes = f.files.get(next.files[0].url);
  const saved = JSON.stringify({ source: { kind: 'zip' }, schemaVersion: 2,
    files: [{ path: 'plugins/renamed.jar', sha256: sha(bytes), size: bytes.length }] });
  await writeFile(join(f.root, '.mc-import.json'), saved);
  const op = await f.settled(await f.request('', confirmed(f, next), { key: randomUUID() }), 'failed');
  assert.equal(op.error.code, 'COMPONENT_PROJECT_EXISTS');
  assert.equal(f.calls.filter(c => f.files.has(c.url)).length, 1);
  assert.deepEqual(await readdir(f.root), ['.mc-import.json']);
  assert.equal(await readFile(join(f.root, '.mc-import.json'), 'utf8'), saved);
});

test('guarded publication rejects a destination or a registration that appears while copying', async t => {
  const f = await fixture(t);
  const { next } = f.project(pid);
  const file = next.files[0];
  const bytes = f.files.get(file.url);
  const sourcePath = join(f.root, 'staged.jar');
  const target = join(f.root, 'plugins', file.filename);
  const index = join(f.root, '.mc-components', 'index.json');
  await writeFile(sourcePath, bytes);
  const { resolvePrerequisite } = await import('../components/prerequisite.mjs');
  const guard = await resolvePrerequisite(confirmed(f, next), f.instance, f.dataDir,
    { ...f.provider, signal: new AbortController().signal });
  for (const [race, code] of [['file', 'COMPONENT_FILENAME_COLLISION'], ['alias', 'COMPONENT_FILENAME_COLLISION'],
    ['last instant', 'COMPONENT_FILENAME_COLLISION'], ['index', 'COMPONENT_STATE_DRIFT']]) {
    const snapshot = await guard.read(sha(bytes));
    const newProject = { ...snapshot, reauthorize() {}, async recheck() {
      await snapshot.recheck();
      if (race === 'last instant') await writeFile(target, 'occupied', { flag: 'wx' });
    } };
    await assert.rejects(installComponent({ instanceRoot: f.root, kind: f.kind, sourcePath, newProject,
      component: { source: 'modrinth', project: guard.resolved.project }, fileName: file.filename,
      sha256: sha(bytes), copyFileImpl: async (src, dest) => {
        await copyFile(src, dest);
        if (race === 'file') return writeFile(target, 'occupied', { flag: 'wx' });
        if (race === 'alias') return writeFile(target + '.disabled', 'occupied', { flag: 'wx' });
        if (race === 'last instant') return;
        await mkdir(join(f.root, '.mc-components'));
        await writeFile(index, JSON.stringify({ components: { legacy: { projectId: pid } } }), { flag: 'wx' });
      } }), { code });
    if (race !== 'index') {
      const occupant = race === 'alias' ? target + '.disabled' : target;
      assert.equal(await readFile(occupant, 'utf8'), 'occupied');
      await rm(occupant);
    } else assert.deepEqual(await listComponents(f.root), { legacy: { projectId: pid } });
    assert.deepEqual(await readdir(join(f.root, 'plugins')), []);
  }
});

for (const [drift, code] of [['revocation', 'INSTANCE_FORBIDDEN'], ['instance start', 'INSTANCE_RUNNING'],
  ['core switch', 'MARKETPLACE_PLAN_STALE'], ['corrupt download', 'HASH_MISMATCH']]) {
  test('no prerequisite published after ' + drift, async t => {
    const f = await fixture(t);
    const { next } = f.project(pid);
    f.control.hook = url => {
      if (url !== next.files[0].url) return;
      if (drift === 'revocation') f.roles.owner.instanceIds = [];
      if (drift === 'instance start') f.instance.state = 'running';
      if (drift === 'core switch') f.instance.core.type = 'purpur';
      if (drift === 'corrupt download') f.files.set(url, Buffer.alloc(next.files[0].size));
    };
    const op = await f.settled(await f.request('', confirmed(f, next), { key: randomUUID() }), 'failed');
    assert.equal(op.error.code, code);
    assert.equal(f.calls.filter(c => f.files.has(c.url)).length, 1);
    assert.deepEqual(await listComponents(f.root), {});
    assert.deepEqual(await readdir(f.root), []);
  });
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

const privateError = 'private-ticket https://example.invalid/secret?token=private /private/path';
const reply = (status, headers = {}) => ({ status, headers, stream: Readable.from([Buffer.from(privateError)]) });
const unavailable = (id, reason) => ({ componentId: id, status: 'unavailable', ...(reason && { reason }) });

test('per-project and version lookup reasons are isolated, ordered, redacted and read-only', async t => {
  const f = await fixture(t, 'fabric');
  const a = await f.install();
  const b = await f.install('bCd12345');
  const c = await f.install('cDe12345');
  const d = await f.install('dEf12345');
  const e = await f.install('eFg12345');
  const before = await listComponents(f.root);
  c.info.status = 'processing';
  d.versions.pop();
  f.control.hook = url => {
    if (url.endsWith(pid)) return reply(404);
    if (url.includes('/' + b.info.id + '/version?')) return reply(429, { 'retry-after': '47' });
    if (url.endsWith(e.info.id)) return reply(504);
  };
  const result = await f.check([a.entry.id, b.entry.id, c.entry.id, d.entry.id, e.entry.id]);
  assert.deepEqual(result, { status: 200, body: { items: [
    unavailable(a.entry.id, 'not-found'), unavailable(b.entry.id, 'rate-limit'),
    unavailable(c.entry.id, 'unpublished'), { componentId: d.entry.id, status: 'current' },
    unavailable(e.entry.id, 'timeout'),
  ] } });
  assert.equal(f.calls.length, 7);
  assert.ok(f.calls.every(c => new URL(c.url).hostname === 'api.modrinth.com'));
  assert.deepEqual(await listComponents(f.root), before);
});

test('only attested HTTP outcomes and known publication states explain unavailable items', async t => {
  const f = await fixture(t);
  const { info, entry } = await f.install();
  for (const status of ['rejected', 'draft', 'unlisted', 'private', 'withheld', 'scheduled']) {
    info.status = status;
    assert.deepEqual((await f.check()).body.items, [unavailable(entry.id, 'unpublished')]);
  }
  for (const status of [null, undefined, 'archived', privateError]) {
    info.status = status;
    assert.deepEqual((await f.check()).body.items, [unavailable(entry.id)]);
  }
  assert.ok(f.calls.every(c => c.url.endsWith(pid)));
  info.status = 'approved';
  for (const [response, reason] of [
    [() => reply(404), 'not-found'], [() => reply(429), 'rate-limit'], [() => reply(408), 'timeout'],
    [() => reply(403)], [() => reply(401)], [() => reply(503, { 'retry-after': '60' })],
    [() => reply(200)], [() => reply(200, { 'content-length': '1' })],
    [() => reply(302, { location: 'https://example.invalid/private-ticket' })],
    [() => { throw Object.assign(new Error(privateError), { code: 'HTTP_ERROR', detail: { status: 429 } }); }],
    [() => { throw Object.assign(new Error(privateError), { code: 'EACCES' }); }],
  ]) {
    f.calls.length = 0;
    f.control.hook = url => url.includes('/version?') ? response() : undefined;
    assert.deepEqual((await f.check()).body.items, [unavailable(entry.id, reason)]);
    assert.equal(f.calls.length, 2);
  }
});

test('temporary DNS failure is distinguishable from unavailable, unsafe and permanent addresses', async t => {
  const f = await fixture(t);
  const { entry } = await f.install();
  for (const [code, expectedAttempts, reason] of [
    ['EAI_AGAIN', 3, 'network'], ['ENOTFOUND', 1], ['EACCES', 1], [null, 1],
  ]) {
    let attempts = 0;
    f.provider.resolver = async () => {
      attempts++;
      if (!code) return [{ address: '127.0.0.1', family: 4 }];
      throw Object.assign(new Error(privateError), { code });
    };
    assert.deepEqual((await f.check()).body.items, [unavailable(entry.id, reason)]);
    assert.equal(attempts, expectedAttempts);
    assert.equal(f.calls.length, 0);
  }
});

test('pinned transport keeps its retry budget and does not guess the cause of generic errors', async t => {
  const f = await fixture(t);
  const { entry } = await f.install();
  const calls = [];
  let failure;
  // Keep the production resolver validation and error sanitization. No socket is opened.
  t.mock.method(https, 'request', options => {
    calls.push(options);
    const request = new EventEmitter();
    request.destroy = error => { request.emit('error', error); request.emit('close'); };
    request.end = () => {
      if (failure === 'timeout') request.emit('timeout');
      else request.destroy(Object.assign(new Error(privateError), { code: failure }));
    };
    return request;
  });
  delete f.provider.requestImpl;
  for (const [code, attempts, reason] of [
    // The HTTPS adapter redacts socket errors. Only verified transient
    // causes survive privately, never permissions or trust failures.
    ['ECONNRESET', 3, 'network'], ['EACCES', 1], ['timeout', 3, 'timeout'], ['ERR_TLS_CERT_ALTNAME_INVALID', 1],
    ['ETIMEDOUT', 3, 'timeout'], ['ERR_TLS_HANDSHAKE_TIMEOUT', 3, 'timeout'], ['NETWORK_ERROR', 1],
  ]) {
    calls.length = 0;
    failure = code;
    assert.deepEqual((await f.check()).body.items, [unavailable(entry.id, reason)]);
    assert.equal(calls.length, attempts);
    assert.ok(calls.every(o => o.hostname === 'api.modrinth.com' && o.method === 'GET' && o.timeout > 0 && o.timeout <= 8000));
  }
});

test('disconnect while reading a version list aborts the body without reporting a network failure', async t => {
  const f = await fixture(t);
  await f.install();
  const started = Promise.withResolvers();
  const stream = new Readable({ read() { started.resolve(); } });
  const closed = once(stream, 'close');
  f.control.hook = url => url.includes('/version?') ? { status: 200, headers: {}, stream } : undefined;
  const client = new AbortController();
  const pending = f.check(undefined, { signal: client.signal });
  await started.promise;
  client.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await closed;
  assert.equal(f.calls.length, 2);
  f.control.hook = null;
  assert.equal((await f.check()).body.items[0].status, 'available');
});

test('a broken body cannot misclassify a later refusal, revoked session or confirmed upgrade', async t => {
  const f = await fixture(t);
  const { entry, path } = await f.install();
  const confirm = confirmation((await f.check()).body.items[0]);
  const reset = () => ({ status: 200, headers: {}, stream: Readable.from((async function* () {
    yield Buffer.from('[');
    throw Object.assign(new Error(privateError), { code: 'ECONNRESET' });
  })()) });
  f.control.hook = url => url.includes('/version?') ? reset() : undefined;
  assert.deepEqual((await f.check()).body.items, [unavailable(entry.id, 'network')]);
  let tries = 0;
  f.control.hook = () => {
    if (++tries === 1) return reset();
    throw new Error(privateError);
  };
  assert.deepEqual((await f.check()).body.items, [unavailable(entry.id)]);
  assert.equal(tries, 2);
  f.control.hook = () => reply(429);
  const result = await f.request(action(pid, 'upgrade'), confirm);
  assert.equal(result.status, 502);
  assert.equal(result.body.error.code, 'COMPONENT_UPDATE_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(result.body), /private|https:|rate-limit/);
  f.control.hook = url => {
    if (url.includes('/version?')) {
      f.roles.owner.scopes = ['read'];
      return reply(429);
    }
  };
  const denied = await f.check();
  assert.equal(denied.status, 403);
  assert.ok(!denied.body.items);
  assert.ok(!f.transfers.list().some(task => task.kind === 'components.upgrade'));
  assert.ok(f.calls.every(c => new URL(c.url).hostname === 'api.modrinth.com'));
  assert.deepEqual((await listComponents(f.root))[entry.id], entry);
  assert.equal(sha(await readFile(path)), entry.sha256);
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
