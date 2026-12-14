import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPackShareRoutes } from '../auth/pack-share-routes.js';
import { PackShares } from '../auth/pack-shares.js';
import { SessionStore } from '../auth/sessions.js';
import { WatchService } from '../auth/watch.js';
import { loadConfig } from '../core/config.js';
import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository } from '../db/repositories.js';
import { PackIssue } from '../runtime/client-pack/modrinth.js';
import { InstanceService } from '../runtime/instance-service.js';
import { createApp } from '../server/app.js';
import { EventBus } from '../server/events.js';
import { modrinthLoopback } from './fixtures/modrinth-loopback.js';

const redeem = '/pack-shares/redeem';
const remote = 'https://friend.example';
const shares = id => '/instances/' + id + '/pack-shares';
const ttl = 15 * 60_000;
const sha = data => createHash('sha256').update(data).digest('hex');
const admin = { authorization: 'Bearer ' + randomBytes(32).toString('hex') };
const post = (body, headers) => ({ method: 'POST', body: JSON.stringify(body),
  headers: { 'content-type': 'application/json', ...headers } });

async function fixture(t, remoteEnabled = false) {
  const dataDir = await mkdtemp(join(tmpdir(), 'blockisle-share-'));
  const config = { ...loadConfig({ MC001_DATA_DIR: dataDir }), remoteEnabled, remoteOrigins: [remote] };
  const db = openDatabase(config.dbFile, fileURLToPath(new URL('../db/migrations/', import.meta.url)));
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const bus = new EventBus();
  const instanceService = new InstanceService({ instances, audit, dataDir, bus });
  const a = instanceService.create({ name: 'PRIVATE', core: 'paper', mcVersion: '1.21.4', port: 36001 });
  const b = instanceService.create({ name: 'OTHER', core: 'vanilla', mcVersion: '1.21.4', port: 36002 });
  const tokenStore = new SessionStore({ db, staticToken: admin.authorization.slice(7) });
  const services = { instances, instanceService, audit, watch: new WatchService({ instances }) };
  const errors = [];
  const { server } = createApp({ config, services, tokenStore, bus, logger: { error: (...args) => errors.push(args) } });
  const listen = async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  };
  const close = () => new Promise(resolve => server.close(resolve));
  t.after(async () => {
    await close();
    db.close();
    await rm(dataDir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  await listen();
  const url = path => 'http://127.0.0.1:' + server.address().port + '/api/v1' + path;
  async function call(path, options = { headers: admin }, status = 200) {
    const res = await fetch(url(path), options);
    const body = await res.json();
    assert.equal(res.status, status, path.split('?')[0]);
    return body;
  }
  const path = shares(a.id);
  const preview = () => call('/instances/' + a.id + '/client-pack');
  const issue = async () => call(path, post({ versionId: (await preview()).versionId, confirm: true }, admin), 201);
  return { url, path, preview, issue, call, a, b, services, tokenStore, bus, config, db,
    restart: async () => { await close(); await listen(); } };
}

test('real reviewed export is frozen once and atomically redeemed without any client, account or network access', async t => {
  const f = await fixture(t);
  const { path, a, call, services } = f;
  const initial = await f.preview();
  assert.equal(initial.ready, true);
  const original = await fetch(f.url('/instances/' + a.id + '/client-pack/download'), { headers: admin });
  const bytes = Buffer.from(await original.arrayBuffer());
  const events = f.bus.seq;
  const audits = services.audit.list().length;
  const { code, item } = await f.issue();
  assert.match(code, /^BP1(?:-[0-9A-F]{4}){6}$/);
  assert.match(item.id, /^[0-9a-f]{32}$/);
  assert.ok(Number.isSafeInteger(item.createdAtMs));
  assert.deepEqual(item, { id: item.id, versionId: initial.versionId, createdAtMs: item.createdAtMs,
    expiresAtMs: item.createdAtMs + ttl, size: bytes.length, sha256: sha(bytes) });
  assert.deepEqual(await call(path), { items: [item] });
  assert.deepEqual(await call(shares(f.b.id)), { items: [] });
  await call(shares(f.b.id) + '/' + item.id, { method: 'DELETE', headers: admin }, 404);

  services.instances.updateVersion(a.id, { core: 'paper', mcVersion: '1.21.3' }, Date.now());
  assert.notEqual((await f.preview()).versionId, initial.versionId);
  let extra = 0;
  services.coreReceipts = { getActive() { extra++; throw new Error('no regeneration'); } };
  const input = '  ' + code.toLowerCase().replaceAll('-', ' ') + ' ';
  const results = await Promise.all(Array.from({ length: 10 }, () =>
    fetch(f.url(redeem), post({ code: input }, { 'x-request-id': code }))));
  assert.equal(results.filter(r => r.status === 200).length, 1);
  assert.equal(extra, 0);
  for (const result of results) {
    const h = result.headers;
    assert.ok(!JSON.stringify([...h]).includes(code));
    assert.equal(h.get('cache-control'), 'no-store');
    assert.equal(h.get('set-cookie'), null);
    if (result.status !== 200) {
      assert.equal(result.status, 404);
      assert.equal((await result.json()).error.code, 'NOT_FOUND');
      continue;
    }
    assert.equal(h.get('content-type'), 'application/zip');
    assert.equal(h.get('content-length'), String(item.size));
    assert.equal(h.get('content-disposition'), 'attachment; filename="BlockIsle-client-' + item.versionId.slice(0, 12) + '.mrpack"');
    assert.equal(h.get('etag'), '"' + item.versionId + '"');
    assert.equal(h.get('x-blockisle-sha256'), item.sha256);
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes);
    assert.ok(!bytes.includes(code) && !bytes.includes('PRIVATE') && !bytes.includes(a.id));
  }
  assert.deepEqual(await call(path), { items: [] });
  assert.equal(f.tokenStore.verify('Bearer ' + code), null);
  assert.deepEqual(f.tokenStore.list(), []);
  assert.equal(f.bus.seq, events);
  assert.equal(services.audit.list().length, audits);
});

test('reference grant rechecks the manual JAR, public sources and identity, then freezes exactly the reviewed download', async t => {
  const { call, url, services, tokenStore, bus, db } = await fixture(t);
  const { id } = services.instanceService.create({
    name: 'PRIVATE-MANUAL', core: 'forge', loaderVersion: '54.0.1', mcVersion: '1.21.4', port: 36003,
  });
  const dir = join(services.instances.get(id).rootDir, 'mods');
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'PRIVATE-RENAMED.jar');
  const bytes = Buffer.from('PRIVATE-MANUAL-BYTES');
  await writeFile(file, bytes);
  const jar = { filename: 'public.jar', size: bytes.length, url: 'https://cdn.modrinth.com/data/Project1/versions/Version1/public.jar',
    hashes: { sha512: createHash('sha512').update(bytes).digest('hex'), sha1: createHash('sha1').update(bytes).digest('hex') } };
  const version = { id: 'Version1', project_id: 'Project1', status: 'listed', files: [jar],
    loaders: ['forge'], game_versions: ['1.21.4'], dependencies: [] };
  const project = { id: 'Project1', status: 'approved', project_type: 'mod', title: 'Public Mod',
    license: { id: 'MIT' }, client_side: 'required', server_side: 'optional' };
  const versions = ['Unused99', version.id];
  let onProject;
  const requests = await modrinthLoopback(t, (req, res) => {
    if (req.url.startsWith('/v2/versions?')) {
      return res.end(JSON.stringify([version, { id: 'Unused99', files: [] }]));
    }
    onProject?.();
    res.end(JSON.stringify([project]));
  });
  const path = shares(id);
  const exportPath = '/instances/' + id + '/client-pack/reference';
  const events = bus.seq;
  const audits = services.audit.list().length;
  const preview = await call(exportPath, post({ versions }, admin));
  assert.equal(preview.referenceMatches, 1);
  const versionId = preview.versionId;
  const tag = '"' + versionId + '"';
  const original = await fetch(url(exportPath + '/download'), post({ versions }, { ...admin, 'if-match': tag }));
  assert.equal(original.status, 200);
  const local = Buffer.from(await original.arrayBuffer());
  const body = { versionId, confirm: true, versions };
  const issue = status => call(path + '/reference', post(body, { ...admin, 'x-request-id': 'Unused99' }), status);
  assert.equal(requests.length, 4);
  await call(path, post({ versionId, confirm: true }, admin), 409);
  assert.equal(requests.length, 4);

  // Changed client requirement changes the exact player manifest. Reject the
  // stale confirmation even though the JAR itself is the same.
  project.client_side = 'optional';
  const stale = await issue(409);
  assert.doesNotMatch(JSON.stringify(stale), /Unused99|Version1|PRIVATE|BP1-/);
  project.client_side = 'required';
  project.license.id = 'unknown';
  assert.doesNotMatch(JSON.stringify(await issue(409)), /Public Mod|Unused99|Version1|PRIVATE/);
  project.license.id = 'MIT';
  const verify = tokenStore.verify.bind(tokenStore);
  for (const change of [{ sessionId: 'different' }, { actor: 'another-account' }, { instanceIds: [id] }, null]) {
    onProject = () => {
      tokenStore.verify = header => change && { ...verify(header), ...change };
    };
    await issue(change ? 403 : 401);
    tokenStore.verify = verify;
  }
  onProject = () => db.prepare('UPDATE instance SET created_at_ms=created_at_ms+1 WHERE id=?').run(id);
  await issue(409);
  onProject = undefined;
  await writeFile(file, 'PRIVATE-CHANGED');
  assert.doesNotMatch(JSON.stringify(await issue(409)), /Unused99|Version1|PRIVATE/);
  assert.deepEqual(await call(path), { items: [] });
  await writeFile(file, bytes);

  const before = requests.length;
  const grant = await issue(201);
  assert.equal(requests.length, before + 2);
  const { item, code } = grant;
  assert.deepEqual(Object.keys(grant).sort(), ['code', 'item']);
  assert.match(code, /^BP1(?:-[0-9A-F]{4}){6}$/);
  assert.deepEqual(item, { id: item.id, versionId, createdAtMs: item.createdAtMs,
    expiresAtMs: item.createdAtMs + ttl, size: local.length, sha256: sha(local) });
  assert.deepEqual(await call(path), { items: [item] });
  for (const options of requests) {
    assert.equal(options.hostname, 'api.modrinth.com');
    assert.equal(options.method, 'GET');
    assert.ok(['/v2/versions?ids=%5B%22Unused99%22%2C%22Version1%22%5D',
      '/v2/projects?ids=%5B%22Project1%22%5D'].includes(options.path));
    for (const secret of [id, admin.authorization, dir, 'PRIVATE', jar.hashes.sha1, jar.hashes.sha512, versionId]) {
      assert.ok(!JSON.stringify(options).includes(secret));
    }
  }
  await writeFile(file, 'PRIVATE-AFTER-GRANT');
  await call(redeem, post({ code, versions }), 404);
  const claimed = await fetch(url(redeem), post({ code }));
  assert.equal(claimed.status, 200);
  assert.equal(claimed.headers.get('etag'), tag);
  assert.equal(claimed.headers.get('x-blockisle-sha256'), item.sha256);
  assert.deepEqual(Buffer.from(await claimed.arrayBuffer()), local);
  assert.ok(!local.includes('Unused99') && !local.includes('PRIVATE') && !local.includes(id));
  await call(redeem, post({ code }), 404);
  assert.deepEqual(await call(path), { items: [] });
  assert.equal(requests.length, before + 2);
  assert.equal(bus.seq, events);
  assert.equal(services.audit.list().length, audits);
});

