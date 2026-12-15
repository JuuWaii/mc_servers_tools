import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const bundledHelper = fileURLToPath(new URL('../../../MacOS/mc001-generation-rename', import.meta.url));

function failure(code, message, uncertain = false) {
  return Object.assign(new Error(message), { code, uncertain });
}

function canonicalDirectory(dir) {
  const st = fs.lstatSync(dir, { bigint: true });
  if (!st.isDirectory() || fs.realpathSync(dir) !== dir) {
    throw failure('GENERATION_MOVE_PATH_UNSAFE', '受管换位要求 canonical 目录');
  }
  return st;
}

export function managedPublishAvailable(nativeExecutable) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return false;
  try { openGenerationDirectoryMover(nativeExecutable); return true; }
  catch { return false; }
}

export function openGenerationDirectoryMover(executable = bundledHelper) {
  if (process.platform !== 'darwin') throw failure('GENERATION_MOVE_UNAVAILABLE', '当前平台无受管排他换位');
  function helperIdentity() {
    let st;
    try { st = fs.lstatSync(executable, { bigint: true }); }
    catch { throw failure('GENERATION_MOVE_UNAVAILABLE', '排他换位程序不可用'); }
    if (!st.isFile() || st.nlink !== 1n || (st.mode & 0o111n) === 0n || fs.realpathSync(executable) !== executable) {
      throw failure('GENERATION_MOVE_UNAVAILABLE', '排他换位程序不安全');
    }
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  }

  const helper = helperIdentity();
  return function move({ from, to, sourceIdentity }) {
    if (helperIdentity() !== helper) throw failure('GENERATION_MOVE_UNAVAILABLE', '排他换位程序身份变化');
    const source = canonicalDirectory(from);
    const fromParent = path.dirname(from);
    const toParent = path.dirname(to);
    const src = canonicalDirectory(fromParent);
    const dst = canonicalDirectory(toParent);
    if (source.dev !== BigInt(sourceIdentity.dev) || source.ino !== BigInt(sourceIdentity.ino) ||
        source.dev !== src.dev || src.dev !== dst.dev) {
      throw failure('GENERATION_MOVE_PATH_UNSAFE', '受管换位目录身份或设备不匹配');
    }
    const args = [fromParent, src.dev, src.ino, path.basename(from), source.dev, source.ino,
      toParent, dst.dev, dst.ino, path.basename(to)].map(String);
    const result = spawnSync(executable, args, { encoding: 'utf8', timeout: 10_000, maxBuffer: 4096, killSignal: 'SIGKILL' });
    if (result.status === 4) throw failure('GENERATION_MOVE_DESTINATION_EXISTS', '受管换位目标已存在');
    let response;
    try { response = JSON.parse(result.stdout); } catch { /* Unknown subprocess outcome. */ }
    if (result.status !== 0 || response?.result !== 'moved' || response.moved !== true ||
        response.exclusive !== true || response.sourceParentFsync !== true || response.destParentFsync !== true) {
      throw failure('GENERATION_MOVE_UNCERTAIN', '无法证明换位及父目录同步完成', true);
    }
  };
}
