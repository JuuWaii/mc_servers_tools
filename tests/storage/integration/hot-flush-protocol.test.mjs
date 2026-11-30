// Round23 R4 hot/flush defensive fix：没有真实 Minecraft 授权；只用可管理的 Java READY fixture 模拟 console。
// 不启动 MC、不签 EULA、不读用户世界/preview；product 全局 hot disable 保持不变。
// 覆盖：strict INFO ACK（拒绝聊天/generic/错线程）、save-off 必须确认、失败 release、并发 critical 互斥、
// storage 未确认不产生 ready snapshot。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import { testDir, makeTestInstance, fakeRuntime } from '../helpers.mjs';
import { makeWorld } from '../lib/fixtures.mjs';
import { bootTestBackend, startApp, closeApp, httpJson, pollOperation } from './http-boot.mjs';
import { startJavaReadyFixture, procStartText, ensureJavaFixtureCompiled } from './java-ready-fixture.mjs';
import { ProcessManager } from '../../../backend/runtime/process-manager.js';
import { createStorageService } from '../../../backend/storage/index.js';
import { InMemoryStorageRepository } from '../../../backend/storage/repo.js';

function makeHotEnv(label) {
  const env = bootTestBackend(label);
  env.services.processManager = new ProcessManager({
    db: env.db,
    instances: env.instances,
    bindings: env.services.bindings,
    audit: env.audit,
    bus: env.bus,
    dataDir: env.config.dataDir,
    allowHotBackups: true,
    locks: env.instanceLocks,
  });
  const inst = env.instanceService.create({ name: `Hot-${label}`, mcVersion: '1.21.4', core: 'paper' });
  return { env, pm: env.services.processManager, inst };
}

function seedProcess(pm, instanceId, fixture) {
  pm.children.set(instanceId, {
    child: fixture.child,
    args: ['-cp', 'java-fixture', 'ReadyFixture'],
    jarSha256: null,
    hotBackupEligible: true,
    stopping: false,
    startedAtMs: Date.now(),
  });
  fixture.child.stdout.on('data', (chunk) => pm.onChunk(instanceId, 'stdout', chunk));
  pm.db
    .prepare(`INSERT INTO instance_process (instance_id, pid, pgid, start_token, bound_java_path, started_at_ms, proc_start_text)
      VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(instance_id) DO UPDATE SET pid=excluded.pid, start_token=excluded.start_token,
        bound_java_path=excluded.bound_java_path, started_at_ms=excluded.started_at_ms, proc_start_text=excluded.proc_start_text`)
    .run(instanceId, fixture.child.pid, null, 'fixture-start-token', 'java-fixture', Date.now(), procStartText(fixture.child.pid));
}

function unseedProcess(pm, instanceId) {
  try {
    pm.children.delete(instanceId);
  } catch {
    /* ignore */
  }
  try {
    pm.db.prepare('DELETE FROM instance_process WHERE instance_id = ?').run(instanceId);
  } catch {
    /* ignore */
  }
}

async function waitLogLine(pm, instanceId, cursor, pattern, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const lines = pm.logBuffer(instanceId).since(cursor);
    const hit = lines.find((e) => pattern.test(e.line));
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`log line not found: ${pattern}`);
}

async function withFixture(pm, inst, mode, options, fn) {
  const fixture = await startJavaReadyFixture(mode);
  try {
    await fixture.ready;
    seedProcess(pm, inst.id, fixture);
    const cursor = pm.logBuffer(inst.id).seq;
    const adapter = pm.adapterFor(inst.id, options);
    return await fn({ fixture, adapter, cursor });
  } finally {
    await fixture.stop();
    unseedProcess(pm, inst.id);
  }
}

