import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../../../backend/db/database.js';
import { AuditRepository, InstanceRepository } from '../../../backend/db/repositories.js';
import { EventBus } from '../../../backend/server/events.js';
import { OperationService } from '../../../backend/runtime/operations.js';
import { InstanceService } from '../../../backend/runtime/instance-service.js';
import { clientArchive } from '../../../backend/runtime/client-pack/archive.js';
import { commitImport } from '../../../backend/imports/commit.mjs';
import { handle as handleImports } from '../../../backend/imports/routes.mjs';
import { inspectMrpack } from '../../../backend/imports/mrpack.mjs';
import { TransferCenter } from '../../../backend/sources/transfer-center.mjs';
import { runOperation, capacity } from '../../../backend/sources/operations.mjs';
import { downloadVerified } from '../../../backend/sources/http.mjs';
import { resolver, waitFor } from '../transfer-fixture.mjs';

const bodies = [Buffer.from('one'), Buffer.from('second')];
const hash = (data, algorithm) => createHash(algorithm).update(data).digest('hex');

async function prepare(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'pack-before-commit-'));
  const db = openDatabase(join(dataDir, 'meta.db'), fileURLToPath(new URL('../../../backend/db/migrations/', import.meta.url)));
  const bus = new EventBus();
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const service = new InstanceService({ db, dataDir, instances, audit, bus });
  const transfers = new TransferCenter(dataDir);
  await transfers.initialize();
  const operations = new OperationService({ db, bus, transfers });
  const services = { operations, instanceService: service, instances, audit, bus };
  const root = join(dataDir, 'instances');
  const archive = join(dataDir, 'fixture.mrpack');
  const files = bodies.map((body, index) => ({
    path: 'mods/' + index + '.jar', fileSize: body.length, env: { client: 'required', server: 'required' },
    hashes: { sha512: hash(body, 'sha512'), sha1: hash(body, 'sha1') },
    downloads: ['https://cdn.modrinth.com/data/sample/' + index + '.jar'],
  }));
  await writeFile(archive, clientArchive({ minecraft: '1.21.4', 'fabric-loader': '0.16.10' }, files).archive);
  const plan = { ...await inspectMrpack(archive), planId: 'test' };
  assert.deepEqual(plan.blockers, []);
  const rows = () => db.prepare('SELECT id,state,server_port AS port FROM instance').all();
  const locks = () => db.prepare('SELECT instance_id FROM instance_lock').all();
  const gate = Promise.withResolvers();
  t.after(async () => {
    const active = operations.beginShutdown();
    gate.resolve();
    await Promise.all(active.map(op => op.done));
    db.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const requests = [];
  const commits = [];
  const view = () => transfers.list()[0];
  function launch({ fail = false, managedLaunch = false, beforeCommit, name = 'Fixture', confirmed = true, session } = {}) {
    return runOperation({ kind: 'import.commit', services, remoteFile: true, run: ctx => commitImport({
      services, plan, name, signal: ctx.signal, confirmed, session, managedLaunch,
      onProgress: ctx.progress, beginCommit() {
        beforeCommit?.();
        ctx.beginCommit();
        commits.push(view());
      },
      downloadImpl: (url, opts) => downloadVerified(url, { ...opts, resolver,
        requestImpl: async () => {
          const index = files.findIndex(file => file.downloads.includes(url));
          requests.push(index);
          if (index === 1 && requests.length === 2) await gate.promise;
          const body = fail && index === 1 ? Buffer.alloc(bodies[1].length) : bodies[index];
          return { status: 200, headers: {}, stream: [body] };
        },
      }),
    }) });
  }
  return { dataDir, archive, root, transfers, operations, view, launch, rows, locks, gate, requests, commits, services };
}

test('an inbox mrpack can opt in to a reserved local port only on a confirmed, new instance', async t => {
  const f = await prepare(t);
  const inbox = join(f.dataDir, 'imports');
  await mkdir(inbox);
  const inboxName = 'island.mrpack';
  const pack = clientArchive({ minecraft: '1.21.4', 'fabric-loader': '0.16.10' }, []).archive;
  await writeFile(join(inbox, inboxName), pack);
  const admin = { scopes: ['operate', 'admin'], instanceIds: null };
  async function post(tail, body, session = admin) {
    let status, json;
    const req = { method: 'POST', async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } };
    const res = { writeHead(code) { status = code; }, end(data) { json = JSON.parse(data); } };
    const parts = ['api', 'v1', 'imports', ...tail];
    assert.ok(await handleImports({ req, res, parts, config: { dataDir: f.dataDir }, services: f.services, session }));
    return { status, json };
  }
  for (const [extra, session, expected] of [
    [{ port: 25565 }, admin, 400], [{ instanceId: 'existing' }, admin, 400],
    [{ autoPort: 'yes' }, admin, 400], [{}, { scopes: ['operate'] }, 403],
  ]) {
    const { json } = await post(['inspect'], { inboxName }, session);
    assert.equal(Boolean(json.meta.autoPort), expected !== 403);
    const r = await post([], { planId: json.planId, confirm: true, autoPort: true, ...extra }, session);
    assert.equal(r.status, expected);
    assert.equal(f.rows().length, 0);
  }
  for (const name of ['A', 'B']) {
    const { json } = await post(['inspect'], { inboxName });
    assert.equal(json.meta.autoPort, true);
    const r = await post([], { planId: json.planId, confirm: true, autoPort: true, port: null, name });
    assert.equal(r.status, 202);
    await f.operations.whenSettled(r.json.operation.id);
    const op = f.operations.get(r.json.operation.id);
    assert.equal(op.state, 'succeeded', op.error?.message);
    const row = f.rows().find(item => item.id === op.result.instanceId);
    assert.ok(row.port >= 30000 && row.port <= 65535 && row.state === 'stopped');
    const file = await readFile(join(f.root, row.id, 'server.properties'), 'utf8');
    assert.ok(file.split('\n').includes('server-port=' + row.port));
    assert.match(file, /^server-ip=127\.0\.0\.1$/m);
    assert.match(file, /^online-mode=true$/m);
    assert.match(await readFile(join(f.root, row.id, 'eula.txt'), 'utf8'), /eula=false/);
  }
  assert.equal(new Set(f.rows().map(row => row.port)).size, 2);
  assert.deepEqual(await readFile(join(inbox, inboxName)), pack);
});

