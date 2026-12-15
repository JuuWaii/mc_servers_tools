import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { ApiError } from '../core/errors.js';
import { CORE_LIBRARY_OPERATION } from '../runtime/operations.js';
import { artifactPath } from './cache.mjs';
import { allowedHostsFor, SOURCE_CATALOG } from './catalog.mjs';
import { cacheKey, indexPath, readCoreLibraryEntry, verifyCoreFile } from './core-library.mjs';
import { DEFAULT_MAX_BYTES, validateUrl } from './http.mjs';

const sha = /^[a-f0-9]{64}$/;
const fields = ['key', 'source', 'gameVersion', 'build', 'fileName', 'sha256', 'size', 'downloadedAtMs'];
const positive = n => Number.isSafeInteger(n) && n > 0;
const sameRecord = (a, b) => fields.every(key => a[key] === b?.[key]);
const changed = () => new ApiError('CORE_LIBRARY_UNVERIFIED', '核心缓存或核验记录已变化。请联网从资源库重新下载核对。', { status: 409 });

// Derive the only acceptable public artifact, including the digest in its
// object path. Neither the library index nor blob meta.json is an authority.
function artifactFor(row) {
  const { source, gameVersion, build, key, fileName, size, sha256, digest } = row;
  if (!['mojang', 'paper', 'folia'].includes(source) || !positive(size) || size > DEFAULT_MAX_BYTES ||
      !sha.test(sha256) || !/^\d{1,4}\.\d{1,4}(?:\.\d{1,4})?$/.test(gameVersion)) return null;
  const vanilla = source === 'mojang';
  if (vanilla ? build !== gameVersion || !/^[a-f0-9]{40}$/.test(digest)
    : !/^[1-9]\d{0,9}$/.test(build) || digest !== sha256) return null;
  const name = vanilla ? 'minecraft-server-' + gameVersion + '.jar' : source + '-' + gameVersion + '-' + build + '.jar';
  const url = vanilla ? 'https://piston-data.mojang.com/v1/objects/' + digest + '/server.jar'
    : 'https://fill-data.papermc.io/v1/objects/' + digest + '/' + name;
  if (fileName !== name || row.url !== url || !validateUrl(url, allowedHostsFor([source])).ok) return null;
  const hashes = vanilla ? { sha1: digest } : { sha256: digest };
  const artifact = { source, url, fileName, size, hashes, license: SOURCE_CATALOG[source].license };
  return cacheKey(artifact) === key ? artifact : null;
}

// Replacement with even byte-identical content must not revive an old
// installation choice. Timestamps are read at filesystem precision.
function revision(path, immutable) {
  const st = lstatSync(path, { bigint: true });
  if (!st.isFile() || st.nlink !== 1n || (immutable && (st.mode & 0o222n)) || realpathSync(path) !== path) throw changed();
  return createHash('sha256').update([st.dev, st.ino, st.size, st.ctimeNs, st.mtimeNs, st.birthtimeNs].join(':')).digest('hex');
}

function revisions(root, row) {
  const file = artifactPath(root, row.sha256);
  return { file, blobRevision: revision(file, true), indexRevision: revision(indexPath(root, row.key), false) };
}

function requireCurrent(root, row) {
  const current = revisions(root, row);
  if (current.blobRevision !== row.blobRevision || current.indexRevision !== row.indexRevision) throw changed();
  return current.file;
}