test('Round23：product 有意禁用 hot；Java READY fixture 下真实 HTTP console save/flush 与 adapter 正常确认', async (t) => {
  await ensureJavaFixtureCompiled();
  const { env, pm, inst } = makeHotEnv('hot-flush-normal');
  const { base, token } = await startApp(env, {});
  t.after(() => closeApp(env));

  const caps = await httpJson(base, token, 'GET', '/api/v1/storage');
  assert.equal(caps.body.storage.hotBackup, 'unsupported');
  const hotApi = await httpJson(base, token, 'POST', `/api/v1/instances/${inst.id}/backups`, { kind: 'manual', mode: 'hot' });
  assert.equal(hotApi.status, 501, JSON.stringify(hotApi.body));
  assert.equal(hotApi.body.error.code, 'NOT_IMPLEMENTED');

  await withFixture(pm, inst, 'normal', {}, async ({ cursor }) => {
    // 真实 product HTTP console：fixture 控制 save-off/flush/save-on 输出
    for (const [command, pattern] of [
      ['save-off', /Automatic saving is now disabled/],
      ['save-all flush', /Saved the game/],
      ['save-on', /Automatic saving is now enabled/],
    ]) {
      const res = await httpJson(base, token, 'POST', `/api/v1/instances/${inst.id}/console`, { command });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      await waitLogLine(pm, inst.id, cursor, pattern);
    }
    const adapter = pm.adapterFor(inst.id);
    assert.equal(adapter.capability(), 'hot');
    const quiesce = await adapter.quiesce();
    assert.match(quiesce.evidence, /Saved the game/);
    assert.equal(quiesce.confirmations.saveOff.line.trim(), '[Server thread/INFO]: Automatic saving is now disabled');
    assert.equal(quiesce.confirmations.flush.line.trim(), '[Server thread/INFO]: Saved the game');
    await adapter.release();
    assert.equal(pm.hotCritical.has(inst.id), false);
  });
});

test('strict INFO ACK：聊天行/generic Saved/错误线程都不能匹配 flush，失败后 release 且清除 critical', async () => {
  await ensureJavaFixtureCompiled();
  for (const mode of ['false-positive', 'generic-saved', 'wrong-thread']) {
    const { env, pm, inst } = makeHotEnv(`strict-${mode}`);
    try {
      await withFixture(pm, inst, mode, { flushTimeoutMs: 600 }, async ({ adapter, cursor }) => {
        await assert.rejects(adapter.quiesce(), (e) => e.code === 'STORAGE_FLUSH_UNCONFIRMED');
        await waitLogLine(pm, inst.id, cursor, /Automatic saving is now enabled/);
        assert.equal(pm.hotCritical.has(inst.id), false);
      });
    } finally {
      await closeApp(env);
    }
  }
});

test('strict INFO ACK：带时间戳的 Java/vanilla 行仍可确认', async () => {
  await ensureJavaFixtureCompiled();
  const { env, pm, inst } = makeHotEnv('strict-timestamped');
  try {
    await withFixture(pm, inst, 'timestamped', {}, async ({ adapter }) => {
      const result = await adapter.quiesce();
      assert.match(result.confirmations.flush.line, /^\[12:34:56\] \[Server thread\/INFO\]: Saved the game$/);
      await adapter.release();
    });
  } finally {
    await closeApp(env);
  }
});

test('save-off 未确认：quiesce 立即拒绝，仍尝试 save-on release，critical 清理', async () => {
  await ensureJavaFixtureCompiled();
  const { env, pm, inst } = makeHotEnv('save-off-unconfirmed');
  try {
    await withFixture(pm, inst, 'no-save-off', { saveOffTimeoutMs: 600 }, async ({ adapter, cursor }) => {
      await assert.rejects(adapter.quiesce(), (e) => e.code === 'STORAGE_SAVE_OFF_UNCONFIRMED');
      await waitLogLine(pm, inst.id, cursor, /Automatic saving is now enabled/);
      assert.equal(pm.hotCritical.has(inst.id), false);
    });
  } finally {
    await closeApp(env);
  }
});