test('a fully cached managed import still requires authorization and explicit confirmation before reserving a new instance', async t => {
  const f = await prepare(t);
  await f.transfers.configurePackCache(true, () => true);
  f.gate.resolve();
  const first = f.launch({ managedLaunch: true });
  await first.done;
  assert.equal(first.state, 'succeeded');
  const original = f.rows();
  for (const [input, code] of [[{ confirmed: false }, 'IMPORT_CONFIRMATION_REQUIRED'],
    [{ session: { instanceIds: [original[0].id] } }, 'INSTANCE_FORBIDDEN']]) {
    const refused = f.launch({ ...input, name: 'Second', managedLaunch: true });
    await refused.done;
    assert.equal(refused.error.code, code);
    assert.deepEqual(f.rows(), original);
    assert.equal(f.commits.length, 1);
  }
  const next = f.launch({ name: 'Second', managedLaunch: true, beforeCommit() {
    assert.deepEqual(f.rows(), original);
    assert.equal(f.view().pack.reusedFiles, 2);
    assert.equal(f.view().pack.receivedBytes, 9);
  } });
  await next.done;
  assert.equal(next.state, 'succeeded', JSON.stringify(next.error));
  assert.equal(f.view().id, next.id);
  assert.equal(f.view().pack.reusedBytes, 9);
  assert.deepEqual(f.requests, [0, 1]);
  assert.equal(f.commits.length, 2);
  assert.deepEqual(f.locks(), []);
  const rows = f.rows();
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].port, rows[1].port);
  await f.transfers.clearPackCache(() => true);
  for (const row of rows) {
    assert.equal(row.state, 'stopped');
    assert.deepEqual(await readFile(join(f.root, row.id, 'mods/0.jar')), bodies[0]);
    assert.match(await readFile(join(f.root, row.id, 'eula.txt'), 'utf8'), /eula=false/);
  }
});

