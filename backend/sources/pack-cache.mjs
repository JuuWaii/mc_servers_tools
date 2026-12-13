import { createHash, randomBytes } from 'node:crypto';
import { constants as C, lstatSync, mkdirSync, realpathSync, renameSync, unlinkSync } from 'node:fs';
import { lstat, open, opendir, statfs } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { ApiError, ERRORS } from '../core/errors.js';
import { downloadVerified, throwIfSourceAborted } from './http.mjs';
import { smallFileUrl } from './loader-connections.mjs';
import { MIN_RANGE_BYTES } from './transfer-checkpoint.mjs';
import { safePart } from './transfer-store.mjs';

const limits = { limitBytes: 1024 ** 3, limitFiles: 1024, retentionHours: 168 };
const ttl = limits.retentionHours * 3600_000;
const managed = /^[a-f0-9]{64}\.bin$/;
const pending = /^\.incoming-[a-f0-9]{32}$/;
const big = { bigint: true };
const stat = path => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const inode = st => [st.dev, st.ino, st.birthtimeNs].join(':');
const version = st => [inode(st), st.size, st.ctimeNs, st.mtimeNs, st.mode, st.nlink, st.uid].join(':');
const unchanged = (a, b) => a && b && version(a) === version(b);
const privateDir = st => st?.isDirectory() && Number(st.uid) === process.getuid() && (Number(st.mode) & 0o777) === 0o700;
const reusable = (st, now) => st.size > 0n && st.size < BigInt(MIN_RANGE_BYTES) &&
  Number(st.mtimeMs) <= now && now - Number(st.mtimeMs) < ttl;
const corrupt = Symbol('corrupt');
function check(ok) { if (!ok) throw new Error('pack cache unavailable'); }
function authorized(authorize) {
  const allowed = authorize();
  if (allowed?.then) {
    void Promise.resolve(allowed).catch(() => {});
    throw ERRORS.FORBIDDEN();
  }
  if (allowed === false) throw ERRORS.FORBIDDEN();
}

function identity(file) {
  const url = smallFileUrl(file);
  if (!url || typeof file.sha1 !== 'string' || !/^[a-f0-9]{40}$/i.test(file.sha1)) return null;
  const expected = { sha512: file.sha512.toLowerCase(), sha1: file.sha1.toLowerCase() };
  for (const [algorithm, value] of Object.entries(file.packHashes ?? {})) {
    if (algorithm === 'sha1' || algorithm === 'sha512') continue;
    if (typeof value !== 'string' || !(algorithm === 'sha256' ? /^[a-f0-9]{64}$/i.test(value)
      : algorithm === 'md5' && /^[a-f0-9]{32}$/i.test(value))) return null;
    expected[algorithm] = value.toLowerCase();
  }
  const key = createHash('sha256').update(JSON.stringify([url, file.size, expected.sha512, expected.sha1])).digest('hex');
  return { name: key + '.bin', url, size: file.size, expected };
}

