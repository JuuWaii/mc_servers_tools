// Repositories: the only place SQL is written. HTTP/runtime layers call these.
import { uuidv7 } from '../core/ids.js';

const INSTANCE_COLUMNS = `id, name, mc_version, core, core_version, loader, loader_version,
  root_dir, java_binding_id, server_port, state, state_reason, created_at_ms, updated_at_ms, deleted_at_ms`;

function mapInstance(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    nameRevision: row.name_revision ?? 0,
    mcVersion: row.mc_version,
    core: row.core,
    coreVersion: row.core_version,
    loader: row.loader,
    loaderVersion: row.loader_version,
    rootDir: row.root_dir,
    javaBindingId: row.java_binding_id,
    port: row.server_port,
    state: row.state,
    stateReason: row.state_reason,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
    deletedAtMs: row.deleted_at_ms ?? null,
  };
}

export class InstanceRepository {
  /** @param {import('node:sqlite').DatabaseSync} db */
  constructor(db) {
    this.db = db;
  }

  insert(instance) {
    this.db
      .prepare(`INSERT INTO instance (${INSTANCE_COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        instance.id,
        instance.name,
        instance.mcVersion,
        instance.core,
        instance.coreVersion ?? null,
        instance.loader ?? null,
        instance.loaderVersion ?? null,
        instance.rootDir,
        instance.javaBindingId ?? null,
        instance.port ?? null,
        instance.state,
        instance.stateReason ?? null,
        instance.createdAtMs,
        instance.updatedAtMs,
        instance.deletedAtMs ?? null,
      );
    return instance;
  }

  get(id) {
    return mapInstance(this.db.prepare(`SELECT ${INSTANCE_COLUMNS}, name_revision FROM instance WHERE id = ?`).get(id));
  }

  #glanceQuery;
  #firstPageQuery;

  // One SQLite snapshot for the total and the bounded desktop selection.
  // Never load paths, logs, JVM bindings or the rest of the instance list.
  desktopGlance() {
    this.#glanceQuery ??= this.db.prepare(`
      SELECT id, name, core, mc_version AS mcVersion, state, server_port AS port,
             (SELECT count(*) FROM instance WHERE deleted_at_ms IS NULL) AS total
      FROM instance WHERE deleted_at_ms IS NULL
      ORDER BY CASE WHEN state IN ('running', 'starting', 'stopping') THEN 0 ELSE 1 END,
               updated_at_ms DESC, id DESC
      LIMIT 8`);
    const rows = this.#glanceQuery.all();
    return { total: rows[0]?.total ?? 0, rows };
  }

  otherNames(id) {
    return this.db.prepare('SELECT name FROM instance WHERE id <> ? AND deleted_at_ms IS NULL').iterate(id);
  }

  rename(id, name, revision, now) {
    return this.db.prepare(`UPDATE instance SET name = ?, name_revision = name_revision + 1,
      updated_at_ms = MAX(updated_at_ms, ?) WHERE id = ? AND name_revision = ? AND deleted_at_ms IS NULL`)
      .run(name, now, id, revision).changes === 1;
  }

  findByPort(port) {
    if (port === null || port === undefined) return null;
    return mapInstance(this.db.prepare(`SELECT ${INSTANCE_COLUMNS}, name_revision FROM instance WHERE server_port = ?`).get(port));
  }

  /**
   * Newest first, keyset pagination on (created_at_ms, id).
   * @param {{limit?: number, cursor?: {createdAtMs: number, id: string} | null, state?: string}} query
   */
  list(query = {}) {
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
    const params = [];
    let where = '';
    if (query.state) {
      where += ' WHERE state = ?';
      params.push(query.state);
    }
    if (Array.isArray(query.allowedIds)) {
      if (query.allowedIds.length === 0) return { items: [], nextCursor: null };
      const placeholders = query.allowedIds.map(() => '?').join(',');
      where += where ? ' AND' : ' WHERE';
      where += ` id IN (${placeholders})`;
      params.push(...query.allowedIds);
    }
    if (query.cursor) {
      where += where ? ' AND' : ' WHERE';
      where += ' (created_at_ms < ? OR (created_at_ms = ? AND id < ?))';
      params.push(query.cursor.createdAtMs, query.cursor.createdAtMs, query.cursor.id);
    }
    // Reuse only the fixed, unrestricted first-page statement. A scoped,
    // filtered or paginated request always prepares its own exact predicates.
    const firstPage = !where;
    where += where ? ' AND' : ' WHERE';
    where += ' deleted_at_ms IS NULL';
    const sql = `SELECT ${INSTANCE_COLUMNS}, name_revision FROM instance${where} ORDER BY created_at_ms DESC, id DESC LIMIT ?`;
    const queryPlan = firstPage ? (this.#firstPageQuery ??= this.db.prepare(sql)) : this.db.prepare(sql);
    const rows = queryPlan.all(...params, limit + 1);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map(mapInstance);
    const last = items.at(-1);
    return {
      items,
      nextCursor: hasMore && last ? { createdAtMs: last.createdAtMs, id: last.id } : null,
    };
  }

  setState(id, state, reason, atMs) {
    this.db.prepare('UPDATE instance SET state = ?, state_reason = ?, updated_at_ms = ? WHERE id = ?').run(state, reason, atMs, id);
  }

  updateVersion(id, { mcVersion, core, coreVersion }, atMs) {
    this.db
      .prepare('UPDATE instance SET mc_version = ?, core = ?, core_version = ?, updated_at_ms = ? WHERE id = ?')
      .run(mcVersion, core, coreVersion ?? null, atMs, id);
  }

  updateJavaBinding(id, bindingId, atMs) {
    this.db.prepare('UPDATE instance SET java_binding_id = ?, updated_at_ms = ? WHERE id = ?').run(bindingId, atMs, id);
  }

  setDeleted(id, atMs) {
    this.db.prepare('UPDATE instance SET deleted_at_ms = ?, updated_at_ms = ? WHERE id = ?').run(atMs, atMs, id);
  }

  count() {
    return this.db.prepare('SELECT count(*) AS c FROM instance').get().c;
  }
}

export class AuditRepository {
  constructor(db) {
    this.db = db;
  }

  list({ limit = 50 } = {}) {
    return this.db
      .prepare(`SELECT id, instance_id, actor, action, detail_json, request_id, result, created_at_ms
        FROM audit_log ORDER BY created_at_ms DESC LIMIT ?`)
      .all(limit)
      .map((r) => ({
        id: r.id,
        instanceId: r.instance_id,
        actor: r.actor,
        action: r.action,
        detail: r.detail_json ? JSON.parse(r.detail_json) : null,
        requestId: r.request_id,
        result: r.result,
        createdAtMs: r.created_at_ms,
      }));
  }

  /** @param {{instanceId?: string|null, actor: string, action: string, detail?: unknown, requestId?: string|null, result?: 'ok'|'denied'|'error'}} entry */
  append(entry) {
    this.db
      .prepare(`INSERT INTO audit_log (id, instance_id, actor, action, detail_json, request_id, result, created_at_ms)
        VALUES (?,?,?,?,?,?,?,?)`)
      .run(
        uuidv7(),
        entry.instanceId ?? null,
        entry.actor,
        entry.action,
        entry.detail === undefined ? null : JSON.stringify(entry.detail),
        entry.requestId ?? null,
        entry.result ?? 'ok',
        Date.now(),
      );
  }
}

export class RuntimeRepository {
  constructor(db) {
    this.db = db;
  }

  insert(runtime) {
    this.db
      .prepare(`INSERT INTO runtime_java (id, kind, vendor, version_text, major, arch, abs_path, real_path,
        source_url, source_kind, sha256, verified_at_ms, state, pinned_by_user, created_at_ms, updated_at_ms,
        binary_arch, rosetta, warnings_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        runtime.id,
        runtime.kind,
        runtime.vendor,
        runtime.version,
        runtime.major,
        runtime.arch,
        runtime.absPath,
        runtime.realPath,
        runtime.sourceUrl ?? null,
        runtime.sourceKind ?? null,
        runtime.sha256 ?? null,
        runtime.verifiedAtMs ?? Date.now(),
        runtime.state ?? 'active',
        runtime.pinnedByUser ? 1 : 0,
        runtime.createdAtMs,
        runtime.updatedAtMs,
        runtime.binaryArch ?? null,
        runtime.rosetta ? 1 : 0,
        runtime.warnings ? JSON.stringify(runtime.warnings) : null,
      );
    return runtime;
  }

  get(id) {
    const r = this.db
      .prepare(`SELECT id, kind, vendor, version_text, major, arch, abs_path, real_path, source_url, source_kind,
        sha256, verified_at_ms, state, pinned_by_user, created_at_ms, updated_at_ms,
        binary_arch, rosetta, warnings_json FROM runtime_java WHERE id = ?`)
      .get(id);
    if (!r) return null;
    return {
      id: r.id,
      kind: r.kind,
      vendor: r.vendor,
      version: r.version_text,
      major: r.major,
      arch: r.arch,
      absPath: r.abs_path,
      realPath: r.real_path,
      sourceUrl: r.source_url,
      sourceKind: r.source_kind,
      sha256: r.sha256,
      verifiedAtMs: r.verified_at_ms,
      state: r.state,
      pinnedByUser: r.pinned_by_user === 1,
      binaryArch: r.binary_arch ?? null,
      rosetta: r.rosetta === 1,
      warnings: r.warnings_json ? JSON.parse(r.warnings_json) : [],
      createdAtMs: r.created_at_ms,
      updatedAtMs: r.updated_at_ms,
    };
  }

  countActiveBindings(id) {
    return this.db
      .prepare('SELECT count(*) AS c FROM instance_java_binding WHERE runtime_id = ? AND retired_at_ms IS NULL')
      .get(id).c;
  }

  isBoundToRunningProcess(realPath) {
    return (
      this.db.prepare('SELECT count(*) AS c FROM instance_process WHERE bound_java_path = ?').get(realPath).c > 0
    );
  }

  delete(id) {
    this.db.prepare('DELETE FROM runtime_java WHERE id = ?').run(id);
  }

  list() {
    return this.db
      .prepare(`SELECT id, kind, vendor, version_text, major, arch, abs_path, real_path, source_kind,
        sha256, verified_at_ms, state, pinned_by_user, created_at_ms, updated_at_ms,
        binary_arch, rosetta, warnings_json
        FROM runtime_java ORDER BY created_at_ms DESC`)
      .all()
      .map((r) => ({
        id: r.id,
        kind: r.kind,
        vendor: r.vendor,
        version: r.version_text,
        major: r.major,
        arch: r.arch,
        absPath: r.abs_path,
        realPath: r.real_path,
        sourceKind: r.source_kind,
        sha256: r.sha256,
        verifiedAtMs: r.verified_at_ms,
        state: r.state,
        pinnedByUser: r.pinned_by_user === 1,
        createdAtMs: r.created_at_ms,
        updatedAtMs: r.updated_at_ms,
        binaryArch: r.binary_arch ?? null,
        rosetta: r.rosetta === 1,
        warnings: r.warnings_json ? JSON.parse(r.warnings_json) : [],
      }));
  }
}


export class JavaBindingRepository {
  /** @param {import('node:sqlite').DatabaseSync} db */
  constructor(db) {
    this.db = db;
  }

