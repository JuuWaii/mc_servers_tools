import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { WatchSampling } from '../runtime/watch-sampling.js';
import { WatchService } from '../auth/watch.js';

function fixture({ size = 1, sample } = {}) {
  let clock = 100_000;
  let closing = false;
  let timer;
  const now = () => clock;
  const rows = Array.from({ length: size }, (_, i) => ({
    id: randomUUID(), createdAtMs: i + 1000, state: 'running', name: '测试岛' + i, core: 'paper', mcVersion: '1.21.4',
  }));
  const instances = { get: id => rows.find(r => r.id === id) };
  const calls = [];
  const processManager = {
    watchSnapshot: () => ({ startedAtMs: 10_000, stopping: false }),
    sampleBoardPlayers(id) {
      calls.push({ id, at: now() });
      return sample?.(id);
    },
  };
  const sampling = new WatchSampling({ processManager, instances, now,
    closing: () => closing, demand: () => service.samplingPlan(),
    setTimer(fn, ms) {
      assert.ok(!timer);
      assert.ok(ms >= 2000);
      timer = { fn, ms };
      return timer;
    },
    clearTimer(handle) { assert.equal(handle, timer); timer = undefined; },
  });
  const service = new WatchService({ processManager, instances, now, onIssue: () => sampling.wake() });
  async function advance(n = 1) {
    for (let i = 0; i < n; i++) {
      const current = timer;
      timer = undefined;
      clock += current?.ms ?? 2000;
      current?.fn();
      await Promise.resolve();
    }
  }
  function visit(pick = rows.slice(0, 1)) {
    const invite = service.issue({ instanceIds: pick.map(r => r.id), durationMinutes: 15 });
    const { token } = service.redeem({ code: invite.code });
    return { id: invite.id, read: () => service.status('Bearer ' + token) };
  }
  return { sampling, service, calls, rows, advance, visit, timer: () => timer, close() { closing = true; } };
}

test('invitation and status do not probe synchronously; one owner timer deduplicates visitors and desktop', async () => {
  const f = fixture();
  const first = f.visit();
  const second = f.visit();
  const pending = f.timer();
  await f.advance(3);
  assert.deepEqual(f.calls, []);
  for (let i = 0; i < 50; i++) {
    first.read();
    second.read();
  }
  f.sampling.noteGlance(f.rows);
  assert.notEqual(f.timer(), pending);
  assert.equal(f.calls.length, 0);
  await f.advance(6);
  assert.equal(f.calls.length, 1);
  await f.advance();
  assert.equal(f.calls.length, 2);
  f.service.revoke(first.id);
  f.service.revoke(second.id);
  await f.advance(7);
  assert.equal(f.calls.length, 2);
  assert.equal(f.timer(), undefined);
});

test('desktop lease lapses, hidden viewers go quiet and the next visit resumes without a second timer', async () => {
  const f = fixture();
  f.sampling.noteGlance(f.rows);
  await f.advance(15);
  assert.equal(f.calls.length, 2);
  assert.equal(f.timer(), undefined);
  const visitor = f.visit();
  visitor.read();
  await f.advance(30);
  assert.equal(f.calls.length, 5);
  visitor.read();
  await f.advance();
  assert.equal(f.calls.length, 6);
  f.close();
  await f.advance();
  assert.equal(f.timer(), undefined);
});

test('deleted, replaced, stopped and revoked instances cannot receive new samples', async () => {
  const f = fixture({ size: 5 });
  const granted = f.rows.map(row => f.visit([row]));
  for (const guest of granted) guest.read();
  f.rows[0].deletedAtMs = 33;
  f.rows[1].createdAtMs++;
  f.rows[2].state = 'stopped';
  f.service.revoke(granted[3].id);
  await f.advance();
  assert.deepEqual(f.calls.map(c => c.id), [f.rows[4].id]);
  f.sampling.stop();
  assert.equal(f.timer(), undefined);
});

test('at most two probes in flight, errors are isolated and long lists get a turn', async () => {
  const release = [];
  const f = fixture({ size: 16, sample: () => new Promise((ok, fail) => release.push({ ok, fail })) });
  const visits = [f.visit(f.rows.slice(0, 12)), f.visit(f.rows.slice(12))];
  for (const v of visits) v.read();
  await f.advance(5);
  assert.equal(f.calls.length, 2);
  for (let i = 0; i < 7; i++) {
    assert.equal(release.length, 2);
    release.shift().ok();
    release.shift().fail(new Error('offline'));
    await Promise.resolve();
    await f.advance();
  }
  assert.deepEqual(f.calls.map(c => c.id), f.rows.map(r => r.id));
  for (const entry of release) entry.ok();
  f.sampling.stop();
});

test('unredeemed invitations eventually stop the only timer without any game query', async () => {
  const f = fixture();
  f.service.issue({ instanceIds: [f.rows[0].id], durationMinutes: 15 });
  await f.advance(153);
  assert.equal(f.timer(), undefined);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.service.samplingPlan(), { hasGrants: false, targets: [] });
});
