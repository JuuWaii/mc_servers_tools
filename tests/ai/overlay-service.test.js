import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createOverlayService } from '../../backend/ai/overlay-service.mjs';

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'mc-ov-'));
  const rootA = join(base, 'A'); const rootB = join(base, 'B');
  mkdirSync(rootA); mkdirSync(rootB);
  writeFileSync(join(rootA, 'config.json'), JSON.stringify({ motd: '你好', port: 25565 }));
  writeFileSync(join(rootB, 'config.json'), JSON.stringify({ motd: '欢迎' }));
  const dir = join(base, 'store');
  return { base, rootA, rootB, dir, roots: { 'inst-a': rootA, 'inst-b': rootB } };
}
const make = (f) => createOverlayService({ resolveRoot: (id) => f.roots[id], dir: f.dir });

test('overlay reads the real file and ignores fabricated hashes/original', () => {
  const f = fixture(); const svc = make(f);
  const before = readFileSync(join(f.rootA, 'config.json'), 'utf8');
  const rec = svc.put({ instanceId: 'inst-a', relPath: 'config.json', keyPath: 'motd', original: 'fake', fileHash: 'a'.repeat(64), translated: '你好（覆盖）' });
  const realHash = createHash('sha256').update(before).digest('hex');
  assert.equal(rec.original, '你好', 'server reads the real value, not client input');
  assert.equal(rec.fileHash, realHash, 'server derives hash from the real file');
  assert.notEqual(rec.fileHash, 'a'.repeat(64), 'client hash ignored');
  assert.equal(readFileSync(join(f.rootA, 'config.json'), 'utf8'), before, 'original file unchanged');
  assert.equal(svc.list('inst-b').length, 0);
});

test('GET invalidates when the real file hash changes; persistence survives restart', () => {
  const f = fixture(); const svc = make(f);
  svc.put({ instanceId: 'inst-a', relPath: 'config.json', keyPath: 'motd', translated: '你好（覆盖）' });
  assert.equal(svc.list('inst-a').length, 1);
  const restarted = make(f);
  assert.equal(restarted.list('inst-a').length, 1, 'persisted');
  writeFileSync(join(f.rootA, 'config.json'), JSON.stringify({ motd: '你好', port: 25566 }));
  assert.equal(restarted.list('inst-a').length, 0, 'invalidated by current hash');
});

test('rejects traversal, non-JSON, missing keys and non-string leaves', () => {
  const f = fixture(); const svc = make(f);
  assert.throws(() => svc.put({ instanceId: 'inst-a', relPath: '../B/config.json', keyPath: 'motd', translated: 'x' }), (e) => ['INVALID_PATH','PATH_ESCAPE'].includes(e.code));
  assert.throws(() => svc.put({ instanceId: 'inst-a', relPath: 'config.json', keyPath: 'missing', translated: 'x' }), (e) => e.code === 'KEY_NOT_FOUND');
  assert.throws(() => svc.put({ instanceId: 'inst-a', relPath: 'config.json', keyPath: 'port', translated: 'x' }), (e) => ['KEY_NOT_STRING','KEY_NOT_FOUND'].includes(e.code));
  assert.throws(() => svc.put({ instanceId: 'nope', relPath: 'config.json', keyPath: 'motd', translated: 'x' }), (e) => e.code === 'UNKNOWN_INSTANCE');
});

test('prototype-pollution key paths are rejected', () => {
  const f = fixture(); const svc = make(f);
  for (const keyPath of ['__proto__', 'a.__proto__.x', 'constructor', 'prototype', 'a..b', '']) {
    assert.throws(() => svc.put({ instanceId: 'inst-a', relPath: 'config.json', keyPath, translated: 'x' }), (e) => e.code === 'BAD_KEY_PATH' || e.code === 'KEY_NOT_FOUND');
  }
});

test('overlay store directory must not be a symlink', async () => {
  const f = fixture();
  const { symlinkSync } = await import('node:fs');
  symlinkSync(join(f.base, 'A'), join(f.base, 'evil-store'));
  assert.throws(() => createOverlayService({ resolveRoot: (id) => f.roots[id], dir: join(f.base, 'evil-store') }), (e) => e.code === 'UNSAFE_STORE_DIR');
});

test('server roots come from runtime service, never config', async () => {
  const { createOverlayService: create } = await import('../../backend/ai/overlay-service.mjs');
  assert.throws(() => create({ resolveRoot: () => undefined, dir: mkdtempSync(join(tmpdir(), 'mc-ov-nosvc-')) }).put({ instanceId: 'inst-a', relPath: 'config.json', keyPath: 'motd', translated: 'x' }), (e) => e.code === 'UNKNOWN_INSTANCE');
});