test('同一实例 concurrent critical：loser.release 不碰 winner、不发 save-on；winner release 后恢复', async () => {
  await ensureJavaFixtureCompiled();
  const { env, pm, inst } = makeHotEnv('concurrent-critical');
  try {
    await withFixture(pm, inst, 'normal', {}, async ({ adapter, cursor }) => {
      const winner = await adapter.quiesce();
      assert.ok(winner.confirmations.flush.line);
      assert.throws(() => pm.writeConsole(inst.id, 'save-off'), (e) => e.code === 'STORAGE_HOT_BUSY');
      await assert.rejects(pm.consoleCommand(inst.id, 'save-all flush'), (e) => e.code === 'STORAGE_HOT_BUSY');
      await assert.rejects(pm.stop(inst.id), (e) => e.code === 'STORAGE_HOT_BUSY');
      await assert.rejects(pm.kill(inst.id), (e) => e.code === 'STORAGE_HOT_BUSY');
      const loser = pm.adapterFor(inst.id);
      await assert.rejects(loser.quiesce(), (e) => e.code === 'STORAGE_HOT_BUSY');
      const loserCursor = pm.logBuffer(inst.id).seq;
      await loser.release(); // 关键：loser 的 release 必须是 no-op，不能 save-on/清理 winner
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(pm.hotCritical.has(inst.id), true, 'winner critical must survive loser.release');
      assert.equal(pm.logBuffer(inst.id).since(loserCursor).some((e) => /Automatic saving is now enabled/.test(e.line)), false);
      const third = pm.adapterFor(inst.id);
      await assert.rejects(third.quiesce(), (e) => e.code === 'STORAGE_HOT_BUSY');
      await adapter.release();
      await waitLogLine(pm, inst.id, cursor, /Automatic saving is now enabled/);
      assert.equal(pm.hotCritical.has(inst.id), false);
      const after = pm.adapterFor(inst.id);
      const recovered = await after.quiesce();
      assert.match(recovered.evidence, /Saved the game/);
      await after.release();
    });
  } finally {
    await closeApp(env);
  }
});

test('watchdog 无法继承真实描述符时，热备拒绝进入 save-off', async () => {
  const { env, pm, inst } = makeHotEnv('watchdog-missing-fd');
  try {
    await withFixture(pm, inst, 'normal', {}, async ({ fixture, adapter }) => {
      let writes = 0;
      const stdin = fixture.child.stdin;
      fixture.child.stdin = new Writable({ write(chunk, _encoding, done) {
        if (String(chunk).startsWith('function ')) stdin.write(chunk, done);
        else { writes++; done(); }
      } });
      try {
        await assert.rejects(adapter.quiesce(), (e) => e.code === 'STORAGE_HOT_WATCHDOG_FAILED');
        assert.equal(writes, 0);
        assert.equal(pm.hotCritical.has(inst.id), false);
      } finally {
        fixture.child.stdin = stdin;
      }
    });
  } finally {
    await closeApp(env);
  }
});

test('quiesce 收到取消后恢复保存，拒绝在 release 后继续发 flush', async () => {
  const { env, pm, inst } = makeHotEnv('watchdog-cancelled');
  try {
    await withFixture(pm, inst, 'ignore-flush', {}, async ({ adapter, cursor }) => {
      const controller = new AbortController();
      const quiesce = adapter.quiesce({ signal: controller.signal });
      await waitLogLine(pm, inst.id, cursor, /Automatic saving is now disabled/);
      controller.abort();
      await assert.rejects(quiesce, (e) => e.name === 'AbortError');
      await waitLogLine(pm, inst.id, cursor, /Automatic saving is now enabled/);
      assert.equal(pm.hotCritical.has(inst.id), false);
    });
  } finally {
    await closeApp(env);
  }
});

