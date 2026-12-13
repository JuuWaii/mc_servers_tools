import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ProcessManager } from '../../../backend/runtime/process-manager.js';
import { TransferCenter } from '../../../backend/sources/transfer-center.mjs';
import { fixture, waitFor, data, MiB } from '../transfer-fixture.mjs';

// Real OS child handles with no JVM or game files. Use the same watcher as
// ProcessManager.start, and a private process lifetime controlled via stdin.
function manager(f, changes = []) {
  return new ProcessManager({ dataDir: f.root, onGameActivity(active) {
    changes.push(active);
    f.center.setGameActive(active);
  } });
}

async function launch(t, watcher, root) {
  const child = spawn(process.execPath, ['-e',
    "process.stdin.once('data', bytes => process.exit(Number(bytes.toString())))"],
  { cwd: root, env: { HOME: root }, stdio: ['pipe', 'ignore', 'ignore'] });
  watcher.watchGameProcess(child);
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  await once(child, 'spawn');
  return async (code = 0) => {
    child.stdin.end(String(code));
    assert.deepEqual(await exited, [code, null]);
  };
}

test('game policy follows successful spawns, overlaps and the last exit, including a crash', async t => {
  const f = await fixture(t);
  const changes = [];
  const games = manager(f, changes);
  const rate = () => f.center.bandwidth.limitKiBps;
  await f.center.configure({ limitKiBps: 2048, gameLimitKiBps: 512 });
  const failed = spawn(join(f.root, 'nonexistent-binary'), [], { cwd: f.root, env: {} });
  games.watchGameProcess(failed);
  assert.equal((await once(failed, 'error'))[0].code, 'ENOENT');
  assert.deepEqual(changes, []);
  assert.equal(rate(), 2048);
  const stop = await launch(t, games, f.root);
  assert.equal(rate(), 512);
  const second = await launch(t, games, f.root);
  await stop();
  assert.equal(rate(), 512);
  const third = await launch(t, games, f.root);
  await second(1);
  assert.equal(rate(), 512);
  assert.deepEqual(changes, [true]);
  await third(1);
  assert.equal(rate(), 2048);
  await (await launch(t, games, f.root))();
  assert.deepEqual(changes, [true, false, true, false]);
  assert.equal(rate(), 2048);
});

test('normal, disabled and in-game caps compose, including old settings, malformed values and backend restart', async t => {
  const f = await fixture(t);
  await f.center.store.write('preferences.json', { parallelism: 4, limitKiBps: 4096 });
  const center = new TransferCenter(f.root);
  await center.initialize();
  const check = (game, effective, reason) => {
    assert.deepEqual(center.preferences(true), { parallelism: 4, limitKiBps: center.limitKiBps,
      gameLimitKiBps: game, effectiveLimitKiBps: effective, limitReason: reason });
    assert.equal(center.bandwidth.limitKiBps, effective);
  };
  center.setGameActive(true);
  check(0, 4096, 'disabled');
  for (const gameLimitKiBps of [null, undefined, -1, 1.25, MiB + 1, NaN, Infinity, '10', true, [1], {}]) {
    await assert.rejects(center.configure({ gameLimitKiBps }), { code: 'BAD_REQUEST' });
  }
  await center.configure({ gameLimitKiBps: MiB });
  check(MiB, 4096, 'normal');
  await center.configure({ gameLimitKiBps: 4096 });
  check(4096, 4096, 'normal');
  await center.configure({ limitKiBps: 0 });
  check(4096, 4096, 'game');
  center.setGameActive(false);
  check(4096, 0, 'idle');
  await center.configure({ limitKiBps: 8192, gameLimitKiBps: 1 });
  center.setGameActive(true);
  check(1, 1, 'game');
  assert.deepEqual(await center.store.read('preferences.json'), { parallelism: 4, limitKiBps: 8192, gameLimitKiBps: 1 });
  const restart = new TransferCenter(f.root);
  await restart.initialize();
  assert.deepEqual(restart.preferences(true), { parallelism: 4, limitKiBps: 8192,
    gameLimitKiBps: 1, effectiveLimitKiBps: 8192, limitReason: 'idle' });
  assert.deepEqual(restart.list(), []);
  await center.configure({ gameLimitKiBps: 0 });
  check(0, 8192, 'disabled');
  await center.store.write('preferences.json', { gameLimitKiBps: -1, limitKiBps: 100, gameActive: true });
  const invalid = new TransferCenter(f.root);
  await invalid.initialize();
  invalid.setGameActive(true);
  assert.equal(invalid.bandwidth.limitKiBps, 100);
  assert.equal(invalid.limitReason, 'disabled');
});