test('a parked pack releases the worker and can be cancelled without an instance, lock, journal or reserved port', async t => {
  const f = await prepare(t);
  const op = f.launch({ managedLaunch: true });
  await waitFor(() => f.requests.length === 2);
  assert.equal(f.view().pausable, true);
  f.transfers.control(op.id, 'pause');
  f.gate.resolve();
  await waitFor(() => capacity().active === 0);
  assert.equal(f.view().state, 'paused');
  assert.equal(f.view().pack.completed, 1);
  assert.deepEqual(f.rows(), []);
  assert.deepEqual(f.locks(), []);
  f.operations.cancel(op.id);
  await op.done;
  assert.equal(op.state, 'cancelled');
  assert.deepEqual(f.commits, []);
  assert.deepEqual(f.rows(), []);
  assert.deepEqual(f.locks(), []);
  assert.deepEqual(await readdir(f.root), ['.staging']);
  assert.deepEqual(await readdir(join(f.root, '.staging')), []);
  assert.ok(!(await readdir(f.dataDir)).includes('imports'));
});

test('resume verifies every file before reserving a port and makes the publishing step non-cancellable', async t => {
  const f = await prepare(t);
  let after;
  const op = f.launch({ managedLaunch: true, beforeCommit() {
    assert.deepEqual(f.rows(), []);
    assert.deepEqual(f.locks(), []);
    assert.equal(f.view().pack.verifiedBytes, 9);
    queueMicrotask(() => {
      try { f.operations.cancel(op.id); }
      catch (err) { after = err.code; }
    });
  } });
  await waitFor(() => f.requests.length === 2);
  f.transfers.control(op.id, 'pause');
  f.gate.resolve();
  await waitFor(() => capacity().active === 0);
  assert.equal(f.view().state, 'paused');
  f.transfers.control(op.id, 'resume');
  await op.done;
  assert.equal(op.state, 'succeeded', JSON.stringify(op.error));
  assert.equal(after, 'OPERATION_COMMITTING');
  assert.deepEqual(f.requests, [0, 1, 1]);
  assert.equal(f.commits.length, 1);
  assert.equal(f.commits[0].cancellable, false);
  const rows = f.rows();
  assert.equal(rows.length, 1);
  const [{ state, port, id }] = rows;
  assert.equal(state, 'stopped');
  assert.ok(port >= 30000 && port < 65536);
  assert.match(await readFile(join(f.root, id, 'server.properties'), 'utf8'), new RegExp('^server-port=' + port + '$', 'm'));
  for (let i = 0; i < 2; i++) assert.deepEqual(await readFile(join(f.root, id, 'mods', i + '.jar')), bodies[i]);
  assert.deepEqual(f.locks(), []);
  assert.deepEqual(await readdir(join(f.root, '.staging')), []);
});

for (const mode of ['mismatch', 'replacement', 'late cancellation', 'shutdown']) {
  test(mode + ' leaves no published pack, reservation or unfinished staging', async t => {
    const f = await prepare(t);
    const op = f.launch({ fail: mode === 'mismatch', beforeCommit: () => {
      if (mode === 'late cancellation') f.operations.cancel(op.id);
    } });
    await waitFor(() => f.requests.length === 2);
    if (mode === 'replacement') await writeFile(f.archive, Buffer.from('edited'));
    if (mode === 'shutdown') f.operations.beginShutdown();
    f.gate.resolve();
    await op.done;
    assert.equal(op.state, ['late cancellation', 'shutdown'].includes(mode) ? 'cancelled' : 'failed');
    if (mode === 'mismatch') assert.equal(op.error.code, 'HASH_MISMATCH');
    if (mode === 'replacement') assert.equal(op.error.code, 'ARCHIVE_CHANGED');
    assert.deepEqual(f.rows(), []);
    assert.deepEqual(f.locks(), []);
    assert.deepEqual(f.commits, []);
    assert.deepEqual(await readdir(f.root), ['.staging']);
    assert.deepEqual(await readdir(join(f.root, '.staging')), []);
  });
}

test('reject redirected pack staging before any request', async t => {
  const f = await prepare(t);
  const external = join(f.dataDir, 'unmanaged');
  await mkdir(external);
  await mkdir(f.root);
  await symlink(external, join(f.root, '.staging'));
  const op = f.launch();
  await op.done;
  assert.equal(op.state, 'failed');
  assert.equal(op.error.code, 'INSTANCE_ROOT_INVALID');
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.rows(), []);
  assert.deepEqual(await readdir(external), []);
});
