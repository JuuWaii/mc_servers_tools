import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPanelCredentialService } from '../auth/panel-credentials.js';
import { SessionStore } from '../auth/sessions.js';
import { WatchService } from '../auth/watch.js';
import { loadConfig } from '../core/config.js';
import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository } from '../db/repositories.js';
import { InstanceService } from '../runtime/instance-service.js';
import { ProcessManager } from '../runtime/process-manager.js';
import { createApp } from '../server/app.js';
import { EventBus } from '../server/events.js';

const invitations = '/watch/invitations';
const remote = 'https://viewer.example';
const admin = randomBytes(32).toString('hex');
const headers = token => token ? { authorization: 'Bearer ' + token } : {};
const min = 60_000;

async function fixture(t, { remoteEnabled = false, panelCredentialsEnabled = false } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'watch-test-'));
  const config = { ...loadConfig({ MC001_DATA_DIR: dataDir }), remoteEnabled, panelCredentialsEnabled, remoteOrigins: [remote] };
  const db = openDatabase(config.dbFile, fileURLToPath(new URL('../db/migrations/', import.meta.url)));
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const bus = new EventBus();
  const instanceService = new InstanceService({ instances, audit, dataDir, bus });
  const processManager = new ProcessManager({ db, instances, dataDir, bus, audit });
  const a = instanceService.create({ name: '松林', core: 'paper', mcVersion: '1.21.4', port: 25565 });
  const b = instanceService.create({ name: '无人岛', core: 'fabric', mcVersion: '26.3', port: 25566 });
  const tokenStore = new SessionStore({ db, staticToken: admin });
  let time = Date.now();
  const now = () => time;
  const restart = () => new WatchService({ instances, processManager, now });
  const services = { instances, instanceService, processManager, audit, watch: restart() };
  if (panelCredentialsEnabled) services.panelCredentials = createPanelCredentialService({
    db, audit, isInstanceAllowed: id => instanceService.authorize(id),
  });
  const errors = [];
  const { server } = createApp({ config, bus, services, tokenStore, logger: { error: (...args) => errors.push(args) } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const base = origin + '/api/v1';
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  async function call(path, token, body, extra = {}, method = body === undefined ? 'GET' : 'POST') {
    const response = await fetch(base + path, {
      method, headers: { 'content-type': 'application/json', ...headers(token), ...extra },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return { status: response.status, body: await response.json(), headers: response.headers };
  }
  const issue = async (instanceIds = [a.id], durationMinutes = 15) => {
    const response = await call(invitations, admin, { instanceIds, durationMinutes }, { origin });
    assert.equal(response.status, 201);
    return response.body;
  };
  const redeem = (code, extra) => call('/watch/redeem', null, { code }, extra);
  const status = (token, extra) => call('/watch/status', token, undefined, extra);
  const revoke = id => call(invitations + '/' + id, admin, undefined, { origin }, 'DELETE');
  return { a, b, instanceService, instances, processManager, audit, bus, tokenStore, services, errors, call, base,
    db, now, issue, redeem, status, revoke, origin, restart, advance: ms => { time += ms; } };
}

test('one concurrent redemption, precise deadlines, narrow projection, no session, audit or event secrets', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('/meta', admin)).body.canManageWatch, true);
  const grants = () => f.call(invitations, admin).then(result => result.body.items);
  const createdAtMs = f.now();
  const instanceIds = [f.b.id, f.a.id];
  const seq = f.bus.seq;
  const auditCount = f.audit.list().length;
  const pending = await f.issue(instanceIds, 720);
  const { id, code } = pending;
  assert.match(code, /^[0-9A-F]{16}$/);
  assert.deepEqual(pending, { id, code, expiresAtMs: createdAtMs + 5 * min, durationMinutes: 720 });
  const record = { id, instanceIds, createdAtMs, durationMinutes: 720 };
  assert.deepEqual(await grants(), [{ ...record, state: 'pending', expiresAtMs: pending.expiresAtMs }]);
  f.advance(4 * min);
  const grouped = code.toLowerCase().match(/.{4}/g).join(' - ');
  const results = await Promise.all([f.redeem(grouped), f.redeem(code)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 401]);
  const { token, expiresAtMs } = results.find(r => r.status === 200).body;
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(expiresAtMs, f.now() + 720 * min);
  assert.deepEqual(await grants(), [{ ...record, state: 'active', expiresAtMs }]);
  const res = await f.status(token, { 'x-request-id': token });
  assert.equal(res.status, 200);
  const empty = { state: 'stopped', playersOnline: null, playersMax: null, uptimeSeconds: null, tps: null };
  assert.deepEqual(res.body, { sampledAtMs: f.now(), expiresAtMs, items: [
    { ...empty, name: '无人岛', core: 'fabric', mcVersion: '26.3' },
    { ...empty, name: '松林', core: 'paper', mcVersion: '1.21.4' },
  ] });
  assert.notEqual(res.headers.get('x-request-id'), token);
  assert.equal(f.tokenStore.verify('Bearer ' + token), null);
  assert.deepEqual(f.tokenStore.list(), []);
  for (const path of ['/meta', '/instances', '/auth/sessions', '/events', invitations]) {
    assert.equal((await f.call(path, token)).status, 401);
  }
  assert.equal((await f.call('/instances/' + f.a.id + '/actions/start', token, {})).status, 401);
  assert.equal(f.bus.seq, seq);
  assert.equal(f.audit.list().length, auditCount);
  assert.deepEqual(f.errors, []);
  assert.deepEqual((await f.revoke(id)).body, { revoked: true });
  assert.equal((await f.status(token)).status, 401);
  assert.deepEqual(await grants(), []);
});

