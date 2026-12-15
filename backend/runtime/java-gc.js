import fs from 'node:fs';
import path from 'node:path';
import { ERRORS } from '../core/errors.js';

const MANAGED_ID = /^managed-[a-z0-9._+-]+$/;
// Match registered aliases exactly, including process rows predating the
// runtime ID snapshot. Neither projection needs to resolve paths on disk.
const BINDING_MATCH = '(runtime_id = ? OR resolved_abs_path IN (?, ?))';
const PROCESS_MATCH = '(bound_runtime_id = ? OR bound_java_path IN (?, ?))';

function stat(entry) {
  return fs.lstatSync(entry, { bigint: true, throwIfNoEntry: false });
}

function identity(file) {
  return `${file.dev}:${file.ino}`;
}

function runtimeIdentity(directory) {
  const root = stat(directory);
  if (!root?.isDirectory() || !stat(path.join(directory, 'bin'))?.isDirectory()) return null;
  const launcher = stat(path.join(directory, 'bin', 'java'));
  if (!launcher?.isFile() || (launcher.mode & 0o111n) === 0n) return null;
  return { directory_identity: identity(root), launcher_identity: `${identity(launcher)}:${launcher.size}:${launcher.mtimeNs}` };
}

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export class JavaRuntimeGc {
  constructor({ runtimes, audit, bus, dataDir }) {
    this.runtimes = runtimes;
    this.db = runtimes.db;
    this.audit = audit;
    this.bus = bus;
    this.root = path.resolve(dataDir, 'runtimes');
  }

  runtime(id) {
    const runtime = this.runtimes.get(id);
    if (!runtime) throw ERRORS.JAVA_RUNTIME_NOT_FOUND();
    return runtime;
  }

  entry(id) {
    return this.db.prepare('SELECT * FROM java_runtime_gc WHERE runtime_id = ?').get(id);
  }

  references(runtime) {
    const bindings = this.db.prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE retired_at_ms IS NULL) AS active
      FROM instance_java_binding WHERE ${BINDING_MATCH}`)
      .get(runtime.id, runtime.absPath, runtime.realPath);
    const running = this.db.prepare(`SELECT 1 FROM instance_process WHERE ${PROCESS_MATCH} LIMIT 1`)
      .get(runtime.id, runtime.absPath, runtime.realPath);
    return { refCount: bindings.total, activeRefCount: bindings.active, running: Boolean(running) };
  }

  // Display only. GC still checks all bindings, including history and deleted
  // instances. Count distinct live instance records before limiting the page.
  instanceReferences(runtime) {
    const match = [runtime.id, runtime.absPath, runtime.realPath];
    const rows = this.db.prepare(`
      WITH refs AS (
        SELECT instance_id, 1 AS configured, 0 AS running FROM instance_java_binding
          WHERE retired_at_ms IS NULL AND ${BINDING_MATCH}
        UNION ALL
        SELECT instance_id, 0, 1 FROM instance_process WHERE ${PROCESS_MATCH}
      )
      SELECT i.id AS instanceId, i.name, i.mc_version AS mcVersion,
             max(refs.configured) AS configured, max(refs.running) AS running, count(*) OVER () AS total
        FROM refs JOIN instance i ON i.id = refs.instance_id
        WHERE i.deleted_at_ms IS NULL
        GROUP BY i.id ORDER BY i.name COLLATE NOCASE, i.id LIMIT 100`).all(...match, ...match);
    return {
      runtimeId: runtime.id,
      items: rows.map(({ instanceId, name, mcVersion, configured, running }) => ({
        instanceId, name, mcVersion, configured: Boolean(configured), running: Boolean(running),
      })),
      total: rows[0]?.total ?? 0,
    };
  }

  paths(runtime) {
    if (!MANAGED_ID.test(runtime.id) || !stat(this.root)?.isDirectory()) return null;
    const root = fs.realpathSync(this.root);
    const active = path.join(root, runtime.id);
    const expectedJava = path.join(active, 'bin', 'java');
    const registeredJava = path.join(this.root, runtime.id, 'bin', 'java');
    if (runtime.realPath !== expectedJava || ![registeredJava, expectedJava].includes(runtime.absPath)) return null;
    const trash = path.join(root, '.trash');
    const trashStat = stat(trash);
    if (trashStat && !trashStat.isDirectory()) return null;
    return { active, trash, quarantine: path.join(trash, runtime.id) };
  }

  location(paths, entry) {
    if (!paths) return null;
    const active = stat(paths.active);
    const quarantine = stat(paths.quarantine);
    if (Boolean(active) === Boolean(quarantine)) return null;
    const current = runtimeIdentity(active ? paths.active : paths.quarantine);
    if (!current || current.directory_identity !== entry.directory_identity || current.launcher_identity !== entry.launcher_identity) return null;
    return active ? 'active' : 'quarantine';
  }

  status(runtime, verifyFiles = false) {
    const refs = this.references(runtime);
    const entry = this.entry(runtime.id);
    let reason = null;
    if (runtime.pinnedByUser) reason = 'pinned_by_user';
    else if (runtime.kind === 'system_detected') reason = 'system_java';
    else if (refs.activeRefCount > 0) reason = 'instance_binding';
    else if (refs.refCount > 0) reason = 'historical_binding';
    else if (refs.running) reason = 'running_instance';
    else if (runtime.kind !== 'managed') reason = 'user_owned';
    else if (!entry && !['active', 'deprecated'].includes(runtime.state)) reason = 'runtime_unavailable';
    if (!reason && verifyFiles) {
      const paths = this.paths(runtime);
      if (entry) {
        if (!this.location(paths, entry)) reason = 'runtime_files_unavailable';
      } else if (!paths || stat(paths.quarantine) || !runtimeIdentity(paths.active)) {
        reason = 'runtime_files_unavailable';
      }
    }
    return {
      runtimeId: runtime.id, allowed: reason === null, reason, ...refs, state: runtime.state,
      recoverable: Boolean(entry), quarantinedAtMs: entry?.quarantined_at_ms ?? null,
    };
  }

  assertAllowed(runtime) {
    const status = this.status(runtime, true);
    if (!status.allowed) throw ERRORS.JAVA_RUNTIME_IN_USE(status);
  }

  remove(id, { requestId, actor }) {
    // Commit a non-bindable registry state before the rename. If the daemon
    // exits during either transition, a retry can use the same file identity.
    transaction(this.db, () => {
      const runtime = this.runtime(id);
      this.assertAllowed(runtime);
      if (this.entry(id)) return;
      const { active, trash } = this.paths(runtime);
      const current = runtimeIdentity(active);
      if (!current) throw this.recoveryRequired(id);
      if (!stat(trash)) fs.mkdirSync(trash, { mode: 0o700 });
      this.db.prepare(`INSERT INTO java_runtime_gc (runtime_id, previous_state, directory_identity, launcher_identity)
        VALUES (?, ?, ?, ?)`).run(id, runtime.state, current.directory_identity, current.launcher_identity);
      this.db.prepare("UPDATE runtime_java SET state = 'missing', updated_at_ms = ? WHERE id = ?").run(Date.now(), id);
    });

    const changed = transaction(this.db, () => {
      const runtime = this.runtime(id);
      this.assertAllowed(runtime);
      const entry = this.entry(id);
      if (!entry || runtime.state !== 'missing') throw this.recoveryRequired(id);
      const paths = this.paths(runtime);
      const location = this.location(paths, entry);
      if (!location) throw this.recoveryRequired(id);
      if (location === 'active') this.move(paths.active, paths.quarantine, id);
      if (entry.quarantined_at_ms !== null) return false;
      this.db.prepare('UPDATE java_runtime_gc SET quarantined_at_ms = ? WHERE runtime_id = ?').run(Date.now(), id);
      this.audit.append({ actor, action: 'runtime.delete', detail: { runtimeId: id, recoverable: true }, requestId });
      return true;
    });
    if (changed) this.bus.publish('runtime.deleted', { runtimeId: id, recoverable: true });
    return { deleted: true, runtimeId: id, recoverable: true };
  }

  restore(id, { requestId, actor }) {
    const runtime = transaction(this.db, () => {
      const runtime = this.runtime(id);
      const entry = this.entry(id);
      if (!entry) throw ERRORS.CONFLICT('该 Java 运行时没有可恢复的回收记录', { runtimeId: id });
      if (runtime.kind !== 'managed' || runtime.state !== 'missing') throw this.recoveryRequired(id);
      const paths = this.paths(runtime);
      const location = this.location(paths, entry);
      if (!location) throw this.recoveryRequired(id);
      if (location === 'quarantine') this.move(paths.quarantine, paths.active, id);
      this.db.prepare('UPDATE runtime_java SET state = ?, updated_at_ms = ? WHERE id = ?')
        .run(entry.previous_state, Date.now(), id);
      this.db.prepare('DELETE FROM java_runtime_gc WHERE runtime_id = ?').run(id);
      this.audit.append({ actor, action: 'runtime.restore', detail: { runtimeId: id }, requestId });
      return this.runtime(id);
    });
    this.bus.publish('runtime.restored', { runtimeId: id });
    return { restored: true, runtimeId: id, state: runtime.state };
  }

  move(source, destination, id) {
    try {
      fs.renameSync(source, destination);
    } catch {
      throw this.recoveryRequired(id);
    }
  }

  recoveryRequired(id) {
    return ERRORS.CONFLICT('无法确认托管 Java 的回收目录，已保留恢复记录', { runtimeId: id });
  }
}
