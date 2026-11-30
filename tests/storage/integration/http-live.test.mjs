// 真实 HTTP 集成（进程内启动 backend app + 真实 SQLite 迁移 + 真实 storage 路由）：
// 覆盖规范嵌套路径 /api/v1/instances/{id}/backups、ACL、202 Operation + poll、
// verify、restore 全流程，并在长任务期间测 /health 延迟（事件循环不被阻塞）。
// 不启动 Minecraft；只用合成世界 fixture；不读写用户真实世界。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testDir } from '../helpers.mjs';
import { makeWorld } from '../lib/fixtures.mjs';
import { fileSha256 } from '../lib/fixtures.mjs';
import { loadConfig } from '../../../backend/core/config.js';
import { openDatabase } from '../../../backend/db/database.js';
import { InstanceRepository, AuditRepository, RuntimeRepository, JavaBindingRepository } from '../../../backend/db/repositories.js';
import { EventBus } from '../../../backend/server/events.js';
import { createApp } from '../../../backend/server/app.js';
import { InstanceService } from '../../../backend/runtime/instance-service.js';
import { JavaService } from '../../../backend/runtime/java-service.js';
import { ProcessManager } from '../../../backend/runtime/process-manager.js';
import { OperationService } from '../../../backend/runtime/operations.js';
import { JavaInstaller } from '../../../backend/runtime/java-installer.js';
import { MigrationService } from '../../../backend/runtime/migration-service.js';
import { createTokenStore } from '../../../backend/auth/token.js';
import { InstanceMaintenance } from '../../../backend/runtime/maintenance.js';
import { InstanceLocks } from '../../../backend/runtime/instance-locks.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const MIGRATIONS = path.join(REPO_ROOT, 'backend/db/migrations');

function boot() {
  const root = testDir('http-live');
  const config = loadConfig({ MC001_DATA_DIR: path.join(root, 'data'), MC001_PORT: '0', MC001_BACKUPS_ENABLED: '1' });
  const db = openDatabase(config.dbFile, MIGRATIONS);
  const bus = new EventBus({ bufferSize: config.limits.eventBufferSize });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const runtimes = new RuntimeRepository(db);
  const bindings = new JavaBindingRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: config.dataDir, bindings });
  const javaService = new JavaService({ runtimes, bindings, instances, audit, bus, dataDir: config.dataDir });
  const migrationService = new MigrationService({ db, instances, bindings, audit, bus, dataDir: config.dataDir });
  const operations = new OperationService({ db, bus, audit });
  const javaInstaller = new JavaInstaller({ dataDir: config.dataDir, runtimes, audit, bus, operations });
  const processManager = new ProcessManager({ db, instances, bindings, audit, bus, dataDir: config.dataDir });
  const instanceMaintenance = new InstanceMaintenance();
  const instanceLocks = new InstanceLocks({ db, ownerPid: process.pid, bootId: 'test-boot', staleGraceMs: 50, leaseMs: 120000 });
  return {
    root,
    config,
    db,
    bus,
    instances,
    audit,
    instanceService,
    operations,
    maintenance: instanceMaintenance,
    instanceLocks,
    app: null,
    services: { instances, audit, runtimes, bindings, instanceService, javaService, processManager, operations, javaInstaller, migrationService, translator: null, instanceMaintenance, instanceLocks },
  };
}