test('authenticated creation distinguishes temporary checks without publishing or replaying a share', async t => {
  const { preview, path, call, services, a } = await fixture(t);
  const { versionId } = await preview();
  const confirm = () => post({ versionId, confirm: true }, admin);
  // Inject the verifier's failures at the inventory boundary, without contacting Modrinth.
  for (const [code, hint] of [['NETWORK', /网络/], ['BUSY', /稍后/], ['HASH'], ['CHANGED'], ['UNVERIFIED']]) {
    let checks = 0;
    services.coreReceipts = { getActive() {
      checks++;
      throw new PackIssue(code, 'PRIVATE', '/private/token');
    } };
    const { error } = await call(path, confirm(), 409);
    assert.equal(checks, 1);
    assert.equal(error.code, 'CONFLICT');
    assert.deepEqual(error.details, hint ? { code } : undefined);
    assert.match(error.message, hint ?? /重新检查/);
    assert.doesNotMatch(JSON.stringify(error), /private|token|BP1-/i);
    assert.deepEqual(await call(path), { items: [] });
  }
  delete services.coreReceipts;
  services.instances.updateVersion(a.id, { core: 'paper', mcVersion: '1.21.3' }, Date.now());
  assert.equal((await call(path, confirm(), 409)).error.details, undefined);
  assert.deepEqual(await call(path), { items: [] });
  services.instances.updateVersion(a.id, { core: 'paper', mcVersion: '1.21.4' }, Date.now());
  const { item } = await call(path, confirm(), 201);
  assert.equal(item.versionId, versionId);
  assert.deepEqual(await call(path), { items: [item] });
});

