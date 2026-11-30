// 存储注册表接口 + 内存实现（测试用）。
// 生产实现由 runtime 的 backend/db 提供（迁移归它，见 docs/STORAGE.md §3.1）；
// storage 不建库、不跑迁移、不直接持有 SQLite 连接。
import { STORAGE_ERRORS } from './errors.js';

export class StorageRepository {
  /* eslint-disable no-unused-vars */
  upsertWorld(world) { throw new Error('not implemented'); }
  getWorld(instanceId, worldId) { throw new Error('not implemented'); }
  listWorlds(instanceId) { throw new Error('not implemented'); }
  insertSnapshot(snapshot) { throw new Error('not implemented'); }
  updateSnapshot(instanceId, snapshotId, patch) { throw new Error('not implemented'); }
  casSnapshotState(instanceId, snapshotId, expectedState, patch) { throw new Error('not implemented'); }
  getSnapshot(instanceId, snapshotId) { throw new Error('not implemented'); }
  listSnapshots(instanceId, query) { throw new Error('not implemented'); }
  insertRestoreJob(job) { throw new Error('not implemented'); }
  updateRestoreJob(instanceId, jobId, patch) { throw new Error('not implemented'); }
  getRestoreJob(instanceId, jobId) { throw new Error('not implemented'); }
  listRestoreJobs(instanceId, query) { throw new Error('not implemented'); }
  /* eslint-enable no-unused-vars */
}

export function encodeCursor({ createdAtMs, id }) {
  return Buffer.from(JSON.stringify({ c: createdAtMs, i: id }), 'utf8').toString('base64url');
}

export function decodeCursor(cursor) {
  try {
    const obj = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    if (!Number.isFinite(obj.c) || typeof obj.i !== 'string') return null;
    return { createdAtMs: obj.c, id: obj.i };
  } catch {
    return null;
  }
}

function pageByCursor(rows, { cursor = null, limit = 20 } = {}) {
  // 约定排序：createdAtMs DESC, id DESC（与 SQL 实现一致）
  const sorted = [...rows].sort((a, b) => b.createdAtMs - a.createdAtMs || (a.id < b.id ? 1 : -1));
  let items = sorted;
  if (cursor) {
    const decoded = decodeCursor(cursor);
    if (!decoded) throw STORAGE_ERRORS.CONFIG_INVALID('分页 cursor 不合法');
    items = sorted.filter((r) => r.createdAtMs < decoded.createdAtMs || (r.createdAtMs === decoded.createdAtMs && r.id < decoded.id));
  }
  const pageSize = Math.max(1, Math.min(200, Number(limit) || 20));
  const page = items.slice(0, pageSize);
  const last = page.at(-1);
  return { items: page, nextCursor: last ? encodeCursor({ createdAtMs: last.createdAtMs, id: last.id }) : null };
}