test('真实 HTTP：嵌套 backups ACL、202+poll、verify、restore、事件循环延迟', async (t) => {
  const env = boot();
  t.after(() => {
    try {
      env.app?.server?.close();
    } catch {
      /* 已关闭 */
    }
    try {
      env.db.close();
    } catch {
      /* 已关闭 */
    }
  });

  // 创建实例（直接 service 层，避免依赖实例创建 API 的额外能力），并写入合成世界
  const instance = env.instanceService.create({ name: 'HTTP 集成实例', mcVersion: '1.21.4', core: 'paper' });
  const worldRoot = path.join(instance.isolation.rootDir, 'world');
  makeWorld(worldRoot, { levelName: 'HTTP世界', regionCount: 40, regionMiB: 2, dimRegionCount: 2, playerdataCount: 40 });
  fs.writeFileSync(path.join(instance.isolation.rootDir, 'server.properties'), 'level-name=world\n');

  const ADMIN = 'a'.repeat(32);
  const READER = 'b'.repeat(32);
  const OPERATOR = 'c'.repeat(32);
  const STRANGER = 'd'.repeat(32);
  const tokenStore = createTokenStore([
    { token: ADMIN, actor: 'admin' },
    { token: READER, actor: 'reader', scopes: ['read'], instanceIds: [instance.id] },
    { token: OPERATOR, actor: 'operator', scopes: ['read', 'operate'], instanceIds: [instance.id] },
    { token: STRANGER, actor: 'stranger', scopes: ['read', 'operate'], instanceIds: ['someone-else'] },
  ]);
  env.app = createApp({ config: env.config, bus: env.bus, services: env.services, tokenStore, logger: { error: () => {}, info: () => {} } });
  await new Promise((resolve) => env.app.server.listen(0, '127.0.0.1', resolve));
  const port = env.app.server.address().port;
  const base = `http://127.0.0.1:${port}`;

  async function http(token, method, pathname, body) {
    const headers = { authorization: `Bearer ${token}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(base + pathname, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }
  async function health() {
    const t0 = performance.now();
    const res = await fetch(base + '/health');
    await res.text();
    return performance.now() - t0;
  }
  async function waitOperation(opId, token = OPERATOR, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      const r = await http(token, 'GET', `/api/v1/operations/${opId}`);
      assert.equal(r.status, 200);
      last = r.body.operation;
      if (['succeeded', 'failed', 'cancelled'].includes(last.state)) return last;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`operation timeout: ${JSON.stringify(last)}`);
  }

  // ---- capability 准确：已实现为 true，热备未验证不写 true ----
  const caps = await http(READER, 'GET', '/api/v1/storage');
  assert.equal(caps.status, 200);
  assert.equal(caps.body.storage.snapshots, true);
  assert.notEqual(caps.body.storage.hotBackup, true);
  assert.equal(caps.body.storage.repo, 'sqlite');
  assert.equal(caps.body.storage.operationLock, true);
  assert.equal(caps.body.storage.scheduling.snapshot, false);
  assert.equal(caps.body.storage.hotBackup, 'unsupported');
  // 前端 meta capability 必须与实际路由一致（runtime 用 backupsEnabled 控制）
  const meta = await http(READER, 'GET', '/api/v1/meta');
  assert.equal(meta.body.capabilities.backups, true);

  // ---- 规范化嵌套路径 + ACL ----
  const listEmpty = await http(READER, 'GET', `/api/v1/instances/${instance.id}/backups`);
  assert.equal(listEmpty.status, 200);
  assert.deepEqual(listEmpty.body.items, []);
  const forbidden = await http(STRANGER, 'GET', `/api/v1/instances/${instance.id}/backups`);
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.error.code, 'INSTANCE_FORBIDDEN');
  const writeDenied = await http(READER, 'POST', `/api/v1/instances/${instance.id}/backups`, { kind: 'manual', clone: false });
  assert.equal(writeDenied.status, 403);

  // ---- 创建快照：202 + Operation poll ----
  const createRes = await http(OPERATOR, 'POST', `/api/v1/instances/${instance.id}/backups`, { kind: 'manual', clone: false });
  assert.equal(createRes.status, 202, JSON.stringify(createRes.body));
  assert.equal(createRes.body.operation.kind, 'storage.snapshot.create');
  const createOp = await waitOperation(createRes.body.operation.id);
  assert.equal(createOp.state, 'succeeded', JSON.stringify(createOp.error));
  const listAfter = await http(READER, 'GET', `/api/v1/instances/${instance.id}/backups`);
  assert.equal(listAfter.body.items.length, 1);
  const snapshot = listAfter.body.items[0];
  assert.equal(snapshot.state, 'ready');
  assert.equal(snapshot.consistency, 'stopped');
  assert.ok(snapshot.manifest.path);

  // ---- verify（同步 200，但内部 async 不阻塞 loop） ----
  const verify = await http(OPERATOR, 'POST', `/api/v1/instances/${instance.id}/backups/${snapshot.id}/verify`, {});
  assert.equal(verify.status, 200);
  assert.equal(verify.body.ok, true);
  assert.equal(verify.body.fileCount, snapshot.manifest.fileCount);

  // ---- restore：202 + poll；先改世界再恢复 ----
  const targetRegion = path.join(worldRoot, 'region', 'r.0.0.mca');
  const baselineHash = fileSha256(targetRegion);
  const fd = fs.openSync(targetRegion, 'r+');
  fs.writeSync(fd, Buffer.from([0xde, 0xad, 0xbe, 0xef]), 0, 4, 0);
  fs.closeSync(fd);
  assert.notEqual(fileSha256(targetRegion), baselineHash);
  const restoreRes = await http(OPERATOR, 'POST', `/api/v1/instances/${instance.id}/backups/${snapshot.id}/restore`, { preRestoreSnapshot: false });
  assert.equal(restoreRes.status, 202, JSON.stringify(restoreRes.body));
  const restoreOp = await waitOperation(restoreRes.body.operation.id);
  assert.equal(restoreOp.state, 'succeeded', JSON.stringify(restoreOp.error));
  assert.equal(fileSha256(targetRegion), baselineHash);
  const jobs = await http(READER, 'GET', `/api/v1/storage/instances/${instance.id}/restores`);
  assert.equal(jobs.body.items.length, 1);
  assert.equal(jobs.body.items[0].state, 'done');
  assert.equal(env.instanceLocks.inspect(instance.id), null, 'create/restore 完成后 storage-write 锁必须释放');

  // ---- 长任务期间 /health 延迟（事件循环不被阻塞） ----
  const latency = [];
  const create2 = await http(OPERATOR, 'POST', `/api/v1/instances/${instance.id}/backups`, { kind: 'manual', clone: false });
  assert.equal(create2.status, 202, JSON.stringify(create2.body));
  let settled = null;
  const opId = create2.body.operation.id;
  while (!settled) {
    latency.push(await health());
    const r = await http(OPERATOR, 'GET', `/api/v1/operations/${opId}`);
    if (['succeeded', 'failed', 'cancelled'].includes(r.body.operation.state)) settled = r.body.operation;
    else await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(settled.state, 'succeeded');
  latency.sort((a, b) => a - b);
  const p50 = latency[Math.floor(latency.length * 0.5)];
  const p95 = latency[Math.floor(latency.length * 0.95)];
  const max = latency.at(-1);
  t.diagnostic(`storage 长任务期间 /health 延迟：samples=${latency.length} p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms max=${max.toFixed(1)}ms`);
  assert.ok(latency.length > 3, `health 采样数过少：${latency.length}`);
  assert.ok(p95 < 300, `p95 过高（疑似阻塞事件循环）：${p95.toFixed(1)}ms`);
  assert.ok(max < 2000, `max 过高：${max.toFixed(1)}ms`);

  // ---- 取消：202 后立刻取消，operation=cancelled 且不产生 ready 快照 ----
  const beforeCancel = (await http(READER, 'GET', `/api/v1/instances/${instance.id}/backups`)).body.items.filter((s) => s.state === 'ready').length;
  const create3 = await http(OPERATOR, 'POST', `/api/v1/instances/${instance.id}/backups`, { kind: 'manual', clone: false });
  assert.equal(create3.status, 202, JSON.stringify(create3.body));
  await new Promise((resolve) => setTimeout(resolve, 15));
  const cancelled = await http(OPERATOR, 'POST', `/api/v1/operations/${create3.body.operation.id}/cancel`);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.operation.state, 'cancelled');
  await new Promise((resolve) => setTimeout(resolve, 250));
  const afterCancel = (await http(READER, 'GET', `/api/v1/instances/${instance.id}/backups`)).body.items.filter((s) => s.state === 'ready').length;
  assert.equal(afterCancel, beforeCancel, '取消后不应产生新的 ready 快照');
});

test('真实 HTTP：运行中且无 hot adapter → POST backups 同步 409（不得先 202）', async (t) => {
  const env = boot();
  t.after(() => {
    try {
      env.app?.server?.close();
    } catch {
      /* 已关闭 */
    }
    try {
      env.db.close();
    } catch {
      /* 已关闭 */
    }
  });
  const instance = env.instanceService.create({ name: 'Running 实例', mcVersion: '1.21.4', core: 'paper' });
  makeWorld(path.join(instance.isolation.rootDir, 'world'), { regionCount: 2, regionMiB: 1, dimRegionCount: 0, playerdataCount: 2 });
  // 模拟"进程在跑但核心没有 hot 保存适配器"（真实 adapterFor 会在有适配器时返回 hot）
  env.services.processManager = {
    status: () => ({ running: true, pid: 12345, stopping: false }),
    adapterFor: () => ({
      capability: () => 'unsupported',
      quiesce: async () => {
        throw Object.assign(new Error('unsupported'), { code: 'STORAGE_QUIESCE_UNSUPPORTED' });
      },
      release: async () => {},
    }),
    stop: async () => ({ stopped: true, pid: 12345 }),
  };
  const ADMIN = 'e'.repeat(32);
  const tokenStore = createTokenStore([{ token: ADMIN, actor: 'admin' }]);
  env.app = createApp({ config: env.config, bus: env.bus, services: env.services, tokenStore, logger: { error: () => {}, info: () => {} } });
  await new Promise((resolve) => env.app.server.listen(0, '127.0.0.1', resolve));
  const port = env.app.server.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/instances/${instance.id}/backups`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'manual', clone: false }),
  });
  const body = await res.json();
  assert.equal(res.status, 409, JSON.stringify(body));
  assert.equal(body.error.code, 'INSTANCE_RUNNING');
});


