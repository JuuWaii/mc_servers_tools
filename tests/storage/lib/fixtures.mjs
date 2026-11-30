// 合成 Minecraft 世界/实例 fixture（完全离线、零真实游戏数据）。
// 目的：为快照/hash/隔离/恢复测试提供可复现、可核对的数据规模，
// 不是 Minecraft 的真实世界格式实现（region 内容只是确定性字节，
// 用于 I/O 与 hash 成本测量；level.dat 使用可解析的最小 NBT）。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { buildLevelDat } from './nbt.mjs';
import { ensureDir, rmrf, TEST_ROOT } from './util.mjs';

/** 确定性 PRNG（xorshift128，32 位整数），用于生成不可压缩的伪随机字节。 */
function makePrng(seed) {
  let x = (seed >>> 0) || 0x9e3779b9;
  let y = 0x243f6a88;
  let z = 0xb7e15162;
  let w = 0xdeadbeef;
  return () => {
    const t = x ^ (x << 11);
    x = y;
    y = z;
    z = w;
    w = (w ^ (w >>> 19)) ^ (t ^ (t >>> 8));
    return w >>> 0;
  };
}

function fillDeterministic(buf, seed) {
  const rnd = makePrng(seed);
  const u32 = new Uint32Array(buf.buffer, buf.byteOffset, buf.byteLength >> 2);
  for (let i = 0; i < u32.length; i++) u32[i] = rnd();
  // 处理尾部不足 4 字节（本 fixture 实际不出现）
  for (let i = u32.length << 2; i < buf.length; i++) buf[i] = rnd() & 0xff;
  return buf;
}

