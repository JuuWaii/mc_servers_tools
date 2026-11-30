import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { testDir, makeTestInstance, fakeRuntime, fakeEvents } from '../helpers.mjs';
import { createStorageService } from '../../../backend/storage/index.js';
import { InMemoryStorageRepository } from '../../../backend/storage/repo.js';

function setup(label, options = {}) {
  const root = testDir(label);
  const inst = makeTestInstance(root, options.instance ?? {});
  const runtime = fakeRuntime([inst], options.runtime ?? {});
  const events = fakeEvents();
  const repo = new InMemoryStorageRepository();
  const service = createStorageService({ repo, runtime, events, ...(options.deps ?? {}) });
  return { root, inst, runtime, events, repo, service };
}

test('停服快照：创建→校验→列表→清单分页；manifest/索引完整', async () => {
  const { inst, service, events } = setup('snap-create');
  const worlds = service.listWorlds(inst.id);
  assert.equal(worlds.items.length, 1);
  assert.equal(worlds.items[0].kind, 'primary');

  const snapshot = await service.createSnapshot(inst.id, { kind: 'manual', mode: 'auto', clone: false });
  assert.equal(snapshot.state, 'ready');
  assert.equal(snapshot.consistency, 'stopped');
  assert.ok(snapshot.manifest.fileCount > 5);
  assert.match(snapshot.manifest.sha256, /^[0-9a-f]{64}$/);

  const verified = await service.verifySnapshot(inst.id, snapshot.id);
  assert.equal(verified.ok, true);
  assert.equal(verified.fileCount, snapshot.manifest.fileCount);

  const list = service.listSnapshots(inst.id, {});
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].id, snapshot.id);

  const page = await service.readManifestPage(inst.id, snapshot.id, { limit: 2 });
  assert.equal(page.items.length, 2);
  assert.ok(page.nextOffset !== null);

  assert.ok(events.events.some((e) => e.topic === 'storage.snapshot.progress'));
  assert.ok(events.events.some((e) => e.topic === 'storage.snapshot.completed' && e.data.state === 'ready'));
});

test('热备路径：适配器 quiesce/release 被调用，consistency=quiesced', async () => {
  let quiesced = 0;
  let released = 0;
  const adapter = {
    capability: () => 'hot',
    quiesce: async () => {
      quiesced++;
      return { evidence: 'simulated Saved the game' };
    },
    release: async () => {
      released++;
    },
  };
  const { inst, service } = setup('snap-hot', { runtime: { running: true, adapter } });
  const snapshot = await service.createSnapshot(inst.id, { kind: 'manual', mode: 'hot', clone: false });
  assert.equal(snapshot.consistency, 'quiesced');
  assert.equal(quiesced, 1);
  assert.equal(released, 1);
});

test('save-on 未确认：暂存快照从未发布，失败记录和锁可清理', async () => {
  let fixture;
  let releaseState;
  const adapter = {
    capability: () => 'hot',
    quiesce: async () => ({ evidence: 'flush-ok' }),
    release: async () => {
      const { inst, repo, service } = fixture;
      const [row] = repo.listSnapshots(inst.id).items;
      const { backups } = service.snapshots.layoutFor(inst.id).layout;
      releaseState = { state: row.state, files: fs.readdirSync(backups), id: row.id };
      throw new Error('save-on ack missing');
    },
  };
  fixture = setup('snap-hot-release-fail', { runtime: { running: true, adapter } });
  const { inst, service, repo, events } = fixture;
  const { backups, locks } = service.snapshots.layoutFor(inst.id).layout;

  await assert.rejects(service.createSnapshot(inst.id, { mode: 'hot', clone: false }), {
    code: 'STORAGE_QUIESCE_RELEASE_FAILED',
  });
  const [failed] = repo.listSnapshots(inst.id).items;
  assert.deepEqual(releaseState, { state: 'creating', files: [`.staging-${failed.id}`], id: failed.id });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.errorCode, 'STORAGE_QUIESCE_RELEASE_FAILED');
  assert.deepEqual(fs.readdirSync(backups), []);
  assert.equal(fs.existsSync(path.join(locks, 'snapshot.lock')), false);
  assert.deepEqual(events.events.filter(e => e.topic === 'storage.snapshot.completed').map(e => e.data.state), ['failed']);
});

