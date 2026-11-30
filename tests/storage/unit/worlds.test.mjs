import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { testDir, makeTestInstance } from '../helpers.mjs';
import { makeWorld } from '../lib/fixtures.mjs';
import { discoverWorlds, registerDiscoveredWorlds, levelFingerprint } from '../../../backend/storage/worlds.js';
import { InMemoryStorageRepository } from '../../../backend/storage/repo.js';

test('多世界发现：primary/额外世界/DIM 不单列/backups 排除', () => {
  const root = testDir('worlds');
  const inst = makeTestInstance(root, { worlds: [{ relPath: 'world', levelName: '主世界' }], extraWorlds: [{ relPath: 'world2', levelName: '资源世界' }] });
  makeWorld(path.join(root, 'backups', 'old-world'), { levelName: '备份世界', regionCount: 1, regionMiB: 1, dimRegionCount: 0, playerdataCount: 1 });
  makeWorld(path.join(root, '.mc-tools', 'sandbox', 'x'), { levelName: '沙箱世界', regionCount: 1, regionMiB: 1, dimRegionCount: 0, playerdataCount: 1 });
  fs.mkdirSync(path.join(root, 'not-a-world'), { recursive: true });
  const props = fs.readFileSync(path.join(inst.rootDir, 'server.properties'), 'utf8');
  const found = discoverWorlds(inst.rootDir, { serverPropertiesText: props });
  const rels = found.worlds.map((w) => w.relPath).sort();
  assert.deepEqual(rels, ['world', 'world2']);
  assert.equal(found.worlds.find((w) => w.relPath === 'world').kind, 'primary');
  assert.deepEqual(found.worlds.find((w) => w.relPath === 'world').dimensions, ['DIM-1', 'DIM1']);
  assert.equal(found.worlds.some((w) => w.relPath.startsWith('backups')), false);
});

test('世界身份：文件夹名不是身份，fingerprint 只做重新识别', () => {
  const root = testDir('worlds-identity');
  const dir = path.join(root, 'identity');
  const a = path.join(dir, 'world');
  makeWorld(a, { levelName: '同名世界', seed: 111n, regionCount: 1, regionMiB: 1, dimRegionCount: 0, playerdataCount: 1 });
  const b = path.join(dir, 'renamed');
  makeWorld(b, { levelName: '同名世界', seed: 111n, regionCount: 1, regionMiB: 1, dimRegionCount: 0, playerdataCount: 1 });
  const c = path.join(dir, 'world2');
  makeWorld(c, { levelName: '另一个世界', seed: 111n, regionCount: 1, regionMiB: 1, dimRegionCount: 0, playerdataCount: 1 });
  const fpA = levelFingerprint(fs.readFileSync(path.join(a, 'level.dat')));
  const fpRenamed = levelFingerprint(fs.readFileSync(path.join(b, 'level.dat')));
  const fpOther = levelFingerprint(fs.readFileSync(path.join(c, 'level.dat')));
  assert.equal(fpA, fpRenamed, '改名后 fingerprint 相同，可认出同一世界');
  assert.notEqual(fpA, fpOther, '同名不同内容必须是不同世界');
});

test('改名疑似：注册器给出 warning 且不静默绑定到旧 world_uid', () => {
  const root = testDir('worlds-register');
  const inst = makeTestInstance(root, { worlds: [{ relPath: 'world', levelName: '主世界' }] });
  const repo = new InMemoryStorageRepository();
  let seq = 0;
  const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const props = fs.readFileSync(path.join(inst.rootDir, 'server.properties'), 'utf8');
  const first = discoverWorlds(inst.rootDir, { serverPropertiesText: props });
  const r1 = registerDiscoveredWorlds(repo, inst.id, first, { uuid });
  assert.equal(r1.worlds.length, 1);
  assert.equal(r1.warnings.length, 0);
  const oldId = r1.worlds[0].id;

  // 世界目录改名为 world-renamed（内容不变）→ 应提示疑似改名，不自动绑定
  fs.renameSync(path.join(inst.rootDir, 'world'), path.join(inst.rootDir, 'world-renamed'));
  const second = discoverWorlds(inst.rootDir, { serverPropertiesText: 'level-name=world-renamed\n' });
  const r2 = registerDiscoveredWorlds(repo, inst.id, second, { uuid });
  const warning = r2.warnings.find((w) => w.type === 'world-renamed-suspected');
  assert.ok(warning, '应给出改名疑似 warning');
  assert.equal(warning.candidates[0].worldId, oldId);
  assert.equal(r2.worlds.length, 0, '不自动注册为新的独立世界');
});