test('HTTP 热备取消恢复保存，取消的操作不发布快照或保留暂存目录', async () => {
  const { env, pm, inst } = makeHotEnv('watchdog-http-cancelled');
  env.config.allowHotBackups = true;
  pm.hotBackupsEnabled = () => true; // The real platform/launcher gate has its own acceptance path.
  makeWorld(path.join(env.instances.get(inst.id).rootDir, 'world'), { regionCount: 1, regionMiB: 1, dimRegionCount: 0, playerdataCount: 0 });
  const { base, token } = await startApp(env, {});
  try {
    await withFixture(pm, inst, 'ignore-flush', {}, async ({ cursor }) => {
      const endpoint = `/api/v1/instances/${inst.id}/backups`;
      const request = await httpJson(base, token, 'POST', endpoint, { mode: 'hot', clone: false });
      assert.equal(request.status, 202, JSON.stringify(request.body));
      await waitLogLine(pm, inst.id, cursor, /Automatic saving is now disabled/);
      const { id } = request.body.operation;
      const cancel = await httpJson(base, token, 'POST', `/api/v1/operations/${id}/cancel`);
      assert.equal(cancel.status, 200);
      assert.equal((await pollOperation(base, token, id)).state, 'cancelled');
      await env.operations.runs.get(id).done;
      await waitLogLine(pm, inst.id, cursor, /Automatic saving is now enabled/);
      const snapshots = (await httpJson(base, token, 'GET', endpoint)).body.items;
      assert.equal(snapshots.length, 1);
      assert.equal(snapshots[0].state, 'failed');
      const { layout } = env.services.storage.snapshots.layoutFor(inst.id);
      assert.equal(fs.readdirSync(layout.backups).filter(name => name.startsWith('.staging-')).length, 0);
      assert.equal(pm.hotCritical.has(inst.id), false);
      assert.equal(env.db.prepare('SELECT COUNT(*) AS count FROM instance_operation_lock').get().count, 0);
    });
  } finally {
    await closeApp(env);
  }
});