// Keep both directions' temporaries in the cache. Even failed cleanup must
// never introduce an unverified file into a publishable instance tree. A hit
// moves a new, independently verified inode into staging (EXDEV => miss).
async function copyVerified({ source, initial, dest, item, scratch, guard, checkDirs }) {
  const tmp = join(scratch, '.incoming-' + randomBytes(16).toString('hex'));
  let input, output, created;
  try {
    guard();
    checkDirs();
    input = await open(source, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
    const before = await input.stat(big);
    check(unchanged(before, initial) && before.isFile() && before.nlink === 1n);
    if (Number(before.size) !== item.size) throw corrupt;
    guard();
    checkDirs();
    output = await open(tmp, C.O_RDWR | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
    created = await output.stat(big);
    check(safePart(created));
    const buffer = Buffer.allocUnsafe(Math.min(128 * 1024, item.size));
    for (let offset = 0; offset < item.size;) {
      guard();
      const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, item.size - offset), offset);
      check(bytesRead > 0);
      guard();
      await output.writeFile(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    guard();
    await output.sync();
    const copied = await output.stat(big);
    check(copied.size === before.size && inode(copied) === inode(created) && copied.nlink === 1n);
    const hashes = Object.keys(item.expected).map(key => [key, createHash(key)]);
    for (let offset = 0; offset < item.size;) {
      guard();
      const { bytesRead } = await output.read(buffer, 0, Math.min(buffer.length, item.size - offset), offset);
      check(bytesRead > 0);
      for (const [, hash] of hashes) hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (hashes.some(([key, hash]) => hash.digest('hex') !== item.expected[key])) throw corrupt;
    await input.close();
    await output.close();
    input = output = null;
    guard();
    checkDirs();
    check(unchanged(stat(source), before) && unchanged(stat(tmp), copied) && !stat(dest));
    renameSync(tmp, dest);
    created = null;
  } finally {
    await input?.close().catch(() => {});
    await output?.close().catch(() => {});
    if (created) {
      checkDirs();
      const current = stat(tmp);
      if (current?.isFile() && current.nlink === 1n && inode(current) === inode(created)) unlinkSync(tmp);
    }
  }
}

// Only local cache I/O is serialized. Never hold this queue over DNS, a GET,
// a retry delay, a paused worker or an instance reservation. The bounded index
// is rebuilt on directory changes, startup or an explicit management request.
export class PackCache {
  #store;
  #dirId;
  #stamp;
  #entries = new Map();
  #tail = Promise.resolve();
  #changing = false;
  #epoch = 0;
  enabled = false;

  constructor(store) { this.#store = store; }
  get root() { return join(this.#store.resolved, 'pack-cache-v1'); }

  #run(fn) {
    const result = this.#tail.then(fn);
    this.#tail = result.then(() => {}, () => {});
    return result;
  }

  #directory(create = false) {
    const parent = this.#store.resolved;
    const owner = lstatSync(parent);
    check(privateDir(owner) && owner.dev === this.#store.dev && owner.ino === this.#store.ino &&
      realpathSync(parent) === parent && realpathSync(this.#store.root) === parent);
    let dir = stat(this.root);
    if (!dir && !this.#dirId) {
      if (!create) return null;
      mkdirSync(this.root, { mode: 0o700 });
      dir = stat(this.root);
    }
    check(privateDir(dir) && realpathSync(this.root) === this.root);
    this.#dirId ??= inode(dir);
    check(inode(dir) === this.#dirId);
    return dir;
  }

  #remove(name, info, guard) {
    guard();
    this.#directory();
    const path = join(this.root, name);
    check((managed.test(name) || pending.test(name)) && safePart(info) && unchanged(info, stat(path)));
    unlinkSync(path);
    this.#entries.delete(name);
  }

  async #load(guard, { create = false, refresh = false } = {}) {
    guard();
    const dir = this.#directory(create);
    if (!dir) return;
    if (!refresh && version(dir) === this.#stamp) return;
    const entries = [];
    let seen = 0;
    for await (const entry of await opendir(this.root)) {
      check(++seen <= 4096);
      if (seen % 64 === 0) guard();
      if (!managed.test(entry.name) && !pending.test(entry.name)) continue;
      const info = await lstat(join(this.root, entry.name), big);
      if (safePart(info)) entries.push([entry.name, info]);
    }
    guard();
    check(unchanged(dir, this.#directory()));
    const now = Date.now();
    const rank = ([name, info]) => pending.test(name) || !reusable(info, now) ? -1 : Number(info.mtimeMs);
    entries.sort((a, b) => rank(a) - rank(b));
    this.#entries = new Map(entries);
    this.#stamp = version(dir);
  }

  #stats(available = true) {
    let files = 0, bytes = 0;
    if (available) for (const [name, info] of this.#entries) {
      if (!managed.test(name)) continue;
      files++;
      bytes += Number(info.size);
    }
    return { enabled: this.enabled, available, bytes, files, ...limits };
  }

  async #trim(guard, incoming = 0, clear = false) {
    let { files, bytes } = this.#stats();
    let removed = 0;
    for (const [name, info] of this.#entries) {
      const temp = pending.test(name);
      if (!clear && !temp && reusable(info, Date.now()) &&
          files + Number(incoming > 0) <= limits.limitFiles && bytes + incoming <= limits.limitBytes) break;
      this.#remove(name, info, guard);
      if (!temp) { files--; bytes -= Number(info.size); }
      if (++removed % 16 === 0) await new Promise(resolve => setImmediate(resolve));
    }
    if (removed) this.#stamp = version(this.#directory());
  }

  async #report(guard) {
    try {
      await this.#load(guard, { refresh: true });
      if (this.enabled) await this.#trim(guard);
      return this.#stats();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      return this.#stats(false);
    }
  }

  async restore() {
    this.enabled = true;
    await this.status(() => true);
  }

  status(authorize) {
    return this.#run(() => this.#report(() => authorized(authorize)));
  }

  async #change(authorize, action) {
    authorized(authorize);
    if (this.#changing) throw ERRORS.CONFLICT('正在更改整合包缓存，请稍后重试。');
    this.#changing = true;
    ++this.#epoch;
    try { return await this.#run(() => action(() => authorized(authorize))); }
    finally { this.#changing = false; }
  }

  configure(enabled, authorize, save) {
    return this.#change(authorize, async guard => {
      if (enabled) await this.#load(guard, { create: true, refresh: true });
      guard();
      await save(guard);
      this.enabled = enabled;
      return this.#report(guard);
    });
  }

  clear(authorize) {
    return this.#change(authorize, async guard => {
      await this.#load(guard, { refresh: true });
      await this.#trim(guard, 0, true);
      return this.#stats();
    });
  }

  async #copy(item, staging, dest, guard, toCache, diskRequired) {
    const name = item.name;
    await this.#load(guard, { create: true });
    await this.#trim(guard);
    const path = join(this.root, name);
    // Editing an existing file does not necessarily update directory mtime.
    // Re-index that exceptional case before deciding to reuse or replace it.
    if (this.#entries.has(name) && !unchanged(this.#entries.get(name), stat(path))) {
      await this.#load(guard, { refresh: true });
      await this.#trim(guard);
    }
    const cached = this.#entries.get(name);
    if (toCache ? cached : !cached) return false;
    const parent = dirname(dest);
    const root = join(dirname(this.#store.resolved), 'instances', '.staging', basename(staging));
    const target = join(root, relative(staging, parent));
    check((target === root || target.startsWith(root + '/')) && realpathSync(staging) === root);
    const parentId = inode(lstatSync(parent, big));
    const checkDirs = () => {
      this.#directory();
      check(realpathSync(parent) === target && inode(lstatSync(parent, big)) === parentId);
    };
    guard();
    checkDirs();
    if (toCache) {
      if (stat(path)) return false;
      const disk = await statfs(this.root);
      if (disk.bavail * disk.bsize < diskRequired + item.size + 256 * 1024 ** 2) return false;
      await this.#trim(guard, item.size);
    } else if (!unchanged(cached, stat(path)) || !reusable(cached, Date.now())) {
      this.#stamp = undefined;
      return false;
    }
    try {
      await copyVerified({ item, guard, checkDirs, scratch: this.root, initial: toCache ? stat(dest) : cached,
        source: toCache ? dest : path, dest: toCache ? path : dest });
    } catch (error) {
      if (!toCache && error === corrupt) this.#remove(name, cached, guard);
      throw error;
    }
    if (toCache) {
      checkDirs();
      const info = stat(path);
      check(safePart(info) && Number(info.size) === item.size);
      this.#entries.set(name, info);
    }
    // Publication already succeeded. A subsequent directory change must not
    // turn a hit into a second download or count transferred bytes twice.
    try { this.#stamp = version(this.#directory()); }
    catch { this.#stamp = undefined; }
    return true;
  }

  // Inject only for a selected, confirmed, single-stream pack file. A stale
  // ticket cannot refill after clear/disable, even across a subsequent enable.
  wrap(file, task, staging, diskRequired = 0, download = downloadVerified) {
    if (!this.enabled || this.#changing || task.op.kind !== 'import.commit') return;
    const item = identity(file);
    if (!item) return;
    const epoch = this.#epoch;
    return async (url, options) => {
      const { signal, dest } = options;
      const allowed = () => this.enabled && !this.#changing && epoch === this.#epoch &&
        !task.center.closing && !task.pause && !signal.aborted && !task.signal.aborted;
      if (!allowed() || item.url !== url || item.size !== options.size ||
          !options.allowedHosts?.includes('cdn.modrinth.com') ||
          options.hashes?.sha512?.toLowerCase() !== item.expected.sha512 ||
          options.hashes?.sha1?.toLowerCase() !== item.expected.sha1) return download(url, options);
      const copy = async toCache => {
        task.cacheIO = true;
        try {
          return await this.#run(() => this.#copy(item, staging, dest, () => check(allowed()), toCache, diskRequired));
        } catch {
          // A failure of this optional store can never change the network
          // verification contract, nor turn an accepted download into failure.
          return false;
        } finally { task.cacheIO = false; }
      };
      if (!options.resumeFrom && await copy(false)) return { size: item.size, reused: true };
      throwIfSourceAborted(signal);
      const result = await download(url, options);
      if (allowed() && !result.resumedFrom && result.size === item.size && result.finalUrl === url &&
          result.chain?.length === 1 && result.chain[0] === url &&
          Object.entries(item.expected).every(([key, value]) => result.hashes?.[key] === value)) {
        await copy(true);
      }
      // Pause cancels only the cache copy, cancellation owns the whole import.
      throwIfSourceAborted(task.signal);
      return result;
    };
  }
}
