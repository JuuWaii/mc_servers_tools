import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { openDatabase } from '../db/database.js';
import { InstanceRepository } from '../db/repositories.js';
import { OperationService } from '../runtime/operations.js';
import { createApp } from '../server/app.js';
import { EventBus } from '../server/events.js';
import { MarketplaceAttempts } from '../sources/marketplace-attempts.mjs';

const projectId = 'Ab123CdE';
const versionId = 'aB12CD3e';
const reviewedHash = '1'.repeat(128);
const upstreamHash = '2'.repeat(128);
const component = { source: 'modrinth', projectIdOrSlug: projectId, versionId, kind: 'plugin', confirm: true, expectedSha512: reviewedHash };
const pack = { projectId, versionId, gameVersion: '1.21.4', loader: 'fabric', name: 'Recovery fixture', confirm: true, expectedSha512: reviewedHash };
const packPath = '/sources/marketplace/pack-import';
const getAttempt = key => `/sources/marketplace/install-attempts/${key}`;

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'mc001-marketplace-recovery-'));
  const db = openDatabase(join(dataDir, 'data.sqlite'), fileURLToPath(new URL('../db/migrations/', import.meta.url)));
  const repo = new InstanceRepository(db);
  const a = randomUUID();
  const b = randomUUID();
  const instances = new Map();
  for (const [i, id] of [a, b].entries()) {
    const rootDir = join(dataDir, id);
    await mkdir(rootDir);
    repo.insert({ id, name: `fixture-${i}`, mcVersion: '1.21.4', core: 'paper', rootDir, state: 'stopped', port: 38000 + i, createdAtMs: 1, updatedAtMs: 1 });
    instances.set(id, { id, state: 'stopped', core: { type: 'paper' }, mcVersion: '1.21.4', isolation: { rootDir } });
  }
  const bus = new EventBus();
  const emitted = [];
  const publish = bus.publish.bind(bus);
  bus.publish = (...args) => { emitted.push(args); return publish(...args); };
  const operations = new OperationService({ db, bus, audit: { append() {} } });
  const branch = { type: 'plugin', release: null, entered: null, reads: 0 };
  const roles = {
    owner: { sessionId: 'marketplace-fixture-owner', scopes: ['read', 'operate', 'admin'], instanceIds: null },
    peer: { sessionId: 'marketplace-fixture-peer', scopes: ['read', 'operate', 'admin'], instanceIds: null },
    scopedPeer: { sessionId: 'marketplace-fixture-peer', scopes: ['read', 'operate'], instanceIds: [b] },
    reader: { sessionId: 'marketplace-fixture-owner', scopes: ['read'], instanceIds: [a] },
    withoutTarget: { sessionId: 'marketplace-fixture-owner', scopes: ['read', 'operate'], instanceIds: [b] },
  };
  const provider = {
    resolver: async () => [{ address: '93.184.216.34', family: 4 }],
    async requestImpl(rawUrl) {
      const { pathname } = new URL(rawUrl);
      const pack = branch.type === 'modpack';
      if (pathname.endsWith(`/${projectId}`)) {
        branch.reads += 1;
        if (branch.entered) branch.entered();
        if (branch.release) await branch.release;
        return json({ id: projectId, project_type: branch.type, slug: 'fixture', server_side: 'required' });
      }
      const file = pack ? 'demo.mrpack' : 'demo.jar';
      return json([{
        id: versionId, loaders: [pack ? 'fabric' : 'paper'], game_versions: ['1.21.4'],
        files: [{ filename: file, url: `https://cdn.modrinth.com/data/${projectId}/versions/${versionId}/${file}`, hashes: { sha1: 'a'.repeat(40), sha512: upstreamHash }, size: 64 }],
      }]);
    },
  };
  function json(body) {
    return { status: 200, headers: {}, stream: Readable.from([Buffer.from(JSON.stringify(body))]) };
  }
  const services = {
    instances: repo, operations,
    marketplaceAttempts: new MarketplaceAttempts({ db, operations, instances: repo }),
    instanceService: { getOrThrow: id => instances.get(id) },
    marketplaceModrinthOptions: provider,
  };
  const tokenStore = { verify: header => roles[header.replace('Bearer ', '')], hasScope: (session, scope) => session.scopes.includes(scope) };
  const config = { port: 0, dataDir, limits: { authFailuresPerMinute: 30 } };
  const { server } = createApp({ config, services, tokenStore, bus });
  t.after(async () => {
    try {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } finally {
      db.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  async function request(path, { token = 'owner', key, body, dropBody = false } = {}) {
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    if (key) headers['idempotency-key'] = key;
    const res = await fetch(base + path, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined });
    if (dropBody) { await res.body.cancel(); return { status: res.status }; }
    return { status: res.status, body: await res.json() };
  }
  return { a, b, branch, request, operations, emitted, instances, db, services, roles, bus };
}

test('authenticated market recovery identifies one accepted component attempt across dropped, concurrent and replayed responses', async t => {
  const { a, b, branch, request, operations, emitted, instances } = await fixture(t);
  const meta = await request('/meta');
  assert.equal(meta.status, 200);
  assert.equal(meta.body.capabilities.marketplaceInstallRecovery, true);
  assert.match(meta.body.marketplaceRecoveryScope, /^[a-f0-9]{64}$/);
  assert.notEqual(meta.body.marketplaceRecoveryScope, (await request('/meta', { token: 'peer' })).body.marketplaceRecoveryScope);
  assert.equal((await request('/meta', { token: 'reader' })).body.marketplaceRecoveryScope, undefined);

  const key = randomUUID();
  const target = `/instances/${a}/components`;
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  branch.entered = entered;
  branch.release = new Promise(resolve => { release = resolve; });
  t.after(release);
  // The caller abandons this response. Only recovery responses identify the task.
  const ignored = request(target, { body: component, key, dropBody: true });
  await started;
  const attempt = await request(getAttempt(key));
  assert.equal(attempt.status, 200);
  const id = attempt.body.operation.id;
  assert.equal(attempt.body.retryable, false);
  const concurrent = await request(target, { body: { ...component }, key });
  assert.equal(concurrent.status, 202);
  assert.equal(concurrent.body.operation.id, id);
  assert.equal(branch.reads, 1);
  const differentKey = await request(target, { body: component, key: randomUUID() });
  assert.equal(differentKey.status, 409);
  assert.equal(differentKey.body.error.code, 'MARKETPLACE_ATTEMPT_UNRESOLVED');
  assert.equal((await request(`/instances/${b}/components`, { body: component, key })).status, 409);
  assert.equal((await request(target, { body: { ...component, expectedSha512: '3'.repeat(128) }, key })).status, 409);
  assert.equal((await request(target, { body: component, key, token: 'peer' })).status, 404);
  assert.equal((await request(target, { body: component, key, token: 'scopedPeer' })).status, 404);
  assert.equal((await request(getAttempt(key), { token: 'peer' })).status, 404);
  assert.equal((await request(getAttempt(key), { token: 'withoutTarget' })).status, 404);
  assert.equal((await request(`/operations/${id}`, { token: 'peer' })).status, 404);
  assert.equal((await request(`/operations/${id}/cancel`, { body: {}, token: 'peer' })).status, 404);
  assert.deepEqual((await request(`/instances/${a}/operations`, { token: 'peer' })).body.items, []);
  assert.equal((await request(`/instances/${a}/operations/${id}`, { token: 'peer' })).status, 404);
  assert.equal((await request(getAttempt(randomUUID()))).status, 404);
  assert.equal((await request(`/operations/${id}`)).status, 200);

  release();
  assert.equal((await ignored).status, 202);
  await operations.whenSettled(id);
  const terminal = await request(getAttempt(key));
  assert.equal(terminal.body.operation.state, 'failed');
  assert.equal(terminal.body.operation.error.code, 'MARKETPLACE_PLAN_STALE');
  assert.equal(terminal.body.retryable, true);
  assert.equal(emitted.some(event => event[1]?.operationId === id), false);
  instances.get(a).state = 'running';
  const replay = await request(target, { body: component, key });
  assert.equal(replay.status, 202);
  assert.equal(replay.body.operation.id, id);
  assert.equal(replay.body.retryable, true);
  assert.equal(branch.reads, 1);
});

test('pack cancellation reports settling, then allows a new user-confirmed key after cleanup', async t => {
  const { a, branch, request, operations, services, db, bus } = await fixture(t);
  branch.type = 'modpack';
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  branch.entered = entered;
  branch.release = new Promise(resolve => { release = resolve; });
  t.after(release);
  const key = randomUUID();
  const initial = await request(packPath, { body: pack, key });
  assert.equal(initial.status, 202);
  const id = initial.body.operation.id;
  assert.equal(initial.body.operation.instanceId, null);
  await started;
  assert.equal((await request(packPath, { body: pack, key, token: 'peer' })).status, 404);
  assert.equal((await request(getAttempt(key), { token: 'withoutTarget' })).status, 404);
  assert.equal((await request(`/instances/${a}/components`, { body: component, key })).status, 409);
  assert.equal((await request(`/operations/${id}/cancel`, { body: {} })).body.operation.state, 'cancelled');
  const settling = (await request(getAttempt(key))).body;
  assert.equal(settling.operation.state, 'cancelled');
  assert.equal(settling.settling, true);
  assert.equal(settling.retryable, false);
  const duplicate = await request(packPath, { body: pack, key: randomUUID() });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.error.code, 'MARKETPLACE_ATTEMPT_UNRESOLVED');
  assert.equal(branch.reads, 1);
  release();
  await operations.whenSettled(id);
  const settled = (await request(getAttempt(key))).body;
  assert.equal(settled.operation.state, 'cancelled');
  assert.equal(settled.retryable, true);
  assert.equal(settled.settling, undefined);

  // Clear both runtime maps as at daemon restart; the row and mapping survive.
  const restarted = new OperationService({ db, bus, audit: { append() {} } });
  services.operations = restarted;
  services.marketplaceAttempts = new MarketplaceAttempts({ db, instances: services.instances, operations: restarted });
  services.marketplaceAttempts.reconcileInterrupted();
  const orderedDifferently = Object.fromEntries(Object.entries(pack).reverse());
  const replay = (await request(packPath, { body: orderedDifferently, key })).body;
  assert.equal(replay.operation.id, id);
  assert.equal(replay.retryable, true);
  const repeated = await request(packPath, { body: pack, key: randomUUID() });
  assert.equal(repeated.status, 202);
  assert.notEqual(repeated.body.operation.id, id);
  await restarted.whenSettled(repeated.body.operation.id);
});