/** 内存仓库：实现契约供单测/集成测试；生产替换为 SQLite 仓储。 */
export class InMemoryStorageRepository extends StorageRepository {
  constructor() {
    super();
    this.worlds = new Map(); // id -> world
    this.snapshots = new Map(); // id -> snapshot
    this.restoreJobs = new Map(); // id -> job
  }
  upsertWorld(world) {
    const existing = [...this.worlds.values()].find((w) => w.instanceId === world.instanceId && w.relPath === world.relPath);
    const row = { ...(existing ?? {}), ...world, id: existing?.id ?? world.id };
    this.worlds.set(row.id, row);
    return row;
  }
  getWorld(instanceId, worldId) {
    const row = this.worlds.get(worldId);
    if (!row || row.instanceId !== instanceId) throw STORAGE_ERRORS.INVALID_WORLD(undefined, { worldId });
    return row;
  }
  listWorlds(instanceId) {
    return [...this.worlds.values()].filter((w) => w.instanceId === instanceId).sort((a, b) => (a.relPath < b.relPath ? -1 : 1));
  }
  insertSnapshot(snapshot) {
    if (this.snapshots.has(snapshot.id)) throw STORAGE_ERRORS.SNAPSHOT_FAILED('快照 ID 重复');
    this.snapshots.set(snapshot.id, { ...snapshot });
    return snapshot;
  }
  updateSnapshot(instanceId, snapshotId, patch) {
    const current = this.getSnapshot(instanceId, snapshotId);
    const next = { ...current, ...patch, id: current.id, instanceId: current.instanceId };
    this.snapshots.set(snapshotId, next);
    return next;
  }
  casSnapshotState(instanceId, snapshotId, expectedState, patch) {
    const current = this.snapshots.get(snapshotId);
    if (!current || current.instanceId !== instanceId || current.state !== expectedState) return false;
    this.snapshots.set(snapshotId, { ...current, ...patch, id: current.id, instanceId: current.instanceId });
    return true;
  }
  getSnapshot(instanceId, snapshotId) {
    const row = this.snapshots.get(snapshotId);
    if (!row || row.instanceId !== instanceId || row.state === 'deleted') throw STORAGE_ERRORS.INVALID_SNAPSHOT(undefined, { snapshotId });
    return row;
  }
  listSnapshots(instanceId, query = {}) {
    const { worldId = null, cursor = null, limit = 20, readyOnly = false } = query;
    const rows = [...this.snapshots.values()].filter((s) =>
      s.instanceId === instanceId && (readyOnly ? s.state === 'ready' : s.state !== 'deleted') &&
      (!worldId || s.worldId === worldId));
    return pageByCursor(rows, { cursor, limit });
  }
  referencedSnapshotIds(instanceId, ids) {
    const candidates = new Set(ids);
    const referenced = new Set();
    for (const job of this.restoreJobs.values()) {
      if (job.instanceId !== instanceId) continue;
      for (const id of [job.snapshotId, job.preRestoreSnapshotId]) {
        if (candidates.has(id)) referenced.add(id);
      }
    }
    return referenced;
  }
  insertRestoreJob(job) {
    this.restoreJobs.set(job.id, { ...job });
    return job;
  }
  updateRestoreJob(instanceId, jobId, patch) {
    const current = this.getRestoreJob(instanceId, jobId);
    const next = { ...current, ...patch, id: current.id, instanceId: current.instanceId };
    this.restoreJobs.set(jobId, next);
    return next;
  }
  getRestoreJob(instanceId, jobId) {
    const row = this.restoreJobs.get(jobId);
    if (!row || row.instanceId !== instanceId) throw STORAGE_ERRORS.INVALID_SNAPSHOT('恢复作业不存在', { jobId });
    return row;
  }
  listRestoreJobs(instanceId, query = {}) {
    const rows = [...this.restoreJobs.values()].filter((j) => j.instanceId === instanceId);
    return pageByCursor(rows, query);
  }
}

// ---------------- SQLite 仓储（生产实现） ----------------
// 表由 backend/db 迁移 0005_storage_schema.sql 创建；storage 不建库/不迁移。
// 使用 runtime 传入的同一个 node:sqlite 连接（单写者约定），避免多连接写冲突。
const SNAPSHOT_COLUMNS = `id, instance_id, world_id, kind, consistency, state, created_at_ms, completed_at_ms,
  game_version, core_type, core_version, loader_type, loader_version, java_runtime_id, java_vendor, java_build,
  java_arch, java_verified, server_jar_sha256, manifest_format, manifest_path, manifest_sha256, total_files,
  total_bytes, clone_used, error_code, error_message, parent_snapshot_id`;
const WORLD_COLUMNS = `id, instance_id, rel_path, level_name, data_version, version_name, level_fingerprint,
  status, first_seen_at_ms, last_seen_at_ms`;
const JOB_COLUMNS = `id, instance_id, snapshot_id, target_world_id, mode, state, pre_restore_snapshot_id,
  started_at_ms, finished_at_ms, checks_json, error_code, error_message`;

function mapWorldRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    instanceId: row.instance_id,
    relPath: row.rel_path,
    levelName: row.level_name,
    dataVersion: row.data_version,
    versionName: row.version_name,
    levelFingerprint: row.level_fingerprint,
    kind: null,
    status: row.status,
    firstSeenAtMs: row.first_seen_at_ms,
    lastSeenAtMs: row.last_seen_at_ms,
  };
}

function mapSnapshotRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    instanceId: row.instance_id,
    worldId: row.world_id,
    kind: row.kind,
    consistency: row.consistency,
    state: row.state,
    createdAtMs: row.created_at_ms,
    completedAtMs: row.completed_at_ms,
    gameVersion: row.game_version,
    coreType: row.core_type,
    coreVersion: row.core_version,
    loaderType: row.loader_type,
    loaderVersion: row.loader_version,
    javaRuntimeId: row.java_runtime_id,
    javaVendor: row.java_vendor,
    javaBuild: row.java_build,
    javaArch: row.java_arch,
    javaVerified: row.java_verified === null || row.java_verified === undefined ? null : Boolean(row.java_verified),
    serverJarSha256: row.server_jar_sha256,
    manifestFormat: row.manifest_format,
    manifestPath: row.manifest_path,
    manifestSha256: row.manifest_sha256,
    totalFiles: row.total_files,
    totalBytes: row.total_bytes,
    cloneUsed: row.clone_used,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    parentSnapshotId: row.parent_snapshot_id,
  };
}

function mapJobRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    instanceId: row.instance_id,
    snapshotId: row.snapshot_id,
    targetWorldId: row.target_world_id,
    mode: row.mode,
    state: row.state,
    preRestoreSnapshotId: row.pre_restore_snapshot_id,
    startedAtMs: row.started_at_ms,
    finishedAtMs: row.finished_at_ms,
    checksJson: row.checks_json,
    errorCode: row.error_code,
    errorMessage: row.error_message,
  };
}

const SNAPSHOT_PATCH_COLUMNS = {
  state: 'state',
  completedAtMs: 'completed_at_ms',
  manifestPath: 'manifest_path',
  manifestSha256: 'manifest_sha256',
  totalFiles: 'total_files',
  totalBytes: 'total_bytes',
  cloneUsed: 'clone_used',
  errorCode: 'error_code',
  errorMessage: 'error_message',
  parentSnapshotId: 'parent_snapshot_id',
};

const JOB_PATCH_COLUMNS = {
  state: 'state',
  preRestoreSnapshotId: 'pre_restore_snapshot_id',
  startedAtMs: 'started_at_ms',
  finishedAtMs: 'finished_at_ms',
  checksJson: 'checks_json',
  errorCode: 'error_code',
  errorMessage: 'error_message',
};

export class SqliteStorageRepository extends StorageRepository {
  /** @param {import('node:sqlite').DatabaseSync} db */
  constructor(db) {
    super();
    this.db = db;
    const row = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name IN ('storage_worlds','storage_snapshots','storage_restore_jobs')`)
      .all();
    if (row.length < 2) {
      throw STORAGE_ERRORS.CONFIG_INVALID('storage 表尚未迁移（需要 backend/db 的 0005_storage_schema.sql）');
    }
  }

  upsertWorld(world) {
    const existing = this.db.prepare(`SELECT ${WORLD_COLUMNS} FROM storage_worlds WHERE instance_id = ? AND rel_path = ?`).get(world.instanceId, world.relPath);
    if (existing) {
      this.db
        .prepare(
          `UPDATE storage_worlds SET level_name = ?, data_version = ?, version_name = ?, level_fingerprint = ?,
             status = ?, last_seen_at_ms = ? WHERE id = ?`,
        )
        .run(world.levelName ?? null, world.dataVersion ?? null, world.versionName ?? null, world.levelFingerprint ?? '', world.status ?? 'active', world.lastSeenAtMs ?? Date.now(), existing.id);
      return this.getWorld(world.instanceId, existing.id);
    }
    this.db
      .prepare(
        `INSERT INTO storage_worlds (id, instance_id, rel_path, level_name, data_version, version_name,
           level_fingerprint, status, first_seen_at_ms, last_seen_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        world.id,
        world.instanceId,
        world.relPath,
        world.levelName ?? null,
        world.dataVersion ?? null,
        world.versionName ?? null,
        world.levelFingerprint ?? '',
        world.status ?? 'active',
        world.firstSeenAtMs ?? Date.now(),
        world.lastSeenAtMs ?? Date.now(),
      );
    return this.getWorld(world.instanceId, world.id);
  }

