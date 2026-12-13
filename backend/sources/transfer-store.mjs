import { constants as C } from 'node:fs';
import { open, lstat, mkdir, readdir, rename, unlink, realpath } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { SourcePolicyError } from './http.mjs';

const TTL = 24 * 3600_000;
const QUOTA = 1024 ** 3;
const FILE = /^([a-f0-9]{64})\.(part|json)$/;
const TEMP = /^\.write-[a-f0-9-]{36}$/;
const invalid = () => new SourcePolicyError('PARTIAL_INVALID', '下载暂存文件不安全，请检查数据目录。');
const missing = e => { if (e.code !== 'ENOENT') throw e; return null; };
const remove = file => unlink(file).catch(missing);

export function transferKey(url, size, hashes, owner) {
  // Never persist a URL, signed redirect, local path or account identifier.
  return createHash('sha256').update(JSON.stringify([owner, url, size,
    hashes.sha512, hashes.sha256, hashes.sha1, hashes.md5])).digest('hex');
}

export function safePart(info) {
  return info.isFile() && info.nlink === 1 && info.uid === process.getuid() && (info.mode & 0o077) === 0;
}

export class TransferStore {
  #held = new Set();
  #sweep;

  constructor(root) { this.root = join(root, 'transfer-parts'); }

  async ready() {
    await mkdir(this.root, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const stat = await lstat(this.root);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw invalid();
    // The configured data root may itself be canonicalised by the platform.
    const canonical = await realpath(this.root);
    if (this.resolved && (this.resolved !== canonical || this.dev !== stat.dev || this.ino !== stat.ino)) throw invalid();
    this.resolved = canonical;
    this.dev = stat.dev;
    this.ino = stat.ino;
  }

  async read(name) {
    await this.ready();
    const file = await open(join(this.root, name), C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK).catch(missing);
    if (!file) return null;
    try {
      const info = await file.stat();
      if (!safePart(info) || info.size > 4096) throw invalid();
      const buf = Buffer.alloc(4097);
      const { bytesRead } = await file.read(buf, 0, buf.length, 0);
      if (bytesRead !== info.size) throw invalid();
      try { return JSON.parse(buf.toString('utf8', 0, bytesRead)); } catch { return null; }
    } finally { await file.close(); }
  }

  async write(name, value, beforePublish) {
    await this.ready();
    const tmp = join(this.root, '.write-' + randomUUID());
    const file = await open(tmp, 'wx', 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify(value));
        await file.sync();
      } finally { await file.close(); }
      beforePublish?.();
      await rename(tmp, join(this.root, name));
    } catch (error) {
      await remove(tmp);
      throw error;
    }
  }

  async reserve(key) {
    await this.ready();
    while (this.#sweep) await this.#sweep;
    if (this.#held.has(key)) return null;
    this.#held.add(key);
    const path = join(this.root, key + '.part');
    const name = key + '.json';
    return {
      path,
      validate: () => this.ready(),
      load: async () => {
        const info = await lstat(join(this.root, name)).catch(missing);
        if (!info || Date.now() - info.mtimeMs > TTL) return null;
        return this.read(name);
      },
      checkpoint: value => this.write(name, value),
      clear: async () => {
        await this.ready();
        await Promise.all([remove(path), remove(join(this.root, name))]);
      },
      release: () => this.#held.delete(key),
    };
  }

  async sweep() {
    this.#sweep ??= this.#collect().finally(() => { this.#sweep = null; });
    await this.#sweep;
  }

  async #collect() {
    await this.ready();
    // Snapshot leases for the whole scan. A transfer releasing its slot
    // between two directory entries must not appear to be an orphan.
    const held = new Set(this.#held);
    const files = await readdir(this.root);
    const groups = new Map();
    for (const name of files) {
      const match = name.match(FILE);
      const path = join(this.root, name);
      if (!match) {
        if (TEMP.test(name) && (await lstat(path).catch(missing))?.mtimeMs < Date.now() - TTL) await remove(path);
        continue;
      }
      const key = match[1];
      if (held.has(key)) continue;
      const stat = await lstat(path).catch(missing);
      if (!stat || stat.isDirectory()) continue;
      const group = groups.get(key) ?? { files: [], latest: 0, size: 0 };
      group.files.push(path);
      group.latest = Math.max(group.latest, stat.mtimeMs);
      group.size += stat.size;
      groups.set(key, group);
    }
    let kept = 0;
    let bytes = 0;
    for (const group of [...groups.values()].sort((a, b) => b.latest - a.latest)) {
      if (group.files.length < 2 || Date.now() - group.latest > TTL || kept >= 32 || bytes + group.size > QUOTA) {
        await Promise.all(group.files.map(remove));
      } else { kept++; bytes += group.size; }
    }
  }
}