test('board-specific counts reuse an existing owner-checked sample and never outlive its process', async t => {
  const f = await fixture(t);
  const at = Date.now();
  const rec = { startedAtMs: at - 10_000, stopping: false, child: { exitCode: null, signalCode: null },
    playerSample: { startedAtMs: at, promise: Promise.resolve({ online: 0, max: 20, players: ['private'] }) } };
  f.processManager.children.set(f.a.id, rec);
  await f.processManager.sampleBoardPlayers(f.a.id);
  assert.deepEqual(rec.boardSample, { startedAtMs: at, counts: { online: 0, max: 20 } });
  const sample = delta => f.processManager.watchSnapshot(f.a.id, at + delta);
  assert.equal(sample(-10).online, undefined);
  assert.equal(sample(23_999).online, 0);
  assert.equal(sample(24_000).online, undefined);
  rec.stopping = true;
  assert.equal(sample(200).online, undefined);
  rec.stopping = false;
  rec.child.exitCode = 0;
  assert.equal(sample(200), null);
  f.processManager.children.delete(f.a.id);
});

test('read-only current state follows changes and expires player counts without issuing probes or commands', async t => {
  const f = await fixture(t);
  const { token } = (await f.redeem((await f.issue()).code)).body;
  const read = async () => {
    const response = await f.status(token);
    assert.equal(response.body.items.length, 1);
    assert.ok(!JSON.stringify(response.body).includes(f.b.name));
    return response.body.items[0];
  };
  const roster = f.processManager.playerRoster.bind(f.processManager);
  for (const key of ['metrics', 'playerRoster', 'command', 'portStatus']) {
    f.processManager[key] = () => assert.fail('guest triggered ' + key);
  }
  f.instances.setState(f.a.id, 'running', '/private/status', f.now());
  assert.equal((await read()).state, 'unknown');
  const rec = { startedAtMs: f.now() - 12_345, stopping: false, child: { exitCode: null, signalCode: null },
    playerSample: { startedAtMs: f.now(), counts: { online: 0, max: 24, names: ['hidden'] } } };
  f.processManager.children.set(f.a.id, rec);
  assert.deepEqual(await read(), { name: '松林', state: 'running', core: 'paper', mcVersion: '1.21.4',
    playersOnline: 0, playersMax: 24, tps: null, uptimeSeconds: 12 });
  f.advance(10000);
  assert.equal((await read()).playersOnline, null);
  // Only an existing console caller populates the count projection.
  rec.rosterSample = { startedAtMs: f.now(), promise: Promise.resolve({ online: 1, max: 12, players: ['hidden'] }) };
  await roster(f.a.id);
  assert.deepEqual(rec.rosterSample.counts, { online: 1, max: 12 });
  assert.equal((await read()).playersOnline, 1);
  f.advance(1800);
  assert.equal((await read()).playersMax, null);
  rec.stopping = true;
  assert.equal((await read()).state, 'stopping');
  rec.child.exitCode = 0;
  assert.equal((await read()).state, 'unknown');
  f.instances.setState(f.a.id, 'stopped', null, f.now());
  f.instances.updateVersion(f.a.id, { core: 'purpur', mcVersion: '1.21.5' }, f.now());
  f.instances.rename(f.a.id, '林间', 0, f.now());
  assert.equal((await read()).name, '林间');
  assert.equal((await read()).core, 'purpur');
  assert.equal((await read()).mcVersion, '1.21.5');
  f.instances.rename(f.a.id, '/private/127.0.0.1:25565', 1, f.now());
  assert.equal((await read()).name, '服务器');
  f.instances.setDeleted(f.a.id, f.now());
  assert.equal((await f.status(token)).status, 401);
  assert.deepEqual(f.services.watch.list(), { items: [] });
});

