import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTokenStore, generateToken } from '../auth/token.js';
import { loadConfig } from '../core/config.js';
import { openDatabase } from '../db/database.js';

// Check work performed on the first request, not machine-dependent RSS or timing.
// Keep the client on node:http too: fetch itself would initialize Undici.
test('console boot and authenticated reads do not initialize the WebSocket client or managed migration proofs', async t => {
  const http = process.getBuiltinModule('node:http');
  const websocket = t.mock.getter(http, 'WebSocket', () => { throw Error('unexpected WebSocket initialization'); });
  const loaded = new Set();
  const hooks = registerHooks({
    load(url, context, next) {
      loaded.add(url);
      return next(url, context);
    },
  });
  t.after(() => hooks.deregister());
  const [{ createApp }] = await Promise.all([
    import('../server/app.js'),
    import('../runtime/process-manager.js'),
    import('../runtime/managed-migration-operations.js'),
    import('../storage/restore-recovery.js'),
  ]);
  const token = generateToken();
  const { server } = createApp({
    config: loadConfig({}), tokenStore: createTokenStore(token),
    services: { instanceService: { list: () => ({ items: [{ name: '松林' }] }) } },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  function get(path, authenticated = true) {
    const headers = authenticated ? { authorization: 'Bearer ' + token } : {};
    return new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: server.address().port, path, headers }, res => {
        let body = '';
        res.setEncoding('utf8').on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      }).on('error', reject);
    });
  }

  const [meta, list, denied] = await Promise.all([
    get('/api/v1/meta'), get('/api/v1/instances'), get('/api/v1/instances', false),
  ]);
  assert.equal(meta.status, 200);
  assert.equal(JSON.parse(meta.body).capabilities.startupEligibility, true);
  assert.equal(JSON.parse(meta.body).capabilities.core.managedLoaderClone, false);
  assert.equal(loaded.has(new URL('../sources/loader-library-pins.mjs', import.meta.url).href), false);
  assert.equal(list.status, 200);
  assert.deepEqual(JSON.parse(list.body).items, [{ name: '松林' }]);
  assert.equal(denied.status, 401);
  assert.equal(websocket.mock.callCount(), 0);
  for (const name of ['bootstrap', 'manifest', 'snapshot', 'restore', 'archive']) {
    assert.equal(loaded.has(new URL('../storage/' + name + '.js', import.meta.url).href), false, name);
  }
  const seen = name => loaded.has(new URL('../runtime/' + name + '.js', import.meta.url).href);
  assert.ok(seen('generation-launch'));
  for (const name of ['client-pack/discovery', 'migration-service', 'generation-postpublish-rollback', 'first-launch-config-cold-observation',
    'new-instance-generation-journal', 'generation-forward-terminal-db', 'start-attempt-ledger']) {
    assert.equal(seen(name), false, name);
  }

  // Entering the managed path must load the proof readers and still fail
  // closed on an unproven gate, including concurrent first callers.
  const { reserveGenerationLaunch } = await import('../runtime/generation-launch.js');
  const reserve = () => assert.rejects(reserveGenerationLaunch({ gate: {} }),
    error => error.details?.code === 'GENERATION_LAUNCH_UNPROVEN' && error.details.reason === 'terminal');
  await Promise.all([reserve(), reserve()]);
  assert.ok(seen('start-attempt-ledger') && seen('generation-forward-terminal-db'));
});