test('停存窗口内同大小写入：热备拒绝发布且仍恢复自动保存', async () => {
  let released = 0;
  let changed = false;
  const adapter = {
    capability: () => 'hot',
    quiesce: async () => ({ evidence: 'flush-ok' }),
    release: async () => { released++; },
  };
  const { inst, service, repo, events } = setup('snap-hot-source-drift', { runtime: { running: true, adapter } });
  const marker = path.join(inst.rootDir, 'world', 'drift.txt');
  fs.writeFileSync(marker, 'before');

  await assert.rejects(service.createSnapshot(inst.id, {
    mode: 'hot', clone: false,
    onProgress: ({ phase }) => {
      if (phase !== 'copy' || changed) return;
      changed = true;
      fs.writeFileSync(marker, 'change');
    },
  }), (error) => error.code === 'STORAGE_SNAPSHOT_VERIFY_FAILED' && error.details?.reason === 'source-changed-while-quiesced');
  assert.equal(changed, true);
  assert.equal(released, 1);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'change');
  assert.deepEqual(fs.readdirSync(service.snapshots.layoutFor(inst.id).layout.backups), []);
  const [failed] = repo.listSnapshots(inst.id).items;
  assert.equal(failed.state, 'failed');
  assert.equal(failed.errorCode, 'STORAGE_SNAPSHOT_VERIFY_FAILED');
  assert.deepEqual(events.events.filter(e => e.topic === 'storage.snapshot.completed').map(e => e.data.state), ['failed']);
});

test('停存窗口内暂存副本被改写：独立读盘发现哈希差异', async () => {
  let released = 0;
  const adapter = {
    capability: () => 'hot',
    quiesce: async () => ({ evidence: 'flush-ok' }),
    release: async () => { released++; },
  };
  const { inst, service } = setup('snap-hot-staged-drift', { runtime: { running: true, adapter } });
  const marker = path.join(inst.rootDir, 'world', 'drift.txt');
  fs.writeFileSync(marker, 'before');
  const { backups } = service.snapshots.layoutFor(inst.id).layout;

  await assert.rejects(service.createSnapshot(inst.id, {
    mode: 'hot', clone: false,
    onProgress: ({ phase, done, total }) => {
      if (phase !== 'copy' || done !== total) return;
      const [staging] = fs.readdirSync(backups);
      fs.writeFileSync(path.join(backups, staging, 'data', 'drift.txt'), 'change');
    },
  }), (error) => error.code === 'STORAGE_SNAPSHOT_VERIFY_FAILED' && error.details?.reason === 'staged-copy-mismatch');
  assert.equal(released, 1);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'before');
  assert.deepEqual(fs.readdirSync(backups), []);
});

test('热备时快照失败仍必须 release（finally save-on）', async () => {
  let released = 0;
  const adapter = {
    capability: () => 'hot',
    quiesce: async () => ({ evidence: 'ok' }),
    release: async () => {
      released++;
    },
  };
  const root = testDir('snap-hot-fail');
  const inst = makeTestInstance(root);
  const runtime = fakeRuntime([inst], { running: true, adapter });
  const repo = new InMemoryStorageRepository();
  let uuidCalls = 0;
  const service = createStorageService({ repo, runtime, uuid: () => `00000000-0000-4000-8000-${String(++uuidCalls).padStart(12, '0')}` });

  // 让 staging 路径预先成为文件，使复制阶段抛错（quiesce 之后）
  const layout = service.snapshots.layoutFor(inst.id).layout;
  for (let i = 1; i <= 6; i++) {
    fs.writeFileSync(path.join(layout.backups, `.staging-00000000-0000-4000-8000-${String(i).padStart(12, '0')}`), 'block');
  }
  await assert.rejects(service.createSnapshot(inst.id, { kind: 'manual', mode: 'hot', clone: false }), (e) => e.code === 'STORAGE_SNAPSHOT_FAILED');
  assert.equal(released, 1, '失败路径必须 release');
});