test('strict confirmation, stale versions, unverified exports, revoke, deletion, replacement and restart', async t => {
  const f = await fixture(t);
  const { path, call } = f;
  const { versionId } = await f.preview();
  const valid = { versionId, confirm: true };
  for (const body of [{ versionId }, { ...valid, confirm: 1 }, { ...valid, versionId: versionId.toUpperCase() },
    { ...valid, archive: 'uploaded bytes' }, { ...valid, code: 'injected' }]) await call(path, post(body, admin), 400);
  await call(path, post({ ...valid, versionId: '0'.repeat(64) }, admin), 409);
  f.services.instances.updateVersion(f.a.id, { core: 'paper', mcVersion: 'unknown' }, Date.now());
  await call(path, post(valid, admin), 409);
  f.services.instances.updateVersion(f.a.id, { core: 'paper', mcVersion: '1.21.4' }, Date.now());
  assert.deepEqual(await call(path), { items: [] });
  const grant = await f.issue();
  const revoke = () => call(path + '/' + grant.item.id, { method: 'DELETE', headers: admin });
  assert.deepEqual(await revoke(), { revoked: true });
  const invalid = async code => {
    const { error } = await call(redeem, post({ code }), 404);
    return [error.code, error.message];
  };
  const missing = await invalid(grant.code);
  for (const input of ['', null, grant.code.slice(4), grant.code + 'x', grant.code + ' '.repeat(50), 'BP1-' + '0'.repeat(24)]) {
    assert.deepEqual(await invalid(input), missing);
  }
  const previous = await f.issue();
  await f.restart();
  assert.deepEqual(await invalid(previous.code), missing);
  const replaced = await f.issue();
  f.db.prepare('UPDATE instance SET created_at_ms=created_at_ms+1 WHERE id=?').run(f.a.id);
  assert.deepEqual(await invalid(replaced.code), missing);
  const deleted = await f.issue();
  await call('/instances/' + f.a.id + '?confirm=PRIVATE', { method: 'DELETE', headers: admin });
  assert.deepEqual(await invalid(deleted.code), missing);
  await call(path, { headers: admin }, 404);
  await call(path, post(valid, admin), 404);
});