function writeSizedFile(file, size, seed) {
  ensureDir(path.dirname(file));
  const fd = fs.openSync(file, 'w');
  try {
    const chunk = Buffer.allocUnsafe(Math.min(size, 1024 * 1024));
    let written = 0;
    while (written < size) {
      const n = Math.min(chunk.length, size - written);
      fillDeterministic(chunk.subarray(0, n), seed + written);
      fs.writeSync(fd, chunk, 0, n);
      written += n;
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 创建一个世界目录。dimensions 表示原版维度子目录（DIM-1/DIM1），
 * 不是多个世界——多世界是实例根下多个含 level.dat 的目录，由调用方创建多个 makeWorld。
 */
export function makeWorld(root, opts = {}) {
  const {
    levelName = '合成生存世界',
    dataVersion = 4189,
    versionName = '1.21.4',
    seed = 1234567890123n,
    generation = 0,
    regionCount = 16,
    regionMiB = 2,
    dimRegionCount = 4,
    playerdataCount = 40,
    extraDirs = [],
  } = opts;
  ensureDir(root);
  fs.writeFileSync(path.join(root, 'level.dat'), buildLevelDat({ levelName, dataVersion, seed, versionName, generation }));
  fs.writeFileSync(path.join(root, 'level.dat_old'), buildLevelDat({ levelName, dataVersion, seed, versionName, generation }));
  fs.writeFileSync(path.join(root, 'session.lock'), Buffer.from([0xef, 0xbe, 0xad, 0xde]));
  const regionDir = path.join(root, 'region');
  ensureDir(regionDir);
  for (let i = 0; i < regionCount; i++) {
    const x = i % 32;
    const z = Math.floor(i / 32);
    writeSizedFile(path.join(regionDir, `r.${x}.${z}.mca`), regionMiB * 1024 * 1024, 1000 + i);
  }
  for (const [dim, count] of [['DIM-1', dimRegionCount], ['DIM1', dimRegionCount]]) {
    const d = path.join(root, dim, 'region');
    ensureDir(d);
    for (let i = 0; i < count; i++) writeSizedFile(path.join(d, `r.${i}.0.mca`), regionMiB * 1024 * 1024, 3000 + i);
    ensureDir(path.join(root, dim, 'data'));
    fs.writeFileSync(path.join(root, dim, 'data', 'raids.dat'), Buffer.from([0x0a, 0x00, 0x00]));
  }
  const pd = path.join(root, 'playerdata');
  ensureDir(pd);
  for (let i = 0; i < playerdataCount; i++) writeSizedFile(path.join(pd, `p-${String(i).padStart(8, '0')}.dat`), 2048, 5000 + i);
  for (const sub of ['data', 'advancements', 'stats', 'entities', 'poi']) {
    ensureDir(path.join(root, sub));
    for (let i = 0; i < 40; i++) writeSizedFile(path.join(root, sub, `f-${i}.dat`), 1024, 7000 + i);
  }
  for (const d of extraDirs) ensureDir(path.join(root, d));
  return root;
}

/** 实例目录布局：模拟 R10/R11 的可变路径隔离（每实例一份，绝不共享）。 */
export function makeInstance(root, opts = {}) {
  const {
    id = 'inst-fixture',
    name = '合成实例',
    gameVersion = '1.21.4',
    core = { type: 'paper', version: '1.21.4-232' },
    loader = null,
    javaRuntimeId = 'java-21-temurin-21.0.5+11',
    worlds = [{ dir: 'world', spec: {} }],
    pluginCount = 12,
    modCount = 6,
    libraryCount = 20,
  } = opts;
  if (fs.existsSync(path.join(root, '.fixture.json'))) rmrf(root);
  ensureDir(root);
  const meta = {
    schema: 'mc001.test.instance.v1',
    id,
    name,
    gameVersion,
    core,
    loader,
    javaRuntimeId,
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(root, 'instance.json'), JSON.stringify(meta, null, 2) + '\n');
  fs.writeFileSync(path.join(root, 'server.properties'), `level-name=${worlds[0]?.dir || 'world'}\nmotd=MC-001 storage fixture\nmax-players=5\nonline-mode=false\n`);
  for (const w of worlds) makeWorld(path.join(root, w.dir), { levelName: w.spec?.levelName || name, ...w.spec });
  for (const [dir, count, size, seed] of [
    ['plugins', pluginCount, 64 * 1024, 9100],
    ['mods', modCount, 128 * 1024, 9200],
    ['libraries', libraryCount, 32 * 1024, 9300],
  ]) {
    const d = path.join(root, dir);
    ensureDir(d);
    for (let i = 0; i < count; i++) writeSizedFile(path.join(d, `组件-${i}.jar`), size, seed + i);
  }
  for (const d of ['config', 'logs', 'cache', 'tmp']) {
    ensureDir(path.join(root, d));
    fs.writeFileSync(path.join(root, d, 'marker.txt'), `${d}\n`);
  }
  ensureDir(path.join(root, '.mc-tools', 'backups'));
  ensureDir(path.join(root, '.mc-tools', 'manifests'));
  fs.writeFileSync(path.join(root, '.mc-tools', 'state.json'), JSON.stringify({ lastSaveAtMs: 0, generation: 0 }, null, 2));
  return meta;
}

/** 带 marker 的幂等 fixture：spec 一致则复用，避免每次探测重建数百 MiB。 */
export function ensureFixture(name, spec, builder) {
  const root = path.join(TEST_ROOT, name);
  const marker = path.join(root, '.fixture.json');
  const want = JSON.stringify({ name, spec, schema: 1 });
  try {
    const got = JSON.parse(fs.readFileSync(marker, 'utf8'));
    if (JSON.stringify(got) === want && fs.existsSync(root)) return { root, reused: true };
  } catch {
    /* 不存在或损坏，重建 */
  }
  rmrf(root);
  ensureDir(root);
  builder(root);
  fs.writeFileSync(marker, want);
  return { root, reused: false };
}

/** 目录总字节数与文件数（只 stat，不解引用软链）。 */
export function treeStats(root) {
  const stack = [root];
  let files = 0;
  let bytes = 0;
  while (stack.length) {
    const d = stack.pop();
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) stack.push(p);
      else if (ent.isFile()) {
        files++;
        bytes += fs.statSync(p).size;
      }
    }
  }
  return { files, bytes };
}

/** 快速校对：对单个文件取 sha256。 */
export function fileSha256(file) {
  const h = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}
