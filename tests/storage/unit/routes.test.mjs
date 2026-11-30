import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { testDir, makeTestInstance, fakeEvents } from '../helpers.mjs';
import { handle, resetForTests } from '../../../backend/storage/routes.mjs';
import { InMemoryStorageRepository } from '../../../backend/storage/repo.js';

function fakeRes() {
  const res = {
    status: null,
    headers: null,
    body: null,
    locals: { requestId: 'req-test' },
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
    },
    end(payload) {
      this.body = payload ? JSON.parse(payload) : null;
    },
  };
  return res;
}

function fakeOperations() {
  const created = [];
  const signals = [];
  return {
    created,
    signals,
    create({ kind, instanceId }) {
      const controller = new AbortController();
      const op = { id: `op-${created.length + 1}`, kind, instanceId, state: 'queued', cancellable: true, controller, progress: { phase: 'queued', done: 0, total: 0, bytes: 0 }, error: null };
      created.push(op);
      return op;
    },
    start(op, run) {
      op.state = 'running';
      const controller = new AbortController();
      signals.push(controller.signal);
      // 与 runtime OperationService.start 一致：run 在微任务中执行，避免同步调用假设
      op.done = Promise.resolve()
        .then(() => run({ signal: controller.signal, progress: (p) => (op.progress = { ...op.progress, ...p }) }))
        .then(() => (op.state = 'succeeded'))
        .catch((e) => {
          op.state = 'failed';
          op.error = { code: e?.code, message: String(e?.message ?? e) };
        });
      return op;
    },
    view(op) {
      return { id: op.id, kind: op.kind, instanceId: op.instanceId, state: op.state, progress: op.progress, error: op.error };
    },
  };
}

function fakeLocks() {
  const calls = [];
  const releases = [];
  return {
    calls,
    releases,
    async acquire(instanceId, options = {}) {
      calls.push({ instanceId, options });
      let released = false;
      return {
        ownerToken: `tok-${calls.length}`,
        instanceId,
        purpose: options.purpose,
        async release() {
          if (!released) {
            released = true;
            releases.push(instanceId);
          }
        },
        async heartbeat() {},
      };
    },
  };
}

function fakeServices(inst, { operations = null, maintenance = null, locks = null } = {}) {
  return {
    instances: { get: (id) => (id === inst.id ? inst : null) },
    instanceService: { getOrThrow: (id) => (id === inst.id ? { ...inst, core: { type: 'paper', version: '1.21.4-232' } } : null) },
    storageRepository: new InMemoryStorageRepository(),
    instanceLocks: locks ?? fakeLocks(),
    ...(operations ? { operations } : {}),
    ...(maintenance ? { instanceMaintenance: maintenance } : {}),
  };
}

function jsonReq(method, body) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  return req;
}

function ctx({ inst, session, method, url, body, services = null }) {
  const parsed = new URL(url, 'http://127.0.0.1:31000');
  return {
    req: jsonReq(method, body),
    res: fakeRes(),
    url: parsed,
    session,
    parts: parsed.pathname.split('/').filter(Boolean),
    services: services ?? fakeServices(inst),
    config: { limits: { maxBodyBytes: 1024 * 1024 } },
    bus: fakeEvents(),
  };
}

const session = (instanceId) => ({ actor: 'local-shell', scopes: ['read', 'operate', 'admin'], instanceIds: [instanceId] });