test('only the direct local static administrator can manage; remote opt-in opens only guest redemption', async t => {
  const f = await fixture(t, true);
  const { path, call, tokenStore } = f;
  const grant = await f.issue();
  const { versionId, id } = grant.item;
  const body = { versionId, confirm: true };
  const meta = await call('/meta');
  assert.equal(meta.canManagePackShares, true);
  assert.equal(meta.capabilities.clientPackReferenceShare, true);
  const reference = path + '/reference';
  const supplemented = { ...body, versions: ['Version1'] };
  const denied = async headers => {
    const meta = await call('/meta', { headers });
    assert.ok(!Object.hasOwn(meta, 'canManagePackShares'));
    assert.ok(!Object.hasOwn(meta.capabilities, 'clientPackReferenceShare'));
    await call(path, { headers }, 403);
    await call(path, post(body, headers), 403);
    await call(reference, post(supplemented, headers), 403);
    await call(path + '/' + id, { method: 'DELETE', headers }, 403);
  };
  for (const scopes of [['read', 'operate', 'admin'], ['read']]) {
    for (const instanceIds of [null, [f.a.id]]) {
      const { code } = tokenStore.createPairingCode({ instanceIds, scopes });
      const { token } = tokenStore.redeem({ code, clientName: 'static-local' });
      await denied({ authorization: 'Bearer ' + token });
    }
  }
  for (const extra of [{ origin: remote }, { forwarded: 'for=127.0.0.1' }, { via: 'proxy' },
    { 'x-forwarded-host': 'localhost' }, { 'x-real-ip': '127.0.0.1' }]) await denied({ ...admin, ...extra });
  await call(path, post(body), 401);
  await call(reference, post(supplemented), 401);
  const options = { method: 'OPTIONS', headers: { origin: remote, 'access-control-request-method': 'POST' } };
  await call(path, options, 403);
  await call(reference, options, 403);
  const preflight = await fetch(f.url(redeem), options);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'content-type');
  const guest = { origin: remote, 'x-forwarded-for': '192.0.2.3' };
  await call(redeem, post({ code: grant.code }, { origin: 'https://untrusted.example' }), 403);
  f.config.remoteEnabled = false;
  await call(redeem, post({ code: grant.code }, guest), 403);
  await call(redeem, post({ code: grant.code }, { forwarded: 'for=localhost' }), 403);
  f.config.remoteEnabled = true;
  const ok = await fetch(f.url(redeem), post({ code: grant.code.replaceAll('-', '') }, guest));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('access-control-allow-origin'), remote);
  assert.equal(sha(Buffer.from(await ok.arrayBuffer())), grant.item.sha256);
});