test('a failed companion insert leaves no operation row and the same request can be sent again', async t => {
  const { a, branch, request, operations, db } = await fixture(t);
  const key = randomUUID();
  const target = `/instances/${a}/components`;
  db.exec(`CREATE TRIGGER fail_attempt BEFORE INSERT ON marketplace_install_attempt
    BEGIN SELECT RAISE(ABORT, 'fixture attempt insert error'); END`);
  assert.equal((await request(target, { body: component, key })).status, 500);
  assert.equal(branch.reads, 0);
  assert.equal((await request(getAttempt(key))).status, 404);
  assert.deepEqual((await request(`/instances/${a}/operations`)).body.items, []);
  db.exec('DROP TRIGGER fail_attempt');
  const response = await request(target, { body: component, key });
  assert.equal(response.status, 202);
  await operations.whenSettled(response.body.operation.id);
  assert.equal((await request(`/instances/${a}/operations`)).body.items.length, 1);
});

test('a terminal failure after the persisted commit barrier remains non-retryable after restart', async t => {
  const { a, request, operations, services, roles, db, bus } = await fixture(t);
  const key = randomUUID();
  const accepted = services.marketplaceAttempts.submit({
    key, session: roles.owner, kind: 'components.install', instanceId: a, body: component,
    run: async ({ beginCommit }) => {
      beginCommit();
      throw Object.assign(new Error('fixture result unknown after publication began'), { code: 'TEST_PUBLISH_UNKNOWN' });
    },
  });
  await operations.whenSettled(accepted.operation.id);
  const terminal = await request(getAttempt(key));
  assert.equal(terminal.body.operation.state, 'failed');
  assert.equal(terminal.body.retryable, false);
  assert.equal(terminal.body.settling, undefined);
  services.operations = new OperationService({ db, bus, audit: { append() {} } });
  services.marketplaceAttempts = new MarketplaceAttempts({ db, instances: services.instances, operations: services.operations });
  services.marketplaceAttempts.reconcileInterrupted();
  const replay = (await request(`/instances/${a}/components`, { body: component, key })).body;
  assert.equal(replay.operation.id, accepted.operation.id);
  assert.equal(replay.retryable, false);
  const unsafeRetry = await request(`/instances/${a}/components`, { body: component, key: randomUUID() });
  assert.equal(unsafeRetry.status, 409);
  assert.equal(unsafeRetry.body.error.code, 'MARKETPLACE_ATTEMPT_UNRESOLVED');
});