export async function certifyLibraryEntry(db, dataDir, operationId, plan, javaMajor, record, signal) {
  const { artifact } = plan;
  const digest = artifact.hashes?.[plan.source === 'mojang' ? 'sha1' : 'sha256'];
  const candidate = { ...record, digest, url: artifact.url };
  const official = artifactFor(candidate);
  // Other official layouts remain usable through their original online path.
  if (!official || artifact.size !== record.size || cacheKey(artifact) !== plan.key) return;
  const root = join(realpathSync(dataDir), 'cache', 'artifacts');
  const pinned = { ...candidate, ...revisions(root, record) };
  if (!sameRecord(record, await readCoreLibraryEntry(root, record.key))) throw changed();
  try {
    await verifyCoreFile(pinned.file, record.sha256, record.size, official.hashes, signal);
    requireCurrent(root, pinned);
  } catch {
    signal.throwIfAborted();
    throw changed();
  }
  // Publishing a new index already invalidated the previous revision. This
  // receipt remains unusable until its operation durably reaches 'succeeded'.
  db.prepare(`INSERT INTO core_library_receipt
    (cache_key,operation_id,source,game_version,build,file_name,artifact_url,official_digest,
     size,sha256,java_major,downloaded_at_ms,verified_at_ms,index_revision,blob_revision)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(cache_key) DO UPDATE SET operation_id=excluded.operation_id,source=excluded.source,
      game_version=excluded.game_version,build=excluded.build,file_name=excluded.file_name,
      artifact_url=excluded.artifact_url,official_digest=excluded.official_digest,size=excluded.size,
      sha256=excluded.sha256,java_major=excluded.java_major,downloaded_at_ms=excluded.downloaded_at_ms,
      verified_at_ms=max(verified_at_ms+1,excluded.verified_at_ms),index_revision=excluded.index_revision,
      blob_revision=excluded.blob_revision`).run(record.key, operationId, record.source, record.gameVersion,
    record.build, record.fileName, artifact.url, digest, record.size, record.sha256,
    positive(javaMajor) && javaMajor <= 255 ? javaMajor : null, record.downloadedAtMs, Date.now(),
    pinned.indexRevision, pinned.blobRevision);
}

export function offlineAvailable(services) {
  const db = services.instances?.db;
  return Boolean(db && services.operations?.db === db && services.operations.runs instanceof Map &&
    services.coreReceipts?.db === db && services.instanceLocks?.db === db && services.instanceLocks.inspect &&
    services.coreReceipts.commitCoreInstall && services.instanceService?.getOrThrow &&
    services.instanceLocks?.withLock && !services.isClosing?.() && !services.operations.closing &&
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='core_library_receipt'").get());
}

export function libraryProofs(db, dataDir) {
  const root = join(realpathSync(dataDir), 'cache', 'artifacts');
  const lookup = db.prepare(`SELECT r.cache_key AS key,r.source,r.game_version AS gameVersion,r.build,
    r.file_name AS fileName,r.size,r.sha256,r.downloaded_at_ms AS downloadedAtMs,
    r.verified_at_ms AS verifiedAtMs,r.official_digest AS digest,r.artifact_url AS url,r.java_major AS javaMajor,
    r.index_revision AS indexRevision,r.blob_revision AS blobRevision,r.operation_id AS operationId
    FROM core_library_receipt r JOIN operation o ON o.id=r.operation_id
    WHERE r.cache_key=? AND o.kind=? AND o.instance_id IS NULL AND o.state='succeeded'
      AND json_extract(o.result_json,'$.sha256')=r.sha256`);
  function read(key) {
    try {
      const row = lookup.get(key, CORE_LIBRARY_OPERATION);
      const artifact = row && artifactFor(row);
      if (artifact && positive(row.verifiedAtMs) && positive(row.downloadedAtMs)) {
        return { row, artifact, file: requireCurrent(root, row) };
      }
    } catch { /* A missing or changed entry has no offline authority. */ }
    return null;
  }
  return {
    annotate(items) {
      for (const item of items) {
        const proof = item.available && read(item.key);
        if (proof && sameRecord(item, proof.row)) item.offlineVerifiedAtMs = proof.row.verifiedAtMs;
      }
    },
    require(key, { expectedSha256, verifiedAtMs }) {
      const proof = read(key);
      if (!proof) throw changed();
      if (proof.row.sha256 !== expectedSha256 || proof.row.verifiedAtMs !== verifiedAtMs) {
        throw new ApiError('CORE_LIBRARY_SELECTION_CHANGED', '选中的核心或核验时间已变化，请刷新后重新选择。', { status: 412 });
      }
      return proof;
    },
  };
}