test('only reference creation accepts up to 512 explicit public IDs and an 8 KiB body; grants share revocation and expiry', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { path, call, preview, url, config } = await fixture(t);
  const reference = path + '/reference';
  const { versionId } = await preview();
  const ordinary = { confirm: true, versionId };
  const body = { ...ordinary, versions: ['Version1'] };
  const versions = Array.from({ length: 512 }, (_, i) => String(i).padStart(8, '0'));
  const padded = (input, size, headers = admin) => ({ ...post(input, headers), body: JSON.stringify(input).padEnd(size) });
  await call(path, post(body, admin), 400);
  await call(path, padded(ordinary, 513), 413);
  await call(redeem, padded({ code: 'anything' }, 513, {}), 413);
  for (const method of ['GET', 'DELETE', 'PUT']) await call(reference, { headers: admin, method }, 405);
  await call(reference + '?versions=Version1', post(body, admin), 400);
  await call(reference + '/', post(body, admin), 404);
  for (const extra of [{ cookie: 'a=b' }, { range: 'bytes=1-' }, { 'content-type': 'text/plain' },
    { 'content-encoding': 'gzip' }]) await call(reference, post(body, { ...admin, ...extra }), 400);
  for (const bad of [null, [], ordinary, { ...body, confirm: 1 }, { ...body, versionId: 'wrong' },
    { ...body, archive: 'PRIVATE' }, { versions, confirm: true }, { versions, versionId },
    ...[null, [], 'Version1', ['Version1', 'Version1'], [...versions, 'Version1'],
      ['../token'], ['Version_'], ['Version1\n'], ['版本000000'], [12345678], [['Version1']]]
      .map(versions => ({ ...body, versions }))]) {
    const { error } = await call(reference, post(bad, admin), 400);
    assert.doesNotMatch(JSON.stringify(error), /PRIVATE|Version1|token/i);
  }
  await call(reference, padded(body, 8193), 413);
  const req = request(url(reference), { method: 'POST', headers: post(body, admin).headers });
  const done = once(req, 'response');
  req.write(JSON.stringify(body));
  req.end(' '.repeat(8192));
  const [res] = await done;
  res.resume();
  assert.equal(res.statusCode, 413);
  assert.deepEqual(await call(path), { items: [] });

  // A pack without manual mods has zero matches. The explicit input remains
  // valid, even at the limit, without having to look up unrelated versions.
  const grant = await call(reference, padded({ ...ordinary, versions }, 8192), 201);
  assert.equal(grant.item.versionId, versionId);
  assert.equal(grant.item.expiresAtMs - grant.item.createdAtMs, ttl);
  assert.deepEqual(await call(path), { items: [grant.item] });
  assert.deepEqual(await call(path + '/' + grant.item.id, { method: 'DELETE', headers: admin }), { revoked: true });
  await call(redeem, post({ code: grant.code }), 404);
  const another = await call(reference, post(body, admin), 201);
  t.mock.timers.tick(ttl);
  await call(redeem, post({ code: another.code }), 404);
  assert.deepEqual(await call(path), { items: [] });
  config.limits.maxBodyBytes = 1024;
  await call(reference, padded(body, 1025), 413);
});