test('适配器 unsupported：运行中拒绝；stopIfRunning 走停服备份', async () => {
  const adapter = { capability: () => 'unsupported', quiesce: async () => ({}), release: async () => {} };
  const { inst, runtime, service } = setup('snap-unsupported', { runtime: { running: true, adapter } });
  await assert.rejects(service.createSnapshot(inst.id, { mode: 'auto' }), (e) => e.code === 'STORAGE_QUIESCE_UNSUPPORTED');
  assert.equal(runtime.state.stopCalls.length, 0);
  const snapshot = await service.createSnapshot(inst.id, { mode: 'auto', stopIfRunning: true, clone: false });
  assert.equal(snapshot.consistency, 'stopped');
  assert.deepEqual(runtime.state.stopCalls, [inst.id]);
});

test('取消：signal 已中止时拒绝创建并清理 staging', async () => {
  const { inst, service } = setup('snap-cancel');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(service.createSnapshot(inst.id, { clone: false, signal: controller.signal }), (e) => e.code === 'STORAGE_CANCELLED');
  const layout = service.snapshots.layoutFor(inst.id).layout;
  assert.equal(fs.readdirSync(layout.backups).filter((n) => n.startsWith('.staging-')).length, 0);
});

test('配额不足：拒绝创建且不产生可见快照', async () => {
  const root = testDir('snap-quota');
  const inst = makeTestInstance(root);
  const runtime = fakeRuntime([inst]);
  const service = createStorageService({
    repo: new InMemoryStorageRepository(),
    runtime,
    statfsSync: () => ({ bsize: 4096, bavail: 10 }),
    quotaMarginBytes: 1024 * 1024,
  });
  await assert.rejects(service.createSnapshot(inst.id, { clone: false }), (e) => e.code === 'STORAGE_INSUFFICIENT_SPACE');
  const layout = service.snapshots.layoutFor(inst.id).layout;
  const visible = fs.readdirSync(layout.backups).filter((n) => /^[0-9a-f]{8}-/.test(n));
  assert.equal(visible.length, 0);
});

test('最新快照受保护；旧快照可删；reindex 从磁盘恢复索引', async () => {
  const { inst, service, repo } = setup('snap-remove');
  const s1 = await service.createSnapshot(inst.id, { kind: 'scheduled', clone: false });
  const s2 = await service.createSnapshot(inst.id, { kind: 'scheduled', clone: false });
  await assert.rejects(service.removeSnapshot(inst.id, s2.id), (e) => e.code === 'STORAGE_SNAPSHOT_PROTECTED');
  await service.removeSnapshot(inst.id, s1.id);
  assert.equal(service.listSnapshots(inst.id).items.length, 1);

  // 新 repo（模拟重启）+ reindex 从 meta.json 恢复
  const freshRepo = new InMemoryStorageRepository();
  const fresh = createStorageService({ repo: freshRepo, runtime: service.runtime });
  fresh.listWorlds(inst.id);
  const { indexed } = await fresh.reindex(inst.id);
  assert.equal(indexed, 1);
  assert.equal(fresh.listSnapshots(inst.id).items.length, 1);
});

test('保留策略应用：保留最新 + 删除旧快照', async () => {
  const { inst, service } = setup('snap-retention');
  for (let i = 0; i < 3; i++) await service.createSnapshot(inst.id, { kind: 'scheduled', clone: false });
  const result = await service.applyRetention(inst.id, { keepLast: 1 });
  assert.equal(result.deleted.length, 2);
  assert.equal(service.listSnapshots(inst.id).items.length, 1);
});

