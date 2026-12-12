import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateRetention, normalizeRetention, DEFAULT_RETENTION } from '../../../backend/storage/retention.js';

function snap(id, ageMs, { bytes = 100, kind = 'scheduled', worldId = 'w1', state = 'ready' } = {}) {
  return { id, createdAtMs: 1_000_000 - ageMs, totalBytes: bytes, kind, worldId, state };
}

test('保留策略：keepLast 保留最新 N 个，旧的可删', () => {
  const now = 1_000_000;
  const list = [snap('a', 0), snap('b', 1000), snap('c', 2000), snap('d', 3000)];
  const plan = evaluateRetention(list, { keepLast: 2 }, { now });
  assert.deepEqual(plan.keep.map((k) => k.snapshot.id).sort(), ['a', 'b']);
  assert.deepEqual(plan.delete.map((d) => d.snapshot.id).sort(), ['c', 'd']);
});

test('保留策略：最新快照与 pre_restore 受保护', () => {
  const now = 1_000_000;
  const list = [snap('latest', 0), snap('pre', 1000, { kind: 'pre_restore' }), snap('old', 10_000)];
  const plan = evaluateRetention(list, { keepLast: 1 }, { now });
  const kept = plan.keep.map((k) => k.snapshot.id);
  const deleted = plan.delete.map((d) => d.snapshot.id);
  assert.ok(kept.includes('latest'));
  assert.ok(kept.includes('pre'));
  assert.deepEqual(deleted, ['old']);
});

test('保留策略：年龄过期 + 总容量上限', () => {
  const now = 1_000_000;
  const day = 24 * 3600 * 1000;
  const list = [snap('new', 0, { bytes: 500 }), snap('mid', 2 * day, { bytes: 500 }), snap('old', 30 * day, { bytes: 500 })];
  const agePlan = evaluateRetention(list, { keepLast: 1, maxAgeMs: 7 * day }, { now });
  assert.ok(agePlan.delete.some((d) => d.snapshot.id === 'old' && d.reason === 'expired'));
  const sizePlan = evaluateRetention(list, { keepLast: 3, maxTotalBytes: 700 }, { now });
  assert.equal(sizePlan.delete.length, 2);
  assert.ok(sizePlan.delete.every((d) => d.reason === 'over-capacity'));
  const keptBytes = sizePlan.keep.reduce((a, k) => a + k.snapshot.totalBytes, 0);
  assert.ok(keptBytes <= 700);
});

test('normalizeRetention 对非法输入取安全默认', () => {
  const p = normalizeRetention({ keepLast: 'x', maxTotalBytes: -5, protectIds: ['a', 3] });
  assert.equal(p.keepLast, 24);
  assert.equal(p.maxTotalBytes, 0);
  assert.deepEqual(p.protectIds, ['a']);
  assert.equal(DEFAULT_RETENTION.keepLast, 24);
});

test('count never downgrades explicit, per-world latest, or restore protections before byte limits', () => {
  const list = [
    snap('latest', 0), snap('latest-other', 100, { worldId: 'w2' }),
    snap('explicit', 200), snap('pre', 300, { kind: 'pre_restore' }),
    snap('remove', 400), snap('remove-other', 500, { worldId: 'w2' }),
  ];
  const plan = evaluateRetention(list, { keepLast: 6, maxTotalBytes: 1, keepPreRestore: false, protectIds: ['explicit'] });
  assert.deepEqual(plan.keep.map(entry => [entry.snapshot.id, entry.reason]), [
    ['latest', 'protected'], ['latest-other', 'protected'], ['explicit', 'protected'], ['pre', 'protected'],
  ]);
  assert.deepEqual(plan.delete.map(entry => entry.snapshot.id), ['remove-other', 'remove']);
});
