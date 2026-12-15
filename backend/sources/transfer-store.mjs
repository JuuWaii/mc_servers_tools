import { constants as C, lstatSync, realpathSync, renameSync, unlinkSync } from 'node:fs';
import { open, lstat, mkdir, readdir, rename, unlink, realpath } from 'node:fs/promises';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { availableRangeBytes } from './range-space.mjs';
import { ApiError, ERRORS } from '../core/errors.js';
import { SourcePolicyError } from './http.mjs';
import { checkpointBytes, checkpointDetails } from './transfer-checkpoint.mjs';

const TTL = 24 * 3600_000;
const EXTENDED_TTL = 7 * TTL;
const QUOTA = 1024 ** 3;
const MAX_JSON = 4096;
const FILE = /^([a-f0-9]{64})\.(part|json)$/;
const TEMP = /^\.write-[a-f0-9-]{36}$/;
const invalid = () => new SourcePolicyError('PARTIAL_INVALID', '下载暂存文件不安全，请检查数据目录。');
const stale = () => ERRORS.CONFLICT('断点已更新、正在使用或已清理，请刷新后再试。');
const full = () => ERRORS.CONFLICT('断点保留空间不足，请清理其他断点后重试。');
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

const millis = ns => Number(ns / 1_000_000n);

// A replacement sidecar stores only the original progress timestamp. Its
// publication must have been possible within the first day. Never trust an
// absolute expiry or refresh the age from the replacement's own mtime.
function lifetime(saved, info) {
  const extended = Object.hasOwn(saved, 'retainedFromNs');
  let origin = info.mtimeNs;
  if (extended) {
    if (typeof saved.retainedFromNs !== 'string' || !/^[1-9]\d{0,18}$/.test(saved.retainedFromNs)) return null;
    origin = BigInt(saved.retainedFromNs);
    if (origin > info.mtimeNs || millis(info.mtimeNs) >= millis(origin) + TTL) return null;
  }
  const lastWriteMs = millis(origin);
  if (lastWriteMs <= 0) return null;
  return { lastWriteMs, expiresAtMs: lastWriteMs + (extended ? EXTENDED_TTL : TTL), ...(extended && { extended }) };
}

function storedBytes(saved, length) {
  const bytes = checkpointBytes(saved, length, saved?.size);
  if (!bytes || saved.size > QUOTA ||
      Object.keys(saved).some(k => !['size', 'parts', 'tag', 'kind', 'label', 'library', 'retainedFromNs'].includes(k)) ||
      saved.parts.some(p => Object.keys(p).some(k => !['start', 'next', 'end'].includes(k)))) return 0;
  return bytes;
}

const privateFile = stat => safePart(stat) && (stat.mode & 0o7777n) === 0o600n;

function reauthorize(authorize) {
  const allowed = authorize();
  if (allowed?.then) {
    // An asynchronous check cannot protect a synchronous publish or unlink.
    void Promise.resolve(allowed).catch(() => {});
    throw ERRORS.FORBIDDEN();
  }
  if (allowed === false) throw ERRORS.FORBIDDEN();
}

async function readPrivateJson(path, expected) {
  const file = await open(path, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK).catch(missing);
  if (!file) return null;
  try {
    const info = await file.stat({ bigint: true });
    if (!safePart(info) || info.size > BigInt(MAX_JSON) || (expected && !matches(info, expected))) throw invalid();
    const buf = Buffer.alloc(MAX_JSON + 1);
    const { bytesRead } = await file.read(buf, 0, buf.length, 0);
    if (bytesRead !== Number(info.size) || !matches(await file.stat({ bigint: true }), info)) throw invalid();
    try { return JSON.parse(buf.toString('utf8', 0, bytesRead)); } catch { return null; }
  } finally { await file.close(); }
}

