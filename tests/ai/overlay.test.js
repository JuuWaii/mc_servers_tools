import test from 'node:test';
import assert from 'node:assert/strict';
import { createOverlayStore } from '../../backend/ai/overlay.mjs';
import { sha256 } from '../../backend/ai/src/cache.js';

test('overlay stores translations without touching files and enforces exact original hash', () => {
  const store = createOverlayStore();
  const original = '欢迎来到服务器';
  const hash = sha256(original);
  const record = store.put({ instanceId: 'inst-a', fileHash: hash, keyPath: 'motd', original, translated: '欢迎来到服务器（中文覆盖）', type: 'string' });
  assert.equal(Object.isFrozen(record), true);
  assert.equal(store.get('inst-a', hash, 'motd').translated.includes('中文覆盖'), true);
  assert.equal(store.list('inst-a').length, 1);
  assert.deepEqual(store.list('inst-b'), []);
  assert.throws(() => store.put({ instanceId: 'inst-a', fileHash: sha256('别的原文'), keyPath: 'motd', original, translated: 'x' }), (e) => e.code === 'SOURCE_HASH_MISMATCH');
  assert.throws(() => store.put({ instanceId: 'inst-a', fileHash: hash, keyPath: 'motd', original, translated: 'x', type: 'object' }), (e) => e.code === 'UNSUPPORTED_VALUE_TYPE');
  store.clear('inst-a');
  assert.equal(store.stats().entries, 0);
});

test('overlay rejects missing instance and bad hash', () => {
  const store = createOverlayStore();
  assert.throws(() => store.put({ fileHash: 'a'.repeat(64), keyPath: 'k', original: 'x', translated: 'y' }), (e) => e.code === 'INSTANCE_REQUIRED');
  assert.throws(() => store.list('bad/id'), (e) => e.code === 'INSTANCE_REQUIRED');
});