test('routes：世界列表/快照创建/校验/清单分页', async () => {
  resetForTests();
  const root = testDir('routes');
  const inst = makeTestInstance(root);
  const id = inst.id;
  const services = fakeServices(inst);

  let c = ctx({ inst, session: session(id), method: 'GET', url: `/api/v1/storage/instances/${id}/worlds`, services });
  assert.equal(await handle(c), true);
  assert.equal(c.res.status, 200);
  assert.equal(c.res.body.items.length, 1);

  c = ctx({ inst, session: session(id), method: 'POST', url: `/api/v1/storage/instances/${id}/backups?sync=1`, body: { kind: 'manual', clone: false }, services });
  assert.equal(await handle(c), true);
  assert.equal(c.res.status, 201);
  const snapshotId = c.res.body.snapshot.id;
  assert.equal(c.res.body.snapshot.state, 'ready');

  // 202 + Operation（有 services.operations 时默认异步）
  const operations = fakeOperations();
  const c202 = ctx({ inst, session: session(id), method: 'POST', url: `/api/v1/storage/instances/${id}/backups`, body: { kind: 'manual', clone: false }, services: fakeServices(inst, { operations }) });
  assert.equal(await handle(c202), true);
  assert.equal(c202.res.status, 202);
  assert.equal(c202.res.body.operation.kind, 'storage.snapshot.create');
  await operations.created[0].done;

  // capabilities 明确实现状态（hotBackup 未验证不写 true）
  const capsCtx = ctx({ inst, session: session(id), method: 'GET', url: '/api/v1/storage/capabilities', services });
  assert.equal(await handle(capsCtx), true);
  assert.equal(capsCtx.res.status, 200);
  assert.equal(capsCtx.res.body.storage.snapshots, true);
  assert.notEqual(capsCtx.res.body.storage.hotBackup, true);

  c = ctx({ inst, session: session(id), method: 'POST', url: `/api/v1/storage/instances/${id}/backups/${snapshotId}/verify`, body: {}, services });
  assert.equal(await handle(c), true);
  assert.equal(c.res.status, 200);
  assert.equal(c.res.body.ok, true);

  c = ctx({ inst, session: session(id), method: 'GET', url: `/api/v1/storage/instances/${id}/snapshots/${snapshotId}/manifest?limit=2`, services });
  assert.equal(await handle(c), true);
  assert.equal(c.res.body.items.length, 2);
});

test('routes：实例 ACL 生效；未知路径不处理', async () => {
  resetForTests();
  const root = testDir('routes-acl');
  const inst = makeTestInstance(root);
  const other = { actor: 'x', scopes: ['read', 'operate'], instanceIds: ['someone-else'] };
  const c = ctx({ inst, session: other, method: 'GET', url: `/api/v1/storage/instances/${inst.id}/worlds` });
  await assert.rejects(handle(c), (e) => e.code === 'INSTANCE_FORBIDDEN');

  const c2 = ctx({ inst, session: session(inst.id), method: 'GET', url: `/api/v1/storage/unknown` });
  assert.equal(await handle(c2), false);

  const readOnly = { actor: 'x', scopes: ['read'], instanceIds: [inst.id] };
  const c3 = ctx({ inst, session: readOnly, method: 'POST', url: `/api/v1/storage/instances/${inst.id}/snapshots`, body: {} });
  await assert.rejects(handle(c3), (e) => e.code === 'FORBIDDEN');
});