  getWorld(instanceId, worldId) {
    const row = this.db.prepare(`SELECT ${WORLD_COLUMNS} FROM storage_worlds WHERE id = ? AND instance_id = ?`).get(worldId, instanceId);
    if (!row) throw STORAGE_ERRORS.INVALID_WORLD(undefined, { worldId });
    return mapWorldRow(row);
  }

  listWorlds(instanceId) {
    return this.db.prepare(`SELECT ${WORLD_COLUMNS} FROM storage_worlds WHERE instance_id = ? ORDER BY rel_path ASC`).all(instanceId).map(mapWorldRow);
  }

  insertSnapshot(snapshot) {
    this.db
      .prepare(
        `INSERT INTO storage_snapshots (${SNAPSHOT_COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        snapshot.id,
        snapshot.instanceId,
        snapshot.worldId,
        snapshot.kind,
        snapshot.consistency,
        snapshot.state,
        snapshot.createdAtMs,
        snapshot.completedAtMs ?? null,
        snapshot.gameVersion ?? null,
        snapshot.coreType ?? null,
        snapshot.coreVersion ?? null,
        snapshot.loaderType ?? null,
        snapshot.loaderVersion ?? null,
        snapshot.javaRuntimeId ?? null,
        snapshot.javaVendor ?? null,
        snapshot.javaBuild ?? null,
        snapshot.javaArch ?? null,
        snapshot.javaVerified == null ? null : snapshot.javaVerified ? 1 : 0,
        snapshot.serverJarSha256 ?? null,
        snapshot.manifestFormat ?? 1,
        snapshot.manifestPath ?? '',
        snapshot.manifestSha256 ?? '',
        snapshot.totalFiles ?? 0,
        snapshot.totalBytes ?? 0,
        snapshot.cloneUsed ? 1 : 0,
        snapshot.errorCode ?? null,
        snapshot.errorMessage ?? null,
        snapshot.parentSnapshotId ?? null,
      );
    return this.getSnapshot(snapshot.instanceId, snapshot.id);
  }

  updateSnapshot(instanceId, snapshotId, patch) {
    const sets = [];
    const values = [];
    for (const [key, column] of Object.entries(SNAPSHOT_PATCH_COLUMNS)) {
      if (!(key in patch)) continue;
      let value = patch[key];
      if (key === 'cloneUsed') value = value ? 1 : 0;
      sets.push(`${column} = ?`);
      values.push(value ?? null);
    }
    if (sets.length) {
      values.push(snapshotId, instanceId);
      this.db.prepare(`UPDATE storage_snapshots SET ${sets.join(', ')} WHERE id = ? AND instance_id = ?`).run(...values);
    }
    return this.getSnapshot(instanceId, snapshotId);
  }
  casSnapshotState(instanceId, snapshotId, expectedState, patch) {
    const sets = [];
    const values = [];
    for (const [key, column] of Object.entries(SNAPSHOT_PATCH_COLUMNS)) {
      if (!(key in patch)) continue;
      let value = patch[key];
      if (key === 'cloneUsed') value = value ? 1 : 0;
      sets.push(`${column} = ?`);
      values.push(value ?? null);
    }
    if (!sets.length) throw new Error('casSnapshotState requires a patch');
    values.push(snapshotId, instanceId, expectedState);
    const result = this.db.prepare(`UPDATE storage_snapshots SET ${sets.join(', ')} WHERE id = ? AND instance_id = ? AND state = ?`).run(...values);
    return result.changes === 1;
  }

  getSnapshot(instanceId, snapshotId) {
    const row = this.db
      .prepare(`SELECT ${SNAPSHOT_COLUMNS} FROM storage_snapshots WHERE id = ? AND instance_id = ? AND state != 'deleted'`)
      .get(snapshotId, instanceId);
    if (!row) throw STORAGE_ERRORS.INVALID_SNAPSHOT(undefined, { snapshotId });
    return mapSnapshotRow(row);
  }

  listSnapshots(instanceId, { worldId = null, cursor = null, limit = 20, readyOnly = false } = {}) {
    const pageSize = Math.max(1, Math.min(200, Number(limit) || 20));
    const where = ['instance_id = ?', readyOnly ? "state = 'ready'" : "state != 'deleted'"];
    const params = [instanceId];
    if (worldId) {
      where.push('world_id = ?');
      params.push(worldId);
    }
    const decoded = cursor ? decodeCursor(cursor) : null;
    if (cursor && !decoded) throw STORAGE_ERRORS.CONFIG_INVALID('分页 cursor 不合法');
    if (decoded) {
      where.push('(created_at_ms < ? OR (created_at_ms = ? AND id < ?))');
      params.push(decoded.createdAtMs, decoded.createdAtMs, decoded.id);
    }
    params.push(pageSize);
    const rows = this.db
      .prepare(`SELECT ${SNAPSHOT_COLUMNS} FROM storage_snapshots WHERE ${where.join(' AND ')} ORDER BY created_at_ms DESC, id DESC LIMIT ?`)
      .all(...params);
    const items = rows.map(mapSnapshotRow);
    const last = items.at(-1);
    return { items, nextCursor: last ? encodeCursor({ createdAtMs: last.createdAtMs, id: last.id }) : null };
  }

  referencedSnapshotIds(instanceId, ids) {
    if (!ids.length) return new Set();
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db.prepare(
      `SELECT snapshot_id AS id FROM storage_restore_jobs WHERE instance_id = ? AND snapshot_id IN (${placeholders})
        UNION
       SELECT pre_restore_snapshot_id AS id FROM storage_restore_jobs WHERE instance_id = ? AND pre_restore_snapshot_id IN (${placeholders})`,
    ).all(instanceId, ...ids, instanceId, ...ids);
    return new Set(rows.map(row => row.id));
  }

  insertRestoreJob(job) {
    this.db
      .prepare(`INSERT INTO storage_restore_jobs (${JOB_COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        job.id,
        job.instanceId,
        job.snapshotId,
        job.targetWorldId,
        job.mode,
        job.state,
        job.preRestoreSnapshotId ?? null,
        job.startedAtMs ?? null,
        job.finishedAtMs ?? null,
        job.checksJson ?? null,
        job.errorCode ?? null,
        job.errorMessage ?? null,
      );
    return this.getRestoreJob(job.instanceId, job.id);
  }

  updateRestoreJob(instanceId, jobId, patch) {
    const sets = [];
    const values = [];
    for (const [key, column] of Object.entries(JOB_PATCH_COLUMNS)) {
      if (!(key in patch)) continue;
      sets.push(`${column} = ?`);
      values.push(patch[key] ?? null);
    }
    if (sets.length) {
      values.push(jobId, instanceId);
      this.db.prepare(`UPDATE storage_restore_jobs SET ${sets.join(', ')} WHERE id = ? AND instance_id = ?`).run(...values);
    }
    return this.getRestoreJob(instanceId, jobId);
  }

  getRestoreJob(instanceId, jobId) {
    const row = this.db.prepare(`SELECT ${JOB_COLUMNS} FROM storage_restore_jobs WHERE id = ? AND instance_id = ?`).get(jobId, instanceId);
    if (!row) throw STORAGE_ERRORS.INVALID_SNAPSHOT('恢复作业不存在', { jobId });
    return mapJobRow(row);
  }

  listRestoreJobs(instanceId, { cursor = null, limit = 20 } = {}) {
    const pageSize = Math.max(1, Math.min(200, Number(limit) || 20));
    const where = ['instance_id = ?'];
    const params = [instanceId];
    const decoded = cursor ? decodeCursor(cursor) : null;
    if (decoded) {
      where.push('(started_at_ms < ? OR (started_at_ms = ? AND id < ?))');
      params.push(decoded.createdAtMs, decoded.createdAtMs, decoded.id);
    }
    params.push(pageSize);
    const rows = this.db
      .prepare(`SELECT ${JOB_COLUMNS} FROM storage_restore_jobs WHERE ${where.join(' AND ')} ORDER BY started_at_ms DESC, id DESC LIMIT ?`)
      .all(...params);
    const items = rows.map((row) => ({ ...mapJobRow(row), createdAtMs: row.started_at_ms ?? 0 }));
    const last = items.at(-1);
    return { items, nextCursor: last ? encodeCursor({ createdAtMs: last.startedAtMs ?? 0, id: last.id }) : null };
  }
}
