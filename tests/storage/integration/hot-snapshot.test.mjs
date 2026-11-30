// 集成测试：真实走一遍"假服务器持续写盘 → 适配器 quiesce → storage 快照 → finally release"，
// 验证产品代码（非 probe 脚本）产出的快照跨文件一致且 hash 可校验。
// 假服务器不是 Minecraft；EULA 未同意，不启动真服。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { testDir, makeTestInstance, fakeEvents } from '../helpers.mjs';
import { makeWorld } from '../lib/fixtures.mjs';
import { createStorageService } from '../../../backend/storage/index.js';
import { InMemoryStorageRepository } from '../../../backend/storage/repo.js';

const FAKE_SERVER = path.join(import.meta.dirname, '..', 'lib', 'fake-server.mjs');

function startFakeServer(worldDir) {
  const child = spawn(process.execPath, [FAKE_SERVER, worldDir], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const pending = [];
  let readyResolve;
  const ready = new Promise((resolve) => {
    readyResolve = resolve;
  });
  child.on('message', (m) => {
    if (m?.type === 'ready') return readyResolve(m);
    if (m?.type === 'ack') {
      const w = pending.shift();
      if (w) w.resolve(m);
    }
  });
  return {
    child,
    ready,
    send(type) {
      return new Promise((resolve, reject) => {
        pending.push({ resolve, reject });
        child.send({ type });
      });
    },
    async kill() {
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已退出 */
      }
    },
  };
}

function generationsIn(dir) {
  const gens = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.dat') && !name.endsWith('.json')) continue;
    try {
      const obj = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (obj.generation !== undefined) gens.push(String(obj.generation).replace(/^0+/, '') || '0');
    } catch {
      /* 非假服务器文件 */
    }
  }
  return gens;
}

test('热备集成：quiesce 期间快照跨文件一致，release 后服务器继续写盘', async (t) => {
  const root = testDir('integration-hot');
  const inst = makeTestInstance(root, { worlds: [{ relPath: 'world', levelName: '热备世界', regionCount: 2, regionMiB: 1 }] });
  makeWorld(path.join(inst.rootDir, 'world'), { levelName: '热备世界', regionCount: 2, regionMiB: 1, dimRegionCount: 0, playerdataCount: 2 });
  const server = startFakeServer(path.join(inst.rootDir, 'world'));
  t.after(() => server.kill()); // 测试失败/超时也不留孤儿进程
  await server.ready;

  let quiesced = 0;
  let released = 0;
  let generationAtRelease = null;
  const adapter = {
    capability: () => 'hot',
    quiesce: async () => {
      quiesced++;
      await server.send('save-off');
      const flush = await server.send('save-all-flush');
      return { evidence: `flush-generation=${flush.generation}` };
    },
    release: async () => {
      const status = await server.send('save-on');
      generationAtRelease = status.generation;
      released++;
    },
  };
  const runtime = {
    get: () => inst,
    isRunning: () => true,
    adapterFor: () => adapter,
    stop: async () => ({ stopped: true, pid: null }),
  };
  const events = fakeEvents();
  const service = createStorageService({ repo: new InMemoryStorageRepository(), runtime, events, hashConcurrency: 1 });

  const snapshot = await service.createSnapshot(inst.id, { kind: 'manual', mode: 'hot', clone: false });
  assert.equal(quiesced, 1);
  assert.equal(released, 1);
  assert.equal(snapshot.consistency, 'quiesced');

  const dataDir = path.join(root, '.mc-tools', 'backups', snapshot.id, 'data');
  const gens = generationsIn(dataDir);
  assert.ok(gens.length >= 10, `假服务器文件应被快照，实际 ${gens.length}`);
  assert.equal(new Set(gens).size, 1, `快照内 generation 必须一致：${[...new Set(gens)].join(',')}`);

  const verified = await service.verifySnapshot(inst.id, snapshot.id);
  assert.equal(verified.ok, true);

  // release 后服务器继续写盘
  await new Promise((r) => setTimeout(r, 40));
  const status = await server.send('status');
  assert.ok(Number(status.generation) > Number(generationAtRelease), 'save-on 后应继续写盘');
  assert.equal(status.saving, true);

  await server.send('stop');
  await new Promise((r) => setTimeout(r, 40));
  await server.kill();
});