export class TransferStore {
  #held = new Map();
  #secret = randomBytes(32);
  #sweep;
  #extensionGrowth = 0;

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
        await validate();
        const metadata = join(this.root, name);
        const info = await lstat(metadata, { bigint: true }).catch(missing);
        if (!info || Date.now() >= millis(info.mtimeNs) + EXTENDED_TTL) return null;
        const saved = await readPrivateJson(metadata, info);
        const age = saved && lifetime(saved, info);
        if (!age || Date.now() >= age.expiresAtMs) return null;
        if (age.extended) {
          const part = await lstat(path, { bigint: true }).catch(missing);
          if (!part || !privateFile(part) || !privateFile(info) || millis(info.mtimeNs) > Date.now() ||
              !storedBytes(saved, Number(part.size))) return null;
        }
        assertOwner();
        return saved;
      },
      checkpoint: value => this.write(name, value, assertOwner),
      // Confirm just this leased pair, without enumerating or sweeping other
      // downloads. A sparse file's length, or a previous sidecar, is not proof.
      confirmCheckpoint: async (value, file) => {
        await this.ready({ create: false });
        assertOwner();
        const metadata = join(this.root, name);
        const info = await lstat(metadata, { bigint: true });
        if (!privateFile(info)) return null;
        const saved = await readPrivateJson(metadata, info);
        const age = saved && lifetime(saved, info);
        if (!age || Date.now() >= age.expiresAtMs || JSON.stringify(saved) !== JSON.stringify(value)) return null;
        const part = await file.stat({ bigint: true });
        if ((part.mode & 0o7777n) !== 0o600n || value.size > QUOTA || part.size + info.size > BigInt(QUOTA) ||
            !matches(await lstat(path, { bigint: true }), part)) return null;
        assertOwner();
        const bytes = checkpointBytes(saved, Number(part.size), value.size);
        return bytes ? { bytes, expiresAtMs: age.expiresAtMs } : null;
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
    let totalSize = 0;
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
      const group = groups.get(key) ?? { key, files: [], latest: 0n, size: 0 };
      group.files.push(path);
      group[extension] = { path, stat };
      if (stat.mtimeNs > group.latest) group.latest = stat.mtimeNs;
      group.size += Number(stat.size);
      totalSize += Number(stat.size);
      groups.set(key, group);
    }
    // Under both quotas the normal sweep needs no extra I/O for recent
    // pairs: even an unextended checkpoint is still fresh. When ordering
    // matters, rank by the original progress, never the extension write.
    const underQuota = groups.size <= 32 && totalSize <= QUOTA;
    for (const group of groups.values()) {
      const { part, json } = group;
      if (!part || !json || !privateFile(part.stat) || !privateFile(json.stat) ||
          json.stat.size > BigInt(MAX_JSON) || this.#held.has(group.key)) continue;
      const elapsed = Date.now() - millis(json.stat.mtimeNs);
      if (elapsed >= EXTENDED_TTL || (prune && underQuota && elapsed < TTL)) continue;
      let saved;
      try { saved = await readPrivateJson(json.path, json.stat); }
      catch {
        // A transient read failure cannot establish that a pair has expired.
        if (prune) groups.delete(group.key);
        continue;
      }
      group.bytes = storedBytes(saved, Number(part.stat.size));
      if (!group.bytes) continue;
      const age = lifetime(saved, json.stat);
      if (!age) continue;
      if (age.extended) {
        const original = BigInt(saved.retainedFromNs);
        group.latest = part.stat.mtimeNs > original ? part.stat.mtimeNs : original;
      }
      if (!prune) group.saved = saved;
      group.age = age;
    }
    const kept = [];
    let bytes = 0;
    for (const group of [...groups.values()].sort((a, b) => Number(b.latest - a.latest))) {
      if (this.#held.has(group.key)) continue;
      const expiresAtMs = group.age?.extended ? group.age.expiresAtMs : millis(group.latest) + TTL;
      if (group.files.length < 2 || Date.now() >= expiresAtMs || kept.length >= 32 || bytes + group.size > QUOTA) {
        if (prune) {
          this.#checkRoot(lstatSync(this.root), realpathSync(this.root));
          await Promise.all(group.files.map(remove));
        }
      } else {
        kept.push(group);
        bytes += group.size;
      }
    }
    return kept;
  }

  async #inventory(sampleSpace = false) {
    let availableBytes;
    let retainedBytes = 0;
    const entries = [];
    try {
      if (this.#sweep) await this.#sweep;
      await this.ready({ create: false });
      for (const group of await this.#retained(false)) {
        const { key, part, json, saved, age, bytes } = group;
        retainedBytes += group.size;
        if (this.#held.has(key) || !age || millis(json.stat.mtimeNs) > Date.now()) continue;
        const id = createHmac('sha256', this.#secret)
          .update(JSON.stringify([key, version(json.stat), version(part.stat), saved])).digest('hex');
        const { choice, description } = checkpointDetails(key, saved);
        const item = { id, ...description, bytes, total: saved.size, ...age };
        entries.push({ group, item, choice });
      }
      if (sampleSpace) availableBytes = await availableRangeBytes(this.resolved, this.dev);
      await this.ready({ create: false });
    } catch { throw stale(); }
    const sampledAtMs = Date.now();
    const current = entries.filter(({ group, item }) => !this.#held.has(group.key) &&
      millis(group.latest) <= sampledAtMs && sampledAtMs < item.expiresAtMs);
    return { entries: current, sampledAtMs, availableBytes, retainedBytes };
  }

  async listPartials() {
    const { entries, sampledAtMs, availableBytes } = await this.#inventory(true);
    const items = entries.map(({ item }) => item).sort((a, b) => b.lastWriteMs - a.lastWriteMs);
    return { items, sampledAtMs, availableBytes };
  }

  #checkPair({ group: { key, part, json }, item }, owner, handleStat) {
    try {
      this.#checkRoot(lstatSync(this.root), realpathSync(this.root));
      if (this.#held.get(key) !== owner || (!owner && this.#sweep) || Date.now() >= item.expiresAtMs ||
          !matches(lstatSync(json.path, { bigint: true }), json.stat) ||
          !matches(lstatSync(part.path, { bigint: true }), part.stat) ||
          (handleStat && !matches(handleStat, part.stat))) throw stale();
    } catch { throw stale(); }
  }

  async extendPartial(id, authorize) {
    if (typeof authorize !== 'function') throw ERRORS.FORBIDDEN();
    const before = this.#extensionGrowth;
    const { entries, retainedBytes } = await this.#inventory();
    const entry = entries.find(({ item }) => item.id === id);
    if (!entry || entry.item.extended) throw stale();
    const { group: { json, saved }, item, choice } = entry;
    // Legacy records may have no description. Never republish an untrusted
    // display name, unknown kind or an invalid library hint.
    if (('kind' in saved && !item.kind) || ('label' in saved && saved.label !== item.label) ||
        ('library' in saved && !choice)) throw stale();
    const value = { ...saved, retainedFromNs: String(json.stat.mtimeNs) };
    const data = Buffer.from(JSON.stringify(value));
    const growth = Math.max(0, data.length - Number(json.stat.size));
    if (data.length > MAX_JSON) throw stale();
    if (retainedBytes + growth > QUOTA) throw full();
    const tmp = join(this.resolved, '.write-' + randomUUID());
    let staged;
    try {
      this.#checkPair(entry);
      const file = await open(tmp, 'wx', 0o600);
      try {
        staged = await file.stat({ bigint: true });
        await file.writeFile(data);
        await file.sync();
        staged = await file.stat({ bigint: true });
      } finally { await file.close(); }
      const age = lifetime(value, staged);
      if (!age || (staged.mode & 0o7777n) !== 0o600n ||
          JSON.stringify(await readPrivateJson(tmp, staged)) !== data.toString()) throw stale();

      // Do not reserve the download slot while syncing a small sidecar.
      // Any new lease, sweep or replacement wins before this atomic rename.
      reauthorize(authorize);
      this.#checkPair(entry);
      // Concurrent extensions of other records may have used the last few
      // bytes of the quota while the directory was read or the file synced.
      if (retainedBytes + growth + (this.#extensionGrowth - before) > QUOTA) throw full();
      if (millis(staged.mtimeNs) > Date.now() || !matches(lstatSync(tmp, { bigint: true }), staged)) throw stale();
      renameSync(tmp, json.path);
      this.#extensionGrowth += growth;
      return { extended: true, expiresAtMs: age.expiresAtMs };
    } catch (error) {
      if (staged) {
        try {
          this.#checkRoot(lstatSync(this.root), realpathSync(this.root));
          const current = lstatSync(tmp, { bigint: true });
          if (current.ino === staged.ino && current.dev === staged.dev) unlinkSync(tmp);
        } catch { /* Leave unidentifiable temporary files to normal cleanup. */ }
      }
      if (error instanceof ApiError) throw error;
      throw stale();
    }
  }

  // A preview holds no lease. Submit reopens the inventory after metadata
  // lookup and pins this exact pair through both queues and the first open.
  async libraryEntry(id, claim = false) {
    const { entries } = await this.#inventory();
    const entry = entries.find(({ item }) => item.id === id);
    if (!entry?.choice) throw stale();
    const { group: { key }, item, choice } = entry;
    const slot = claim ? await this.reserve(key) : null;
    if (claim && !slot) throw stale();
    const owner = slot ? this.#held.get(key) : undefined;
    const check = handleStat => this.#checkPair(entry, owner, handleStat);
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
      reauthorize(authorize);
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