test('pending and active expiration, revocation, target replacement, restart and missing service', async t => {
  const f = await fixture(t);
  const revoked = await f.issue();
  assert.equal((await f.revoke(revoked.id)).status, 200);
  assert.equal((await f.redeem(revoked.code)).status, 401);
  const expired = await f.issue();
  f.advance(5 * min);
  assert.equal((await f.redeem(expired.code)).status, 401);
  const active = (await f.redeem((await f.issue()).code)).body;
  f.advance(15 * min - 1);
  assert.equal((await f.status(active.token)).status, 200);
  f.advance(1);
  assert.equal((await f.status(active.token)).status, 401);
  const pending = await f.issue([f.b.id]);
  f.db.prepare('UPDATE instance SET created_at_ms = created_at_ms + 1 WHERE id = ?').run(f.b.id);
  assert.equal((await f.redeem(pending.code)).status, 401);
  const old = (await f.redeem((await f.issue()).code)).body;
  const unused = await f.issue();
  f.services.watch = f.restart();
  assert.equal((await f.status(old.token)).status, 401);
  assert.equal((await f.redeem(unused.code)).status, 401);
  f.services.watch = null;
  assert.equal((await f.call('/meta', admin)).body.canManageWatch, false);
  assert.equal((await f.call(invitations, admin)).status, 404);
  assert.equal((await f.status(old.token)).status, 404);
});

test('paired admin with a spoofed local name, scoped and read sessions and remote origins cannot manage', async t => {
  const f = await fixture(t, { remoteEnabled: true });
  const grant = await f.issue();
  const body = { instanceIds: [f.a.id], durationMinutes: 60 };
  for (const scopes of [['read'], ['read', 'operate', 'admin']]) {
    for (const instanceIds of [null, [f.a.id]]) {
      const { code } = f.tokenStore.createPairingCode({ scopes, instanceIds });
      const { token } = f.tokenStore.redeem({ code, clientName: 'static-local' });
      assert.equal((await f.call('/meta', token)).body.canManageWatch, false);
      assert.equal((await f.call(invitations, token, body)).status, 403);
      assert.equal((await f.call(invitations, token)).status, 403);
      assert.equal((await f.call(invitations + '/' + grant.id, token, undefined, {}, 'DELETE')).status, 403);
      assert.equal((await f.status(token)).status, 401);
    }
  }
  for (const extra of [{ origin: remote }, { 'x-forwarded-for': '127.0.0.1' }, { forwarded: 'by=localhost' }]) {
    assert.equal((await f.call('/meta', admin, undefined, extra)).body.canManageWatch, false);
    assert.equal((await f.call(invitations, admin, body, extra)).status, 403);
  }
  assert.equal((await f.redeem(grant.code, { origin: 'https://untrusted.example' })).status, 403);
  const preflight = await fetch(f.base + invitations, { method: 'OPTIONS', headers: { origin: remote } });
  assert.equal(preflight.status, 403);
  const guest = await f.redeem(grant.code, { origin: remote });
  assert.equal(guest.status, 200);
  assert.equal((await f.status(guest.body.token, { origin: remote })).status, 200);
});

test('panel, guest and static credentials never substitute for each other', async t => {
  const f = await fixture(t, { panelCredentialsEnabled: true });
  const hostBinding = 'watch-fixture';
  const panel = '/auth/panel-credential/';
  const minted = await f.call(panel + 'mint', admin, { instanceIds: [f.a.id], hostBinding }, { origin: f.origin });
  const redeemed = await f.call(panel + 'redeem', null, { code: minted.body.code, hostBinding });
  assert.equal(redeemed.status, 200);
  assert.equal((await f.status(redeemed.body.token)).status, 401);
  assert.equal((await f.call(invitations, redeemed.body.token)).status, 401);
  assert.equal((await f.status(admin)).status, 401);
  const { code } = await f.issue();
  assert.equal((await f.call('/watch/redeem', admin, { code })).status, 401);
  const { token } = (await f.redeem(code)).body;
  assert.equal((await f.call(panel + 'me', token)).status, 401);
  assert.equal((await f.call('/panel/instances', token)).status, 401);
});