test('routes：create/restore 走 storage-write 锁（sync 与 202）；无锁 fail-closed；hot/scheduled/停止语义', async () => {
  resetForTests();
  const root = testDir('routes-lock');
  const inst = makeTestInstance(root);
  const sessionAdmin = session(inst.id);
  const locks = fakeLocks();
  const services = fakeServices(inst, { locks });

  let c = ctx({ inst, session: sessionAdmin, method: 'POST', url: `/api/v1/storage/instances/${inst.id}/backups?sync=1`, body: { kind: 'manual', clone: false }, services });
  assert.equal(await handle(c), true);
  assert.equal(c.res.status, 201);
  const snapshotId = c.res.body.snapshot.id;
  assert.equal(locks.calls.length, 1);
  assert.equal(locks.calls[0].instanceId, inst.id);
  assert.equal(locks.calls[0].options.purpose, 'storage-write');
  assert.equal(locks.releases.length, 1, 'sync create 必须在完成后释放锁');

  c = ctx({ inst, session: sessionAdmin, method: 'POST', url: `/api/v1/storage/instances/${inst.id}/backups/${snapshotId}/restore?sync=1`, body: { preRestoreSnapshot: false }, services });
  assert.equal(await handle(c), true);
  assert.equal(c.res.status, 200);
  assert.equal(locks.calls.length, 2);
  assert.equal(locks.calls[1].options.purpose, 'storage-write');
  assert.equal(locks.releases.length, 2);

  // 202 Operation：先建 op → 用 op.controller.signal 抢锁 → runner 完成后 release
  resetForTests();
  const operations = fakeOperations();
  const asyncLocks = fakeLocks();
  const asyncServices = fakeServices(inst, { operations, locks: asyncLocks });
  const c202 = ctx({ inst, session: sessionAdmin, method: 'POST', url: `/api/v1/storage/instances/${inst.id}/backups`, body: { kind: 'manual', clone: false }, services: asyncServices });
  assert.equal(await handle(c202), true);
  assert.equal(c202.res.status, 202);
  await operations.created[0].done;
  assert.equal(asyncLocks.calls.length, 1);
  assert.ok(asyncLocks.calls[0].options.signal instanceof AbortSignal, '202 抢锁应使用 Operation 的 AbortSignal');
  assert.equal(asyncLocks.releases.length, 1, '202 runner 完成后必须 release');

  // running → 409 INSTANCE_RUNNING（不自动 stop）
  resetForTests();
  const runningInst = makeTestInstance(testDir('routes-running'), { state: 'running' });
  const runningServices = fakeServices(runningInst);
  runningServices.instanceService.getOrThrow = () => ({ ...runningInst, state: 'running' });
  const locked = fakeLocks();
  runningServices.instanceLocks = locked;
  runningServices.instances.get = () => ({ ...runningInst, state: 'running' });
  // storage 的 runtime port 用 instanceService.getOrThrow；用 fake runtime 更直接
  runningServices.instanceService.getOrThrow = () => ({ ...runningInst, state: 'running' });
  const cRun = ctx({ inst: runningInst, session: session(runningInst.id), method: 'POST', url: `/api/v1/storage/instances/${runningInst.id}/backups`, body: { kind: 'manual' }, services: runningServices });
  await assert.rejects(handle(cRun), (e) => e.code === 'INSTANCE_RUNNING' && e.status === 409);
  assert.equal(locked.calls.length, 0, 'running 检查应在抢锁前失败');

  // hot/scheduled/stopIfRunning 明确拒绝
  const cHot = ctx({ inst, session: sessionAdmin, method: 'POST', url: `/api/v1/storage/instances/${inst.id}/backups`, body: { mode: 'hot' }, services });
  await assert.rejects(handle(cHot), (e) => e.code === 'NOT_IMPLEMENTED');
  const cSched = ctx({ inst, session: sessionAdmin, method: 'POST', url: `/api/v1/storage/instances/${inst.id}/backups`, body: { kind: 'scheduled' }, services });
  await assert.rejects(handle(cSched), (e) => e.code === 'NOT_IMPLEMENTED');
  const cStop = ctx({ inst, session: sessionAdmin, method: 'POST', url: `/api/v1/storage/instances/${inst.id}/backups`, body: { stopIfRunning: true }, services });
  await assert.rejects(handle(cStop), (e) => e.code === 'BAD_REQUEST');

  // 无锁 provider：fail-closed LOCK_UNAVAILABLE
  resetForTests();
  const noLockServices = fakeServices(inst);
  delete noLockServices.instanceLocks;
  const cNoLock = ctx({ inst, session: sessionAdmin, method: 'POST', url: `/api/v1/storage/instances/${inst.id}/backups?sync=1`, body: { kind: 'manual' }, services: noLockServices });
  await assert.rejects(handle(cNoLock), (e) => e.code === 'LOCK_UNAVAILABLE');
});