test('真实 HTTP：两实例 + 真锁 fixture —— A 被锁时 backup 409，B 不受影响，释放后 A 成功', async (t) => {
  const env = boot();
  t.after(() => {
    try {
      env.app?.server?.close();
    } catch {
      /* 已关闭 */
    }
    try {
      env.db.close();
    } catch {
      /* 已关闭 */
    }
  });
  const a = env.instanceService.create({ name: '锁实例A', mcVersion: '1.21.4', core: 'paper' });
  const b = env.instanceService.create({ name: '锁实例B', mcVersion: '1.21.4', core: 'paper' });
  makeWorld(path.join(a.isolation.rootDir, 'world'), { regionCount: 2, regionMiB: 1, dimRegionCount: 0, playerdataCount: 2 });
  makeWorld(path.join(b.isolation.rootDir, 'world'), { regionCount: 2, regionMiB: 1, dimRegionCount: 0, playerdataCount: 2 });
  const ADMIN = 'f'.repeat(32);
  const tokenStore = createTokenStore([{ token: ADMIN, actor: 'admin' }]);
  env.app = createApp({ config: env.config, bus: env.bus, services: env.services, tokenStore, logger: { error: () => {}, info: () => {} } });
  await new Promise((resolve) => env.app.server.listen(0, '127.0.0.1', resolve));
  const port = env.app.server.address().port;
  async function postBackup(instanceId) {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/instances/${instanceId}/backups`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'manual', clone: false }),
    });
    return { status: res.status, body: await res.json() };
  }
  // A 被 start 锁占住：storage 操作 fail-fast 409 INSTANCE_BUSY
  const held = await env.instanceLocks.acquire(a.id, { purpose: 'start', waitMs: 0 });
  const blocked = await postBackup(a.id);
  assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
  assert.equal(blocked.body.error.code, 'LOCK_TIMEOUT'); // storage 等交互锁 ≤2s，超时 LOCK_TIMEOUT
  // B 不受 A 锁影响
  const bRes = await postBackup(b.id);
  assert.equal(bRes.status, 202, JSON.stringify(bRes.body));
  const opId = bRes.body.operation.id;
  for (let i = 0; i < 200; i++) {
    const r = await fetch(`http://127.0.0.1:${port}/api/v1/operations/${opId}`, { headers: { authorization: `Bearer ${ADMIN}` } });
    const body = await r.json();
    if (['succeeded', 'failed', 'cancelled'].includes(body.operation.state)) {
      assert.equal(body.operation.state, 'succeeded', JSON.stringify(body.operation));
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(env.instanceLocks.inspect(b.id), null, 'B 完成后锁释放');
  await held.release();
  const aRes = await postBackup(a.id);
  assert.equal(aRes.status, 202, JSON.stringify(aRes.body));
  // 等 A 的 Operation 结算，避免测试结束后后台任务继续用已关闭 DB
  for (let i = 0; i < 200; i++) {
    const r = await fetch(`http://127.0.0.1:${port}/api/v1/operations/${aRes.body.operation.id}`, { headers: { authorization: `Bearer ${ADMIN}` } });
    const body = await r.json();
    if (['succeeded', 'failed', 'cancelled'].includes(body.operation.state)) {
      assert.equal(body.operation.state, 'succeeded', JSON.stringify(body.operation));
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(env.instanceLocks.inspect(a.id), null, 'A 完成后锁释放');
});