test('noncanonical requests, ambiguous headers and credentials cannot spend a code or submit an upload', async t => {
  const f = await fixture(t);
  const { call, path } = f;
  const grant = await f.issue();
  const { code } = grant;
  for (const extra of [{ cookie: 'a=b' }, { 'content-encoding': 'gzip' }, { range: 'bytes=1-2' },
    { 'content-type': 'text/plain' }, { 'proxy-authorization': 'secret' }]) {
    await call(redeem, post({ code }, extra), 400);
  }
  await call(redeem, post({ code }, admin), 401);
  await call(redeem, { method: 'GET' }, 405);
  await call(redeem, post({ code, extra: true }), 404);
  await call(redeem, post({ code: 'x'.repeat(520) }), 413);
  await call(redeem + '?code=unused', post({ code }), 400);
  await call(redeem + '/', post({ code }), 404);
  await call(path + '?extra=1', { headers: admin }, 400);
  await call(path + '/' + grant.item.id, { ...post({}, admin), method: 'DELETE' }, 400);
  await call(path + '/' + grant.item.id, { headers: admin }, 405);
  await call(path, { method: 'PUT', headers: admin }, 405);
  await call(shares(f.a.id.toUpperCase()), { headers: admin }, 404);
  const raw = async (extra, expected, large = false) => {
    const req = request(f.url(redeem), { method: 'POST', headers: { 'content-type': 'application/json', ...extra } });
    const done = once(req, 'response');
    req.write('{"code":');
    if (large) req.write(' '.repeat(513));
    req.end(JSON.stringify(code) + '}');
    const [res] = await done;
    res.resume();
    assert.equal(res.statusCode, expected);
  };
  await raw({ host: 'untrusted.example' }, 403);
  await raw({ 'content-type': ['application/json', 'text/plain'] }, 400);
  await raw({}, 413, true);
  assert.deepEqual(await call(path), { items: [grant.item] });
});

test('failed guest guesses spend only the share budget; administrative and watch operations still work', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 60; i++) await f.call(redeem, post({ code: 'invalid' }), 404);
  await f.call(redeem, post({ code: 'invalid' }), 429);
  const grant = await f.issue();
  assert.deepEqual(await f.call(f.path), { items: [grant.item] });
  const invitation = await f.call('/watch/invitations', post({ instanceIds: [f.a.id], durationMinutes: 15 }, admin), 201);
  const viewer = await f.call('/watch/redeem', post({ code: invitation.code }));
  await f.call(f.path, { headers: { authorization: 'Bearer ' + viewer.token } }, 401);
  assert.deepEqual(await f.call(f.path + '/' + grant.item.id, { headers: admin, method: 'DELETE' }), { revoked: true });
});