test('activity during an in-flight save survives both successful publication and failed storage', async t => {
  const { center } = await fixture(t);
  await center.configure({ limitKiBps: 3000, gameLimitKiBps: 1500 });
  const write = center.store.write.bind(center.store);
  let finish;
  center.store.write = async (...args) => {
    await new Promise((resolve, reject) => {
      finish = error => error ? reject(error) : resolve();
    });
    await write(...args);
  };
  const updating = center.configure({ gameLimitKiBps: 600 });
  center.setGameActive(true);
  assert.equal(center.bandwidth.limitKiBps, 1500);
  await assert.rejects(center.configure({ limitKiBps: 0 }), { code: 'CONFLICT' });
  finish();
  await updating;
  assert.equal(center.bandwidth.limitKiBps, 600);
  const failed = center.configure({ limitKiBps: 1, gameLimitKiBps: 0 });
  center.setGameActive(false);
  assert.equal(center.bandwidth.limitKiBps, 3000);
  finish(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
  await assert.rejects(failed, { code: 'ENOSPC' });
  assert.equal(center.bandwidth.limitKiBps, 3000);
  assert.deepEqual(await center.store.read('preferences.json'), { parallelism: 2, limitKiBps: 3000, gameLimitKiBps: 600 });
  center.setGameActive(true);
  assert.equal(center.bandwidth.limitKiBps, 600);
});

test('real loopback HTTP and managed child events switch five connections in flight with no extra GET or data loss', async t => {
  const f = await fixture(t, { size: data.length });
  const games = manager(f);
  await f.center.configure({ parallelism: 4, limitKiBps: 3072, gameLimitKiBps: 512 });
  const a = f.task(f.center, 'runtime.library.install', null);
  const b = f.task(f.center, 'components.install', 'other');
  const done = Promise.all([a.start(), b.start({ adaptive: false })]);
  await waitFor(() => a.view().bytes && b.view().bytes);
  assert.equal(a.view().connections, 4);
  assert.equal(b.view().connections, 1);
  const sample = async cap => {
    const bytes = () => [a.view().bytes, b.view().bytes];
    const base = bytes();
    const start = performance.now();
    await sleep(1300);
    const elapsed = performance.now() - start;
    const files = bytes().map((n, i) => Math.round((n - base[i]) * 1000 / elapsed / 1024));
    const total = files[0] + files[1];
    t.diagnostic(JSON.stringify({ cap, files, totalKiBps: total, elapsedMs: Math.round(elapsed) }));
    assert.ok(total > cap * 0.8 && total < cap * 1.1);
    assert.ok(files.every(n => n > total * 0.4 && n < total * 0.6));
  };
  await sample(3072);
  const stop = await launch(t, games, f.root);
  await sample(512);
  const crash = await launch(t, games, f.root);
  await stop();
  await f.center.configure({ gameLimitKiBps: 1024 });
  await sample(1024);
  await crash(1);
  await sample(3072);
  await f.center.configure({ limitKiBps: 0 });
  for (const result of await done) assert.equal(result.hashes.sha256, f.sha256);
  assert.equal(f.requests.length, 5);
  assert.equal(f.sent(), 2 * data.length);
  assert.deepEqual(await f.leftovers(), []);
});

test('switching while batch-paused keeps the same checkpoint and does not wake a paused download', async t => {
  const f = await fixture(t);
  const games = manager(f);
  await f.center.configure({ limitKiBps: 1024, gameLimitKiBps: 1 });
  const file = f.task();
  const done = file.start();
  await waitFor(() => file.view().bytes > 128 * 1024);
  const batch = action => f.center.controlQueue(f.center.list('owner'), action, 'owner');
  assert.equal(batch('pause'), 1);
  await waitFor(async () => (await f.leftovers()).length === 2);
  const previous = file.view().bytes;
  const requests = f.requests.length;
  const stop = await launch(t, games, f.root);
  await sleep(100);
  assert.equal(file.view().state, 'paused');
  assert.equal(file.view().bytes, previous);
  assert.equal(f.requests.length, requests);
  assert.equal(f.center.bandwidth.limitKiBps, 1);
  assert.equal(batch('resume'), 1);
  await waitFor(() => file.view().bytes > previous);
  assert.equal(file.view().resumedBytes, previous);
  assert.ok(f.requests.slice(requests).every(r => r.start > 0 && r.guard === '"release1"'));
  await stop();
  assert.equal(f.center.bandwidth.limitKiBps, 1024);
  await f.center.configure({ limitKiBps: 0 });
  assert.equal((await done).hashes.sha256, f.sha256);
  assert.deepEqual(await f.leftovers(), []);
});
