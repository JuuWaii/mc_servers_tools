// MC-001 storage 可行性探测公共工具。
// 仅用于项目隔离测试数据（默认根 .local/storage-test，已被 .gitignore 排除）。
// 不启动 Minecraft、不读写用户真实世界、不接触用户 live 服务器。
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const REPO_ROOT = path.resolve(new URL('../../../', import.meta.url).pathname);
export const TEST_ROOT = process.env.MC_STORAGE_TEST_ROOT
  ? path.resolve(process.env.MC_STORAGE_TEST_ROOT)
  : path.join(REPO_ROOT, '.local', 'storage-test');
export const EVIDENCE_DIR = path.join(REPO_ROOT, 'tests', 'storage', 'evidence');

export function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
  return p;
}

export function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true });
}

/** 流式 SHA-256 / SHA-1，绝不把整个文件读进内存。返回 hash、字节数与耗时。 */
export async function hashFile(file, algo = 'sha256', chunkSize = 1024 * 1024) {
  const h = createHash(algo);
  let bytes = 0;
  const t0 = performance.now();
  const stream = fs.createReadStream(file, { highWaterMark: chunkSize });
  for await (const chunk of stream) {
    h.update(chunk);
    bytes += chunk.length;
  }
  return { hash: h.digest('hex'), bytes, ms: performance.now() - t0 };
}

/** 同步流式 hash（用于 worker 线程内）。 */
export function hashFileSync(file, algo = 'sha256', chunkSize = 1024 * 1024) {
  const h = createHash(algo);
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(chunkSize);
  let bytes = 0;
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, chunkSize, null);
      if (n <= 0) break;
      h.update(buf.subarray(0, n));
      bytes += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { hash: h.digest('hex'), bytes };
}

/** CRC32（IEEE，region/chunk 自检用）。 */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf, seed = 0) {
  let c = (seed ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 目录遍历（不跟随符号链接，lstat 每个条目）。
 * 返回相对路径、类型、大小、mtime（ms 与 ns）、inode/dev。
 */
export function walkTree(root, { followSymlinks = false } = {}) {
  const out = [];
  const walk = (absDir, relDir) => {
    let dir;
    try {
      dir = fs.opendirSync(absDir);
    } catch (e) {
      out.push({ rel: relDir, abs: absDir, kind: 'error', error: e.code || String(e) });
      return;
    }
    try {
      for (;;) {
        const ent = dir.readSync();
        if (!ent) break;
        const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
        const abs = path.join(absDir, ent.name);
        // bigint 版才能拿到 mtimeNs（增量判定需要纳秒级 mtime），统一转成 Number/String。
        const st = fs.lstatSync(abs, { bigint: true });
        const stInfo = {
          size: Number(st.size),
          mtimeMs: Number(st.mtimeMs),
          mtimeNs: st.mtimeNs.toString(),
          ctimeNs: st.ctimeNs.toString(),
          ino: Number(st.ino),
          dev: Number(st.dev),
          nlink: Number(st.nlink),
        };
        if (st.isSymbolicLink()) {
          let target = null;
          try {
            target = fs.readlinkSync(abs);
          } catch {
            /* 忽略 */
          }
          out.push({ rel, abs, kind: 'symlink', target, ...stInfo });
          if (followSymlinks) {
            let real;
            try {
              real = fs.realpathSync(abs);
            } catch {
              continue;
            }
            const realRel = path.relative(root, real).split(path.sep).join('/');
            if (realRel.startsWith('..')) continue; // 不越界
            if (fs.statSync(real).isDirectory()) walk(real, rel);
          }
        } else if (st.isDirectory()) {
          out.push({ rel, abs, kind: 'dir', ...stInfo, size: 0 });
          walk(abs, rel);
        } else if (st.isFile()) {
          out.push({ rel, abs, kind: 'file', ...stInfo });
        } else {
          out.push({ rel, abs, kind: 'other', ...stInfo });
        }
      }
    } finally {
      dir.closeSync();
    }
  };
  walk(root, '');
  return out;
}

/** 只 stat 扫描（不算 hash）的成本与统计。 */
export function statScan(root) {
  const t0 = performance.now();
  const entries = walkTree(root);
  const files = entries.filter((e) => e.kind === 'file');
  return {
    ms: performance.now() - t0,
    totalEntries: entries.length,
    files: files.length,
    dirs: entries.filter((e) => e.kind === 'dir').length,
    symlinks: entries.filter((e) => e.kind === 'symlink').length,
    bytes: files.reduce((a, f) => a + f.size, 0),
    entries,
  };
}

/**
 * 清单 = 所有普通文件（相对路径 + 大小 + SHA-256），目录/符号链接单独记录。
 * 清单 hash 用于"实例 B 的 manifest/hash 不变"断言。
 */
export async function buildManifest(root, { algo = 'sha256', concurrency = 1 } = {}) {
  const scan = statScan(root);
  const files = scan.entries.filter((e) => e.kind === 'file');
  const results = new Array(files.length);
  if (concurrency <= 1) {
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      results[i] = { rel: f.rel, size: f.size, mtimeMs: f.mtimeMs, ino: f.ino, ...(await hashFile(f.abs, algo)) };
    }
  } else {
    let next = 0;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        for (;;) {
          const i = next++;
          if (i >= files.length) return;
          const f = files[i];
          results[i] = { rel: f.rel, size: f.size, mtimeMs: f.mtimeMs, ino: f.ino, ...(await hashFile(f.abs, algo)) };
        }
      }),
    );
  }
  const canonical = JSON.stringify(
    results
      .map((r) => ({ rel: r.rel, size: r.size, sha256: r.hash }))
      .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0)),
  );
  return {
    root,
    algo,
    files: results,
    fileCount: results.length,
    totalBytes: results.reduce((a, r) => a + r.size, 0),
    manifestHash: createHash(algo).update(canonical).digest('hex'),
    symlinks: scan.entries.filter((e) => e.kind === 'symlink').map((s) => ({ rel: s.rel, target: s.target })),
  };
}

/** 把证据 JSON 落到 tests/storage/evidence/（小文件，可随 Git 审查）。 */
export function writeEvidence(name, data) {
  ensureDir(EVIDENCE_DIR);
  const record = {
    probe: name,
    recordedAt: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    data,
  };
  const file = path.join(EVIDENCE_DIR, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify(record, null, 2) + '\n');
  return file;
}

export function writeEvidenceText(name, text) {
  ensureDir(EVIDENCE_DIR);
  const file = path.join(EVIDENCE_DIR, `${name}.txt`);
  fs.writeFileSync(file, text.endsWith('\n') ? text : text + '\n');
  return file;
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 当前进程峰值 RSS（KB，macOS 上 Node 的 maxRSS 单位为 KB）。 */
export function maxRssKB() {
  return process.resourceUsage().maxRSS;
}

export function human(bytes) {
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(2)} ${units[i]}`;
}

/** 同步执行子进程，返回 stdout/stderr/状态码/耗时（供 cp -c、hdiutil 等实测用）。 */
export function runSync(cmd, args, opts = {}) {
  const t0 = performance.now();
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  return {
    ok: r.status === 0,
    status: r.status,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    error: r.error ? String(r.error) : null,
    ms: performance.now() - t0,
  };
}