test('session loss before a body finishes or after export prevents sharing, including identity changes', async t => {
  const f = await fixture(t);
  const { versionId } = await f.preview();
  const body = { versionId, confirm: true };
  const started = Promise.withResolvers();
  const verify = f.tokenStore.verify.bind(f.tokenStore);
  f.tokenStore.verify = header => { started.resolve(); return verify(header); };
  const req = request(f.url(f.path), { method: 'POST', headers: { ...admin, 'content-type': 'application/json' } });
  const result = once(req, 'response');
  req.write(' ');
  await started.promise;
  f.tokenStore.verify = () => null;
  req.end(JSON.stringify(body));
  const [response] = await result;
  response.resume();
  assert.equal(response.statusCode, 401);
  let checks = 0;
  f.services.coreReceipts = { getActive() { checks++; } };
  f.tokenStore.verify = header => checks ? { ...verify(header), sessionId: randomUUID() } : verify(header);
  await f.call(f.path, post(body, admin), 403);
  assert.ok(checks >= 2);
  f.tokenStore.verify = verify;
  assert.deepEqual(await f.call(f.path), { items: [] });
});

test('an instance replaced while a submission is arriving cannot inherit confirmation even for the same version', async t => {
  const f = await fixture(t);
  const { versionId } = await f.preview();
  const parsed = Promise.withResolvers();
  const get = f.services.instances.get.bind(f.services.instances);
  f.services.instances.get = id => { parsed.resolve(); return get(id); };
  let exports = 0;
  f.services.coreReceipts = { getActive() { exports++; } };
  const req = request(f.url(f.path), { method: 'POST', headers: { ...admin, 'content-type': 'application/json' } });
  const response = once(req, 'response');
  req.write(' ');
  await parsed.promise;
  f.db.prepare('UPDATE instance SET created_at_ms=created_at_ms+1 WHERE id=?').run(f.a.id);
  req.end(JSON.stringify({ versionId, confirm: true }));
  const [res] = await response;
  res.resume();
  assert.equal(res.statusCode, 409);
  assert.equal(exports, 0);
  assert.deepEqual(await f.call(f.path), { items: [] });
});

test('per-file, cross-instance and count caps include in-flight output, checked again at commit', t => {
  const MiB = 1024 ** 2;
  const a = randomUUID();
  const b = randomUUID();
  const store = new PackShares({ get: id => ({ id, createdAtMs: 1 }) });
  t.after(() => store.close());
  const preview = { ready: true, versionId: 'a'.repeat(64) };
  const plan = id => store.plan(id, { versionId: preview.versionId, confirm: true });
  const one = plan(a);
  const two = plan(b);
  const issue = (plan, archive) => store.issue(plan, { preview, archive });
  const full = { status: 429 };
  assert.throws(() => issue(one, Buffer.alloc(4 * MiB + 1)), { status: 413 });
  const input = Buffer.alloc(4 * MiB, 5);
  const first = issue(one, input);
  input.fill(0);
  const outgoing = store.redeem({ code: first.code });
  assert.equal(sha(outgoing.archive), first.item.sha256);
  assert.deepEqual(store.list(a).items, []);
  const second = issue(two, input);
  assert.throws(() => plan(a), full);
  assert.throws(() => issue(one, Buffer.from('1')), full);
  outgoing.release();
  store.revoke(b, second.item.id);
  for (let i = 0; i < 8; i++) issue(i % 2 ? one : two, Buffer.from('2'));
  assert.throws(() => issue(two, Buffer.from('3')), full);
  store.forget(a);
  assert.equal(store.list(a).items.length, 0);
  assert.equal(store.list(b).items.length, 4);
  issue(two, Buffer.from('4'));
});