test('save-on 回显缺失时看门狗重发，拒绝本次快照和同一进程的后续热备', async () => {
  const { env, pm, inst } = makeHotEnv('watchdog-save-on-unconfirmed');
  try {
    await withFixture(pm, inst, 'no-save-on', { saveOnTimeoutMs: 300 }, async ({ fixture, adapter }) => {
      await adapter.quiesce();
      await assert.rejects(adapter.release(), (e) => e.code === 'STORAGE_SAVE_ON_UNCONFIRMED');
      const deadline = Date.now() + 2000;
      while (fixture.lines.filter(line => line.endsWith('save-on reached fixture')).length < 2 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.equal(fixture.lines.filter(line => line.endsWith('save-on reached fixture')).length, 2);
      assert.equal(pm.hotCritical.has(inst.id), false);
      assert.equal(pm.adapterFor(inst.id).capability(), 'unsupported');
    });
  } finally {
    await closeApp(env);
  }
});

test('watchdog lease ends a live capture and disables further hot backups for the process', async () => {
  const { env, pm, inst } = makeHotEnv('watchdog-lease-capture');
  try {
    await withFixture(pm, inst, 'normal', { watchdogLeaseMs: 400 }, async ({ adapter, cursor }) => {
      const capture = await adapter.quiesce();
      const deadline = Date.now() + 2000;
      while (!capture.signal.aborted && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.equal(capture.signal.aborted, true);
      await waitLogLine(pm, inst.id, cursor, /Automatic saving is now enabled/);
      await assert.rejects(adapter.release(), (e) => e.code === 'STORAGE_HOT_WATCHDOG_FAILED');
      assert.equal(pm.canHotBackup(inst.id), false);
      assert.equal(pm.hotCritical.has(inst.id), false);
    });
  } finally {
    await closeApp(env);
  }
});

test('adapter 一次性：release 后再次 quiesce 失败且无 lock 泄漏', async () => {
  await ensureJavaFixtureCompiled();
  const { env, pm, inst } = makeHotEnv('adapter-one-use');
  try {
    await withFixture(pm, inst, 'normal', {}, async ({ adapter }) => {
      await adapter.quiesce();
      await adapter.release();
      assert.equal(pm.hotCritical.has(inst.id), false);
      await assert.rejects(adapter.quiesce(), (e) => e.code === 'STORAGE_HOT_ADAPTER_USED');
      assert.equal(pm.hotCritical.has(inst.id), false);
    });
  } finally {
    await closeApp(env);
  }
});

test('process replacement：旧 owner release 不得把 save-on 发给替换进程；lock 清理后新 adapter 可恢复', async () => {
  await ensureJavaFixtureCompiled();
  const { env, pm, inst } = makeHotEnv('process-replacement');
  const fixture1 = await startJavaReadyFixture('normal');
  const fixture2 = await startJavaReadyFixture('normal');
  try {
    await fixture1.ready;
    seedProcess(pm, inst.id, fixture1);
    const oldAdapter = pm.adapterFor(inst.id);
    await oldAdapter.quiesce(); // old process is the winner

    // 替换 children rec + identity row：模拟旧进程退出/新进程占用同一实例 id
    fixture2.child.stdout.on('data', (chunk) => pm.onChunk(inst.id, 'stdout', chunk));
    pm.children.set(inst.id, {
      child: fixture2.child,
      args: ['-cp', 'java-fixture', 'ReadyFixture'],
      jarSha256: null,
      hotBackupEligible: true,
      stopping: false,
      startedAtMs: Date.now(),
    });
    pm.db.prepare(`UPDATE instance_process SET pid = ?, proc_start_text = ?, start_token = ?, started_at_ms = ? WHERE instance_id = ?`)
      .run(fixture2.child.pid, procStartText(fixture2.child.pid), 'fixture-start-token-2', Date.now(), inst.id);
    const beforeRelease = fixture2.lines.length;
    await assert.rejects(oldAdapter.release(), (e) => e.code === 'STORAGE_HOT_PROCESS_CHANGED');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(fixture2.lines.slice(beforeRelease).some((line) => /Automatic saving is now enabled/.test(line)), false, 'save-on must not target replacement process');
    assert.equal(pm.hotCritical.has(inst.id), false, 'old ownership must be cleaned even when release rejects');
    const fresh = pm.adapterFor(inst.id);
    const result = await fresh.quiesce();
    assert.match(result.evidence, /Saved the game/);
    await fresh.release();
  } finally {
    await fixture1.stop();
    await fixture2.stop();
    unseedProcess(pm, inst.id);
    await closeApp(env);
  }
});

test('Paper 风格 `[HH:MM:SS INFO]:` flush 不被误判为 Java/vanilla ACK（保持不支持）', async () => {
  await ensureJavaFixtureCompiled();
  const { env, pm, inst } = makeHotEnv('paper-format');
  try {
    await withFixture(pm, inst, 'paper-format', { flushTimeoutMs: 500 }, async ({ adapter, cursor }) => {
      await assert.rejects(adapter.quiesce(), (e) => e.code === 'STORAGE_FLUSH_UNCONFIRMED');
      await waitLogLine(pm, inst.id, cursor, /Automatic saving is now enabled/);
      assert.equal(pm.hotCritical.has(inst.id), false);
    });
  } finally {
    await closeApp(env);
  }
});

test('storage 守卫：adapter 未确认 quiesce → 不产生 ready snapshot，staging 清理，release 仍执行', async () => {
  const root = testDir('hot-flush-unconfirmed');
  const inst = makeTestInstance(root);
  let released = 0;
  const adapter = {
    capability: () => 'hot',
    quiesce: async () => {
      throw Object.assign(new Error('save-off/flush unconfirmed'), { code: 'STORAGE_QUIESCE_UNCONFIRMED' });
    },
    release: async () => {
      released += 1;
    },
  };
  const runtime = fakeRuntime([inst], { running: true, adapter });
  const service = createStorageService({ repo: new InMemoryStorageRepository(), runtime });
  await assert.rejects(service.createSnapshot(inst.id, { mode: 'hot', clone: false }), (e) => e.code === 'STORAGE_SNAPSHOT_FAILED' && /unconfirmed/.test(String(e.message)));
  assert.equal(released, 1, 'unconfirmed 也必须 release（save-on）');
  const layout = service.snapshots.layoutFor(inst.id).layout;
  assert.equal(fs.readdirSync(layout.backups).filter((n) => n.startsWith('.staging-')).length, 0);
  const items = service.listSnapshots(inst.id).items;
  assert.equal(items.filter((s) => s.state === 'ready').length, 0, 'no ready snapshot may be written without confirmation');
  assert.ok(items.every((s) => s.state === 'failed'), 'only failed audit row may remain');
});
