import fs from 'node:fs';
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ERRORS } from '../core/errors.js';
import { collectGenerationTreeBaseline, recheckGenerationTreeBaseline } from './generation-tree-baseline.js';

const WORLDS = new Set(['world', 'world_nether', 'world_the_end']);
const ACCESS = new Set(['ops.json', 'whitelist.json', 'banned-ips.json', 'banned-players.json', 'usercache.json']);

function conflict(code, message) { return ERRORS.CONFLICT(message, { code }); }

export function ensureManagedStagingParent(dataDir, instanceId) {
  let dir = dataDir;
  for (const child of ['generation-staging', instanceId]) {
    const parent = dir;
    dir = path.join(parent, child);
    try { fs.mkdirSync(dir, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || fs.realpathSync(dir) !== dir || st.dev !== fs.lstatSync(parent).dev) {
      throw conflict('MANAGED_CANDIDATE_LAYOUT_UNSAFE', '候选受管目录不是同卷 canonical 目录');
    }
    syncDir(parent);
  }
  return dir;
}

function syncDir(dir) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_DIRECTORY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function fingerprintManagedSource(baseline) {
  return createHash('sha256').update(JSON.stringify([baseline.rootIdentity, baseline.digest])).digest('hex');
}

export async function copyManagedInstanceData({ dataDir, instance, scratch, oldReceipt, bootstrap }) {
  if (instance.rootDir !== path.join(dataDir, 'instances', instance.id)) {
    throw conflict('MANAGED_CANDIDATE_LAYOUT_UNSAFE', '实例根目录不是 canonical 受管路径');
  }
  const source = await collectGenerationTreeBaseline({ root: instance.rootDir });
  const oldJar = source.entries.find(entry => entry.rel === 'server/server.jar');
  if (oldJar?.sha256 !== oldReceipt.artifactSha256 || oldJar.size !== oldReceipt.artifactSize ||
      !source.entries.some(entry => entry.rel === 'world/level.dat' && entry.type === 'file')) {
    throw conflict('MANAGED_CANDIDATE_SOURCE_UNPROVEN', '源核心或已初始化的主世界无法核验');
  }
  const entries = source.entries.filter(entry => {
    const [top] = entry.rel.split('/');
    return (WORLDS.has(top) && !entry.rel.endsWith('/session.lock')) ||
      (ACCESS.has(entry.rel) && entry.type === 'file');
  });
  const syncFiles = async (file) => {
    const handle = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try { await handle.sync(); } finally { await handle.close(); }
  };
  for (const entry of entries) {
    const dest = path.join(scratch, entry.rel);
    if (entry.type === 'dir') await fsp.mkdir(dest, { mode: 0o700 });
    else {
      await fsp.copyFile(path.join(instance.rootDir, entry.rel), dest, fs.constants.COPYFILE_EXCL);
      await syncFiles(dest);
    }
  }
  const cache = path.join(scratch, 'cache');
  await fsp.mkdir(cache, { mode: 0o700 });
  const bootstrapPath = path.join(cache, `mojang_${bootstrap.gameVersion}.jar`);
  await fsp.copyFile(bootstrap.path, bootstrapPath, fs.constants.COPYFILE_EXCL);
  await syncFiles(bootstrapPath);

  const staged = await collectGenerationTreeBaseline({ root: scratch });
  const byPath = new Map(staged.entries.map(entry => [entry.rel, entry]));
  for (const entry of entries) {
    const actual = byPath.get(entry.rel);
    if (actual?.type !== entry.type || (entry.type === 'file' && (actual.size !== entry.size || actual.sha256 !== entry.sha256))) {
      throw conflict('MANAGED_CANDIDATE_COPY_CHANGED', '候选世界或访问控制文件复制校验失败');
    }
  }
  const installedBootstrap = byPath.get(path.relative(scratch, bootstrapPath));
  if (installedBootstrap?.sha256 !== bootstrap.sha256 || installedBootstrap.size !== bootstrap.size) {
    throw conflict('MANAGED_CANDIDATE_BOOTSTRAP_CHANGED', '候选启动依赖校验失败');
  }
  await recheckGenerationTreeBaseline({ root: instance.rootDir, baseline: source });
  for (const entry of staged.entries.filter(entry => entry.type === 'dir').reverse()) syncDir(path.join(scratch, entry.rel));
  syncDir(scratch);
  syncDir(path.dirname(scratch));
  return fingerprintManagedSource(source);
}