  insert(binding) {
    this.db
      .prepare(`INSERT INTO instance_java_binding (id, instance_id, runtime_id, resolved_abs_path, resolved_vendor,
        resolved_version, resolved_arch, resolved_at_ms, activated_at_ms, retired_at_ms, checksum, launch_plan_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        binding.id,
        binding.instanceId,
        binding.runtimeId,
        binding.resolvedAbsPath,
        binding.resolvedVendor,
        binding.resolvedVersion,
        binding.resolvedArch,
        binding.resolvedAtMs,
        binding.activatedAtMs ?? null,
        binding.retiredAtMs ?? null,
        binding.checksum ?? null,
        binding.launchPlanJson ?? null,
      );
    return binding;
  }

  retireActive(instanceId, atMs) {
    this.db
      .prepare('UPDATE instance_java_binding SET retired_at_ms = ? WHERE instance_id = ? AND retired_at_ms IS NULL')
      .run(atMs, instanceId);
  }

  activeForInstance(instanceId) {
    const r = this.db
      .prepare(`SELECT * FROM instance_java_binding WHERE instance_id = ? AND retired_at_ms IS NULL
        ORDER BY activated_at_ms DESC LIMIT 1`)
      .get(instanceId);
    if (!r) return null;
    return {
      id: r.id,
      instanceId: r.instance_id,
      runtimeId: r.runtime_id,
      resolvedAbsPath: r.resolved_abs_path,
      resolvedVendor: r.resolved_vendor,
      resolvedVersion: r.resolved_version,
      resolvedArch: r.resolved_arch,
      resolvedAtMs: r.resolved_at_ms,
      activatedAtMs: r.activated_at_ms,
      checksum: r.checksum,
      launchPlanJson: r.launch_plan_json,
    };
  }
}