test('request, payload and guess limits, strict origin and URL policy, and safe errors', async t => {
  const f = await fixture(t);
  const valid = { instanceIds: [f.a.id], durationMinutes: 60 };
  for (const instanceIds of [[], [f.a.id, f.a.id], ['bad'], Array.from({ length: 13 }, () => randomUUID())]) {
    assert.equal((await f.call(invitations, admin, { ...valid, instanceIds })).status, 400);
  }
  for (const durationMinutes of [30, '60', null]) {
    assert.equal((await f.call(invitations, admin, { ...valid, durationMinutes })).status, 400);
  }
  assert.equal((await f.call(invitations, admin, { ...valid, instanceIds: [randomUUID()] })).status, 404);
  assert.equal((await f.call(invitations, admin, { ...valid, scopes: ['admin'] })).status, 400);
  assert.equal((await f.call(invitations, admin, valid, { origin: remote })).status, 403);
  assert.equal((await f.call(invitations, admin, valid, { 'content-type': 'text/plain' })).status, 400);
  assert.equal((await f.redeem('x'.repeat(1100))).status, 413);
  const invalid = await f.call('/watch/status?token=secret', null, undefined, { 'x-request-id': 'secret' });
  assert.equal(invalid.status, 400);
  assert.ok(!JSON.stringify(invalid.body).includes('secret'));
  assert.equal((await f.call('/watch/unknown', admin)).status, 404);
  assert.equal((await f.call('/watch/status', admin, {})).status, 405);
  const { code } = await f.issue();
  for (let n = 0; n < 20; ++n) assert.equal((await f.redeem('invalid')).status, 401);
  assert.equal((await f.redeem(code)).status, 429);
  f.advance(min);
  const { token } = (await f.redeem(code)).body;
  for (let n = 0; n < 60; ++n) f.services.watch.status('Bearer ' + token);
  assert.equal((await f.status(token)).status, 429);
  f.advance(min);
  f.processManager.watchSnapshot = () => { throw new Error(token); };
  const failure = await f.status(token);
  assert.equal(failure.status, 500);
  assert.ok(!JSON.stringify(failure.body).includes(token));
  assert.deepEqual(f.errors, []);
  for (let n = 1; n < 32; n++) f.services.watch.issue(valid);
  assert.equal((await f.call(invitations, admin, valid)).status, 429);
});

test('local authorization must survive body read and invalid Host cannot enter watch routes', async t => {
  const f = await fixture(t);
  const body = JSON.stringify({ instanceIds: [f.a.id], durationMinutes: 60 });
  let received = Promise.withResolvers();
  const verify = f.tokenStore.verify.bind(f.tokenStore);
  f.tokenStore.verify = header => { received.resolve(); return verify(header); };
  function post(extra) {
    const req = request(f.base + invitations, { method: 'POST', headers: {
      ...headers(admin), origin: f.origin, 'content-type': 'application/json', ...extra,
    } });
    const response = once(req, 'response').then(([res]) => { res.resume(); return res.statusCode; });
    return { req, response };
  }
  const bad = post({ host: 'untrusted.example' });
  bad.req.end(body);
  assert.equal(await bad.response, 403);
  const duplicate = post({ authorization: ['Bearer ' + admin, 'Bearer ' + admin] });
  duplicate.req.end(body);
  assert.equal(await duplicate.response, 400);
  const oversized = post({});
  oversized.req.write(body);
  oversized.req.end(' '.repeat(1025));
  assert.equal(await oversized.response, 413);
  received = Promise.withResolvers();
  const pending = post({});
  pending.req.write(body.slice(0, 2));
  await received.promise;
  f.tokenStore.staticStore = null;
  pending.req.end(body.slice(2));
  assert.equal(await pending.response, 401);
  assert.deepEqual(f.services.watch.list(), { items: [] });
});

test('twelve distinct targets are accepted, a deleted target invalidates the entire grant and failed reads are bounded', async t => {
  const f = await fixture(t);
  const ids = [f.a.id, f.b.id];
  for (let i = 0; i < 10; i++) {
    ids.push(f.instanceService.create({ name: '合成 ' + i, core: 'paper', mcVersion: '1.21.4' }).id);
  }
  const { token } = (await f.redeem((await f.issue(ids, 60)).code)).body;
  const pending = await f.issue(ids);
  assert.equal((await f.status(token)).body.items.length, 12);
  f.instanceService.delete(f.b.id, { confirmName: f.b.name });
  assert.equal((await f.status(token)).status, 401);
  assert.equal((await f.redeem(pending.code)).status, 401);
  assert.deepEqual(f.services.watch.list().items, []);
  assert.equal((await f.call(invitations, admin, { instanceIds: ids, durationMinutes: 60 })).status, 404);
  for (let i = 0; i < 60; i++) assert.throws(() => f.services.watch.status('Bearer wrong'), { status: 401 });
  assert.equal((await f.status('wrong')).status, 429);
  f.advance(min);
  assert.equal((await f.status('wrong')).status, 401);
});