test('migration writers share one instance, recheck every first caller and pin the startup root', async t => {
  const { createMigrationAccess } = await import('../runtime/migration-access.js');
  const root = await mkdtemp(join(tmpdir(), 'migration-access-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, 'link');
  await mkdir(join(root, 'original'));
  await mkdir(join(root, 'other'));
  await symlink('original', dataDir);
  const options = { dataDir, db: {}, bindings: {}, runtimes: {}, instances: {}, instanceLocks: { assertOwned() {} } };
  const access = createMigrationAccess(options);
  const unopened = createMigrationAccess(options);
  const check = t.mock.fn();
  const [left, , right] = await Promise.all([
    access.commands(check),
    assert.rejects(access.commands(() => { throw new Error('revoked'); }), /revoked/),
    access.commands(check),
  ]);
  assert.equal(check.mock.callCount(), 2);
  assert.equal(left, right);
  assert.equal(left.migrationService.locks, options.instanceLocks);
  assert.equal(left.migrationService.legacyDirectoryConfirm, false);
  assert.equal(left.managedMigrations.isAvailable(), access.isAvailable());
  await rm(dataDir);
  await symlink('other', dataDir);
  await assert.rejects(unopened.commands(check), error => error.details?.code === 'MANAGED_MIGRATION_CACHE_UNSAFE');
});

test('migration reads, out-of-scope callers and revocation during loading cannot initialize writers', async t => {
  const { createApp } = await import('../server/app.js');
  const reader = generateToken(), other = generateToken(), admin = generateToken();
  const tokens = createTokenStore([{ token: reader, scopes: ['read'] }, { token: other, instanceIds: ['other'] }, { token: admin }]);
  let revoked = false;
  const commands = t.mock.fn(async authorize => {
    revoked = true;
    authorize();
    assert.fail('revoked during import');
  });
  const { server } = createApp({
    config: loadConfig({}),
    tokenStore: { ...tokens, verify: header => revoked ? null : tokens.verify(header) },
    services: { instances: { get: id => ({ id }) }, migrationAccess: { list: () => [], commands } },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const request = (token, method) => fetch('http://127.0.0.1:' + server.address().port + '/api/v1/instances/one/migrations', {
    method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: method === 'POST' ? '{}' : undefined,
  });
  assert.equal((await request(reader, 'GET')).status, 200);
  assert.equal((await request(reader, 'POST')).status, 403);
  assert.equal((await request(other, 'POST')).status, 403);
  assert.equal(commands.mock.callCount(), 0);
  assert.equal((await request(admin, 'POST')).status, 401);
  assert.equal(commands.mock.callCount(), 1);
});

test('empty recovery still reconciles orphan operations, and unresolved jobs require their recovery context', async t => {
  const { openStorageRepository } = await import('../storage/repo.js');
  const { recoverRestores } = await import('../storage/restore-recovery.js');
  const db = openDatabase(':memory:', fileURLToPath(new URL('../db/migrations/', import.meta.url)));
  t.after(() => db.close());
  const repo = openStorageRepository(db);
  db.exec(`INSERT INTO operation(id,kind,state,created_at_ms,updated_at_ms)
    VALUES ('interrupted','storage.restore','running',1,1)`);
  const unavailable = new Error('missing storage implementation');
  const loadContext = t.mock.fn(async () => { throw unavailable; });
  await recoverRestores({ repo, now: Date.now, loadContext });
  assert.equal(loadContext.mock.callCount(), 0);
  const row = db.prepare('SELECT state,error_json,cancellable FROM operation').get();
  assert.equal(row.state, 'failed');
  assert.equal(row.cancellable, 0);
  assert.equal(JSON.parse(row.error_json).code, 'STORAGE_RESTORE_INTERRUPTED');
  for (const job of [{ state: 'swapping', tracked: true }, { state: 'failed', tracked: false }]) {
    repo.restoresToRecover = () => [job];
    await assert.rejects(recoverRestores({ repo, now: Date.now, loadContext }), unavailable);
  }
  assert.equal(loadContext.mock.callCount(), 2);
  assert.throws(() => openStorageRepository(null), { code: 'STORAGE_DB_NOT_MIGRATED' });
});

test('first storage readers share the scheduler service, and only an authorized archive request loads tar support', async t => {
  const { createApp } = await import('../server/app.js');
  const db = openDatabase(':memory:', fileURLToPath(new URL('../db/migrations/', import.meta.url)));
  t.after(() => db.close());
  const admin = generateToken(), reader = generateToken();
  const tokenStore = createTokenStore([{ token: admin }, { token: reader, scopes: ['read'], instanceIds: ['other'] }]);
  const services = { instances: { db } };
  let archiveLoads = 0;
  const hooks = registerHooks({
    load(url, context, next) {
      if (url.endsWith('/storage/archive.js')) {
        archiveLoads++;
        throw Error('private backend path');
      }
      return next(url, context);
    },
  });
  t.after(() => hooks.deregister());
  const config = loadConfig({});
  const { server } = createApp({ config, tokenStore, services });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const get = (path, token = admin) => fetch('http://127.0.0.1:' + server.address().port + '/api/v1/storage/' + path, {
    headers: { authorization: 'Bearer ' + token },
  });
  assert.equal((await get('capabilities', generateToken())).status, 401);
  assert.equal(services.storage, undefined);
  const [a, b, scheduled] = await Promise.all([
    get('capabilities'), get('capabilities'),
    import('../storage/bootstrap.js').then(m => m.getStorageService({ services, config })),
  ]);
  assert.equal(scheduled, services.storage);
  for (const reply of [a, b]) {
    assert.equal(reply.status, 200);
    assert.equal((await reply.json()).storage.repo, 'sqlite');
  }
  const path = 'instances/one/backups/test/download';
  assert.equal((await get(path, reader)).status, 403);
  assert.equal(archiveLoads, 0);
  const reply = await get(path);
  assert.equal(archiveLoads, 1);
  assert.equal(reply.status, 503);
  const body = await reply.json();
  assert.equal(body.error.code, 'STORAGE_MODULE_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(body), /private backend path/);
  assert.equal((await get('capabilities')).status, 200);
});

test('on-demand hash workers agree with single-stream verification', async t => {
  const { buildManifest } = await import('../storage/manifest.js');
  const root = await mkdtemp(join(tmpdir(), 'manifest-workers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all(['one', 'two', 'three'].map(name => writeFile(join(root, name), name)));
  const serial = await buildManifest(root);
  const parallel = await buildManifest(root, { concurrency: 2 });
  assert.equal(parallel.hashedCount, 3);
  assert.equal(parallel.manifestHash, serial.manifestHash);
});