test('quiesce 后源文件 vanished：快照失败、staging 清理、finally release 恢复写盘', async () => {
  const root = testDir('snap-vanish');
  const inst = makeTestInstance(root);
  const realFsp = await import('node:fs/promises');
  let quiesced = false;
  let released = 0;
  const victim = path.join(inst.rootDir, 'world', 'region', 'r.0.0.mca');
  const adapter = {
    capability: () => 'hot',
    quiesce: async () => {
      quiesced = true;
      return { evidence: 'flush-ok' };
    },
    release: async () => {
      released++;
    },
  };
  const fsImpl = {
    opendir: (...args) => realFsp.opendir(...args),
    readlink: (...args) => realFsp.readlink(...args),
    lstat: async (p, opts) => {
      // 故障注入：quiesce 之后该真实文件"在扫描中消失"（模拟并发删除/写盘竞态）
      if (quiesced && p === victim) {
        fs.rmSync(p, { force: true });
        const e = new Error('ENOENT injected after quiesce');
        e.code = 'ENOENT';
        throw e;
      }
      return realFsp.lstat(p, opts);
    },
  };
  const runtime = fakeRuntime([inst], { running: true, adapter });
  const repo = new InMemoryStorageRepository();
  const service = createStorageService({ repo, runtime, fsImpl });
  await assert.rejects(service.createSnapshot(inst.id, { kind: 'manual', mode: 'hot', clone: false }), (e) => e.code === 'STORAGE_SOURCE_VANISHED');
  assert.equal(released, 1, '失败路径也必须 release（save-on）');
  assert.equal(fs.existsSync(victim), false, '故障注入确实删除了真实文件');
  const layout = service.snapshots.layoutFor(inst.id).layout;
  assert.equal(fs.readdirSync(layout.backups).filter((n) => n.startsWith('.staging-')).length, 0);
  const rows = repo.listSnapshots(inst.id).items;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'failed');
});

test('adapter 明确声明 transientFiles 白名单：忽略并写入 meta.ignored（用户可见）', async () => {
  const root = testDir('snap-transient');
  const inst = makeTestInstance(root);
  const realFsp = await import('node:fs/promises');
  fs.writeFileSync(path.join(inst.rootDir, 'world', 'temp.tmp'), 'temporary');
  let quiesced = false;
  const adapter = {
    capability: () => 'hot',
    quiesce: async () => {
      quiesced = true;
      return { evidence: 'flush-ok' };
    },
    release: async () => {},
    transientFiles: () => ['*.tmp'],
  };
  const fsImpl = {
    opendir: (...args) => realFsp.opendir(...args),
    readlink: (...args) => realFsp.readlink(...args),
    lstat: async (p, opts) => {
      if (quiesced && p.endsWith('temp.tmp')) {
        const e = new Error('ENOENT injected tmp');
        e.code = 'ENOENT';
        throw e;
      }
      return realFsp.lstat(p, opts);
    },
  };
  const runtime = fakeRuntime([inst], { running: true, adapter });
  const service = createStorageService({ repo: new InMemoryStorageRepository(), runtime, fsImpl });
  const snapshot = await service.createSnapshot(inst.id, { kind: 'manual', mode: 'hot', clone: false });
  const { readMeta } = await import('../../../backend/storage/manifest.js');
  const layout = service.snapshots.layoutFor(inst.id).layout;
  const meta = await readMeta(path.join(layout.backups, snapshot.id));
  assert.ok(meta.ignored.some((i) => i.path === 'world/temp.tmp' || i.path === 'temp.tmp'), JSON.stringify(meta.ignored));
  assert.ok(meta.warnings.some((w) => w.type === 'ignored-transient'));
});

test('preflight：运行中无 hot adapter 同步拒绝；stopIfRunning 才允许', () => {
  const adapter = { capability: () => 'unsupported', quiesce: async () => ({}), release: async () => {} };
  const { inst, service } = setup('snap-preflight', { runtime: { running: true, adapter } });
  assert.throws(() => service.snapshots.preflight(inst.id, { mode: 'auto', stopIfRunning: false }), (e) => e.code === 'STORAGE_QUIESCE_UNSUPPORTED');
  const plan = service.snapshots.preflight(inst.id, { mode: 'auto', stopIfRunning: true });
  assert.equal(plan.effectiveMode, 'stopped');
  assert.equal(plan.hot, false);
});
