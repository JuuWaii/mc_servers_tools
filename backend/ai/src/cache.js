/**
 * Content-addressed translation cache (R7).
 * Key = sha256(source) + targetLang + provider + model + glossaryVersion + tokenPolicyVersion.
 * Entries store the post-validation translation and its hash; corrupted entries are discarded.
 */
import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, readdirSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

export function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

export function cacheKey({ source, targetLang, provider = '', model = '', glossaryVersion = 1, tokenPolicyVersion = 1 }) {
  const material = [sha256(source), targetLang, provider, model, String(glossaryVersion), String(tokenPolicyVersion)].join('\u0000');
  return sha256(material);
}

export function createCache(dir) {
  const entries = new Map();
  mkdirSync(dir, { recursive: true });

  const fileFor = (key) => join(dir, `${key}.json`);

  function load(key) {
    if (entries.has(key)) return entries.get(key);
    try {
      const raw = JSON.parse(readFileSync(fileFor(key), 'utf8'));
      if (!raw || raw.key !== key || typeof raw.text !== 'string' || raw.hash !== sha256(raw.text)) {
        return undefined;
      }
      entries.set(key, raw);
      return raw;
    } catch {
      return undefined;
    }
  }

  return {
    get(key) {
      return load(key);
    },
    put(key, text, meta = {}) {
      const entry = { key, text, hash: sha256(text), meta, createdAtMs: Date.now() };
      const dirPath = join(dir);
      const tmp = `${fileFor(key)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
      const fd = openSync(tmp, 'wx', 0o600);
      try { writeSync(fd, JSON.stringify(entry)); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(tmp, fileFor(key));
      try { const dfd = openSync(dirPath, 'r'); try { fsyncSync(dfd); } finally { closeSync(dfd); } } catch { /* dir fsync best effort */ }
      entries.set(key, entry);
      return entry;
    },
    stats() {
      let bytes = 0;
      let items = 0;
      try {
        for (const name of readdirSync(dir)) {
          if (!name.endsWith('.json')) continue;
          try {
            const size = statSync(join(dir, name)).size;
            bytes += size;
            items++;
          } catch { /* ignore */ }
        }
      } catch { /* empty dir */ }
      return { items, bytes, dir };
    },
    /** Evict oldest files until the directory is at or below maxBytes. */
    evict(maxBytes) {
      const files = [];
      try {
        for (const name of readdirSync(dir)) {
          if (!name.endsWith('.json')) continue;
          const full = join(dir, name);
          try {
            files.push({ full, mtime: statSync(full).mtimeMs, size: statSync(full).size });
          } catch { /* ignore */ }
        }
      } catch { return { removed: 0 } }
      let total = files.reduce((n, f) => n + f.size, 0);
      let removed = 0;
      files.sort((a, b) => a.mtime - b.mtime);
      for (const f of files) {
        if (total <= maxBytes) break;
        try {
          unlinkSync(f.full);
          total -= f.size;
          removed++;
        } catch { /* ignore */ }
      }
      return { removed, bytes: total };
    },
  };
}

/** Bounded process-local cache for consented file plans. Entries are never written to disk. */
export function createMemoryTranslationCache() {
  const maxEntries = 256;
  const maxBytes = 2 * 1024 * 1024;
  const ttlMs = 600000;
  const entries = new Map();
  let used = 0;
  function remove(key) {
    const entry = entries.get(key);
    if (!entry) return;
    used -= entry.bytes;
    entries.delete(key);
  }
  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= Date.now()) {
        remove(key);
        return undefined;
      }
      entries.delete(key);
      entries.set(key, entry);
      return { text: entry.text };
    },
    put(key, text) {
      const bytes = Buffer.byteLength(text, 'utf8');
      if (bytes > maxBytes) return;
      remove(key);
      while (entries.size >= maxEntries || used + bytes > maxBytes) {
        remove(entries.keys().next().value);
      }
      entries.set(key, { text, bytes, expiresAt: Date.now() + ttlMs });
      used += bytes;
    },
  };
}
