import { constants as C, lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { open, lstat, mkdir, readdir, rename, unlink, realpath } from 'node:fs/promises';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { availableRangeBytes } from './range-space.mjs';
import { ERRORS } from '../core/errors.js';
import { SourcePolicyError } from './http.mjs';
import { checkpointBytes, checkpointDetails } from './transfer-checkpoint.mjs';

const TTL = 24 * 3600_000;
const QUOTA = 1024 ** 3;
const FILE = /^([a-f0-9]{64})\.(part|json)$/;
const TEMP = /^\.write-[a-f0-9-]{36}$/;
const invalid = () => new SourcePolicyError('PARTIAL_INVALID', '下载暂存文件不安全，请检查数据目录。');
const stale = () => ERRORS.CONFLICT('断点已更新、正在使用或已清理，请刷新后再试。');
const missing = e => { if (e.code !== 'ENOENT') throw e; return null; };
const remove = file => unlink(file).catch(missing);

export function transferKey(url, size, hashes, owner) {
  // Never persist a URL, signed redirect, local path or account identifier.
  return createHash('sha256').update(JSON.stringify([owner, url, size,
    hashes.sha512, hashes.sha256, hashes.sha1, hashes.md5])).digest('hex');
}

export function safePart(info) {
  return info.isFile() && Number(info.nlink) === 1 && Number(info.uid) === process.getuid() && (Number(info.mode) & 0o077) === 0;
}

function version(info) {
  // Reading the inventory must not change its IDs. Exclude access time.
  return [info.dev, info.ino, info.birthtimeNs, info.ctimeNs, info.mtimeNs, info.size, info.mode, info.uid, info.nlink].join(':');
}

function matches(info, expected) {
  return info && safePart(info) && version(info) === version(expected);
}

async function readPrivateJson(path, expected) {
  const file = await open(path, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK).catch(missing);
  if (!file) return null;
  try {
    const info = await file.stat({ bigint: true });
    if (!safePart(info) || info.size > 4096n || (expected && !matches(info, expected))) throw invalid();
    const buf = Buffer.alloc(4097);
    const { bytesRead } = await file.read(buf, 0, buf.length, 0);
    if (bytesRead !== Number(info.size) || !matches(await file.stat({ bigint: true }), info)) throw invalid();
    try { return JSON.parse(buf.toString('utf8', 0, bytesRead)); } catch { return null; }
  } finally { await file.close(); }
}

export class TransferStore {
  #held = new Map();
  #secret = randomBytes(32);
  #sweep;

  constructor(root) { this.root = join(root, 'transfer-parts'); }

  #checkRoot(stat, canonical) {
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) ||
        this.resolved !== canonical || this.dev !== stat.dev || this.ino !== stat.ino) throw invalid();
  }

  async ready({ create = true } = {}) {
    if (create) await mkdir(this.root, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const stat = await lstat(this.root);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw invalid();
    // The configured data root may itself be canonicalised by the platform.
    const canonical = await realpath(this.root);
    if (this.resolved || !create) return this.#checkRoot(stat, canonical);
    this.resolved = canonical;
    this.dev = stat.dev;
    this.ino = stat.ino;
  }

  async read(name) {
    await this.ready();
    return readPrivateJson(join(this.root, name));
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
    if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) throw invalid();
    // Reserve synchronously, even before directory checks or waiting for a
    // running sweep. Management reads and deletes never occupy a download slot.
    if (this.#held.has(key)) return null;
    const owner = Symbol();
    this.#held.set(key, owner);
    const assertOwner = () => {
      if (this.#held.get(key) !== owner) throw invalid();
    };
    const release = () => {
      if (this.#held.get(key) === owner) this.#held.delete(key);
    };
    try {
      await this.ready();
      while (this.#sweep) await this.#sweep;
    } catch (error) {
      release();
      throw error;
    }
    const path = join(this.root, key + '.part');
    const name = key + '.json';
    const validate = async () => {
      await this.ready();
      assertOwner();
    };
    return {
      key,
      path,
      validate,
      load: async () => {
        assertOwner();
        const info = await lstat(join(this.root, name)).catch(missing);
        if (!info || Date.now() - info.mtimeMs > TTL) return null;
        return this.read(name);
      },
      checkpoint: value => this.write(name, value, assertOwner),
      // Confirm just this leased pair, without enumerating or sweeping other
      // downloads. A sparse file's length, or a previous sidecar, is not proof.
      confirmCheckpoint: async (value, file) => {
        await this.ready({ create: false });
        assertOwner();
        const metadata = join(this.root, name);
        const info = await lstat(metadata, { bigint: true });
        const expiresAtMs = Number(info.mtimeNs / 1_000_000n) + TTL;
        if (!safePart(info) || (info.mode & 0o7777n) !== 0o600n || Date.now() >= expiresAtMs) return null;
        const saved = await readPrivateJson(metadata, info);
        if (JSON.stringify(saved) !== JSON.stringify(value)) return null;
        const part = await file.stat({ bigint: true });
        if ((part.mode & 0o7777n) !== 0o600n || value.size > QUOTA || part.size + info.size > BigInt(QUOTA) ||
            !matches(await lstat(path, { bigint: true }), part)) return null;
        assertOwner();
        const bytes = checkpointBytes(saved, Number(part.size), value.size);
        return bytes ? { bytes, expiresAtMs } : null;
      },
      clear: async () => {
        await validate();
        await Promise.all([remove(path), remove(join(this.root, name))]);
      },
      release,
    };
  }

  async sweep() {
    this.#sweep ??= this.#collect().finally(() => { this.#sweep = null; });
    await this.#sweep;
  }

  async #collect() {
    await this.ready();
    await this.#retained(true);
  }

  // Match the existing sweep's ordering and logical-size quota. Inventory
  // reads ignore abandoned writer files and never unlink or refresh anything.
  async #retained(prune) {
    const held = new Set(this.#held.keys());
    const files = await readdir(this.resolved);
    const groups = new Map();
    for (const name of files) {
      const match = name.match(FILE);
      const path = join(this.resolved, name);
      if (!match) {
        if (prune && TEMP.test(name) && (await lstat(path).catch(missing))?.mtimeMs < Date.now() - TTL) await remove(path);
        continue;
      }
      const [, key, extension] = match;
      if (held.has(key)) continue;
      const stat = await lstat(path, { bigint: true }).catch(missing);
      if (!stat || stat.isDirectory()) continue;
      const group = groups.get(key) ?? { key, files: [], latest: 0, size: 0 };
      group.files.push(path);
      group[extension] = { path, stat };
      group.latest = Math.max(group.latest, Number(stat.mtimeNs) / 1e6);
      group.size += Number(stat.size);
      groups.set(key, group);
    }
    const kept = [];
    let bytes = 0;
    for (const group of [...groups.values()].sort((a, b) => b.latest - a.latest)) {
      if (this.#held.has(group.key)) continue;
      if (group.files.length < 2 || Date.now() - group.latest > TTL || kept.length >= 32 || bytes + group.size > QUOTA) {
        if (prune) await Promise.all(group.files.map(remove));
      } else {
        kept.push(group);
        bytes += group.size;
      }
    }
    return kept;
  }

  async #inventory(sampleSpace = false) {
    let availableBytes;
    const entries = [];
    try {
      if (this.#sweep) await this.#sweep;
      await this.ready({ create: false });
      for (const group of await this.#retained(false)) {
        const { key, part, json } = group;
        if (this.#held.has(key) || !part || !json || !safePart(part.stat) || !safePart(json.stat) ||
            (part.stat.mode & 0o7777n) !== 0o600n || (json.stat.mode & 0o7777n) !== 0o600n) continue;
        const lastWriteMs = Number(json.stat.mtimeNs / 1_000_000n);
        const expiresAtMs = lastWriteMs + TTL;
        if (lastWriteMs <= 0 || expiresAtMs <= Date.now()) continue;
        const saved = await readPrivateJson(json.path, json.stat).catch(() => null);
        const bytes = checkpointBytes(saved, Number(part.stat.size), saved?.size);
        if (!bytes || saved.size > QUOTA ||
            Object.keys(saved).some(k => !['size', 'parts', 'tag', 'kind', 'label', 'library'].includes(k)) ||
            saved.parts.some(p => Object.keys(p).some(k => !['start', 'next', 'end'].includes(k)))) continue;
        const id = createHmac('sha256', this.#secret)
          .update(JSON.stringify([key, version(json.stat), version(part.stat), saved])).digest('hex');
        const { choice, description } = checkpointDetails(key, saved);
        const item = { id, ...description, bytes, total: saved.size, lastWriteMs, expiresAtMs };
        entries.push({ group, item, choice });
      }
      if (sampleSpace) availableBytes = await availableRangeBytes(this.resolved, this.dev);
      await this.ready({ create: false });
    } catch { throw stale(); }
    const sampledAtMs = Date.now();
    const current = entries.filter(({ group, item }) => !this.#held.has(group.key) &&
      Math.floor(group.latest) <= sampledAtMs && sampledAtMs < item.expiresAtMs);
    return { entries: current, sampledAtMs, availableBytes };
  }

  async listPartials() {
    const { entries, sampledAtMs, availableBytes } = await this.#inventory(true);
    const items = entries.map(({ item }) => item).sort((a, b) => b.lastWriteMs - a.lastWriteMs);
    return { items, sampledAtMs, availableBytes };
  }

  // A preview holds no lease. Submit reopens the inventory after metadata
  // lookup and pins this exact pair through both queues and the first open.
  async libraryEntry(id, claim = false) {
    const { entries } = await this.#inventory();
    const entry = entries.find(({ item }) => item.id === id);
    if (!entry?.choice) throw stale();
    const { group: { key, part, json }, item, choice } = entry;
    const slot = claim ? await this.reserve(key) : null;
    if (claim && !slot) throw stale();
    const owner = slot ? this.#held.get(key) : undefined;
    const check = handleStat => {
      try {
        this.#checkRoot(lstatSync(this.root), realpathSync(this.root));
        if (this.#held.get(key) !== owner || (!slot && this.#sweep) || Date.now() >= item.expiresAtMs ||
            !matches(lstatSync(json.path, { bigint: true }), json.stat) ||
            !matches(lstatSync(part.path, { bigint: true }), part.stat) ||
            (handleStat && !matches(handleStat, part.stat))) throw stale();
      } catch { throw stale(); }
    };
    if (slot) {
      slot.checkResume = check;
      slot.finishResume = success => {
        // A verified library hit can finish without opening the partial. Only
        // retire this exact pair while the operation still owns both files.
        try {
          if (success && slot.checkResume) this.#removeFiles(entry, () => this.#held.get(key) === owner, owner);
        } catch { /* A changed pair belongs to a later inventory. */ }
        finally { slot.release(); }
      };
    }
    return { item, choice, key, slot, check };
  }

  async removePartial(id, authorize) {
    if (typeof authorize !== 'function') throw ERRORS.FORBIDDEN();
    const { entries } = await this.#inventory();
    const entry = entries.find(({ item }) => item.id === id);
    if (!entry) throw stale();
    return this.#removeFiles(entry, authorize);
  }

  #removeFiles(entry, authorize, owner = undefined) {
    const { group: { key, part, json }, item } = entry;
    // Do not await between the final authorization, lease and version checks
    // and unlink. No other JS operation can begin a resume or a sweep here.
    // Delete the payload first. A failed second unlink leaves only small,
    // unusable metadata for normal orphan cleanup.
    for (const target of [part, json]) {
      const allowed = authorize();
      if (allowed?.then) {
        // An asynchronous check cannot protect a synchronous unlink.
        void Promise.resolve(allowed).catch(() => {});
        throw ERRORS.FORBIDDEN();
      }
      if (allowed === false) throw ERRORS.FORBIDDEN();
      try {
        this.#checkRoot(lstatSync(this.root), realpathSync(this.root));
        if (this.#held.get(key) !== owner || this.#sweep || !matches(lstatSync(json.path, { bigint: true }), json.stat)) throw stale();
        const payload = lstatSync(part.path, { bigint: true, throwIfNoEntry: false });
        if (target === part ? !matches(payload, part.stat) : payload !== undefined) throw stale();
        if (Date.now() >= item.expiresAtMs) throw stale();
        unlinkSync(target.path);
      } catch { throw stale(); }
    }
    return { removed: true };
  }
}