test('unused snapshots are released even without polls; wall time and instance generation also gate redemption', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 100;
  const row = { id: randomUUID(), createdAtMs: 1 };
  const store = new PackShares({ get: () => row }, () => now);
  t.after(() => store.close());
  const versionId = 'f'.repeat(64);
  const plan = store.plan(row.id, { versionId, confirm: true });
  const issue = () => store.issue(plan, { preview: { ready: true, versionId }, archive: Buffer.from('1') });
  const first = issue();
  t.mock.timers.tick(ttl - 1);
  assert.deepEqual(store.list(row.id).items, [first.item]);
  t.mock.timers.tick(1); // wall clock held still, so this tests the timer
  assert.deepEqual(store.list(row.id).items, []);
  const expired = issue();
  now += ttl;
  assert.throws(() => store.redeem({ code: expired.code }), { status: 404 });
  const other = issue();
  row.createdAtMs++;
  assert.throws(() => issue(), { status: 409 });
  assert.throws(() => store.issue(plan, { preview: { ready: false, code: 'NETWORK' } }),
    { status: 409, details: undefined });
  assert.throws(() => store.redeem({ code: other.code }), { status: 404 });
});

test('disconnect cancels preparation, drops an undelivered code and never reopens an interrupted download', async t => {
  const row = { id: randomUUID(), createdAtMs: 1 };
  const path = '/api/v1' + shares(row.id);
  const versionId = 'a'.repeat(64);
  const prepared = { preview: { ready: true, versionId }, archive: Buffer.alloc(4 * 1024 ** 2) };
  let started;
  let interrupted = 0;
  const routes = createPackShareRoutes({
    config: { limits: {} },
    services: { instances: { get: () => row } },
    tokenStore: { hasScope: () => true, staticStore: { verify: () => true } },
    authenticate: () => ({ clientName: 'static-local', instanceIds: null, expiresAtMs: null, sessionId: 'admin' }),
    loadClientPacks: async () => async (_, signal, versions) => {
      if (started) {
        started.resolve(versions);
        await once(signal, 'abort');
        interrupted++;
      }
      return prepared;
    },
  });
  t.after(routes.close);
  const request = async (res, body, pathname = path) => {
    const req = { url: pathname, method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json' },
      rawHeaders: [], socket: { localAddress: '127.0.0.1', remoteAddress: '127.0.0.1' },
      async *iterator() { yield Buffer.from(JSON.stringify(body)); } };
    let result;
    await routes.handle(req, res, { pathname }, (_, data) => { result = data; });
    return result;
  };
  const list = () => request(new EventEmitter());
  const body = { versionId, confirm: true };
  const reference = { ...body, versions: ['Version1'] };
  for (const input of [body, reference]) {
    started = Promise.withResolvers();
    const closed = new EventEmitter();
    const pending = request(closed, input, input.versions ? path + '/reference' : path);
    assert.deepEqual(await started.promise, input.versions);
    closed.destroyed = true;
    closed.emit('close');
    await assert.rejects(pending, { status: 403 });
  }
  assert.equal(interrupted, 2);
  started = undefined;
  // A legacy verifier which ignored the extra argument cannot issue a grant.
  await assert.rejects(request(new EventEmitter(), reference, path + '/reference'), { status: 409 });
  assert.deepEqual(await list(), { items: [] });
  const lost = new EventEmitter();
  const missing = await request(lost, body);
  lost.emit('close');
  assert.deepEqual(await list(), { items: [] });
  const receive = code => request(Object.assign(new EventEmitter(), {
    writeHead() {}, end() { this.emit('close'); },
  }), { code }, '/api/v1' + redeem);
  await assert.rejects(receive(missing.code), { status: 404 });
  for (let i = 0; i < 3; i++) {
    const delivered = new EventEmitter();
    const { code } = await request(delivered, body);
    delivered.emit('finish');
    delivered.emit('close');
    await receive(code);
    await assert.rejects(receive(code), { status: 404 });
    assert.deepEqual(await list(), { items: [] });
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stalled = Object.assign(new EventEmitter(), {
    writeHead() {}, end() {}, destroy() { this.destroyed = true; },
  });
  const { code } = await request(new EventEmitter(), body);
  await request(stalled, { code }, '/api/v1' + redeem);
  await request(new EventEmitter(), body);
  await assert.rejects(request(new EventEmitter(), body), { status: 429 });
  t.mock.timers.tick(60_000);
  assert.ok(stalled.destroyed);
  await request(new EventEmitter(), body);
  await assert.rejects(receive(code), { status: 404 });
});
