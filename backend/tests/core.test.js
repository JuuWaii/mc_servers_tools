import { test } from 'node:test';
import assert from 'node:assert/strict';
import { uuidv7, uuidv4, isUuid, _resetIdsForTests } from '../core/ids.js';

test('uuidv7 is RFC-shaped and strictly monotonic', () => {
  _resetIdsForTests();
  let prev = '';
  for (let i = 0; i < 20000; i++) {
    const id = uuidv7();
    assert.equal(isUuid(id), true);
    assert.equal(id[14], '7', 'version nibble');
    assert.ok(['8', '9', 'a', 'b'].includes(id[19]), 'RFC variant');
    assert.ok(id > prev, 'monotonic');
    prev = id;
  }
});

test('uuidv7 counter overflow within one millisecond stays monotonic', () => {
  _resetIdsForTests();
  const fixedNow = 1_800_000_000_000;
  const ids = [];
  for (let i = 0; i < 5000; i++) ids.push(uuidv7(fixedNow));
  for (let i = 1; i < ids.length; i++) assert.ok(ids[i] > ids[i - 1], `monotonic at ${i}`);
});

test('uuidv7 clock regression never emits decreasing ids', () => {
  _resetIdsForTests();
  const t = 1_800_000_000_500;
  const a = uuidv7(t);
  const b = uuidv7(t - 1000); // clock moved backwards
  const c = uuidv7(t - 1001);
  assert.ok(a < b, 'a < b');
  assert.ok(b < c, 'b < c');
});

test('uuidv4 is a valid stable random id (ordering not guaranteed)', () => {
  const ids = new Set(Array.from({ length: 1000 }, uuidv4));
  assert.equal(ids.size, 1000);
  for (const id of ids) assert.equal(isUuid(id), true);
});
