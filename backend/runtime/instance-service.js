// Instance metadata service (M1): stable id, isolated root skeleton, validation.
// Process start/stop, Java binding and backups land in tasks 12/13.
import fs from 'node:fs';
import path from 'node:path';
import { uuidv7 } from '../core/ids.js';
import { ERRORS } from '../core/errors.js';
import { projectRunningJavaBinding } from './java-service.js';
import { acquireInstanceLock, releaseInstanceLock, reserveLoopbackPort } from './isolation.js';
import { managedServerProperties } from './managed-server-properties.js';
import { initializeEulaFile } from './eula-consent.js';

export const CORES = Object.freeze(['vanilla', 'paper', 'purpur', 'folia', 'fabric', 'forge', 'neoforge']);
const MC_VERSION_RE = /^\d+\.\d+(\.\d+)?$/;

export const SKELETON = ['server', 'world', 'plugins', 'mods', 'config', 'logs', 'cache', 'backups', 'tmp'];

function nameEtag(instance) {
  return `"name-${instance.id}-${instance.nameRevision ?? 0}"`;
}

const comparisonName = value => value.trim().normalize('NFC').toLowerCase();

export class InstanceService {
  /**
   * @param {{db: import('node:sqlite').DatabaseSync, instances: import('../db/repositories.js').InstanceRepository, audit: import('../db/repositories.js').AuditRepository, bus: {publish: Function}, dataDir: string}} deps
   */
  constructor({ instances, audit, bus, dataDir, bindings = null, saveRestriction = null }) {
    this.saveRestriction = saveRestriction;
    this.instances = instances;
    this.audit = audit;
    this.bus = bus;
    this.dataDir = dataDir;
    this.bindings = bindings;
  }

  createWithPort(input, context) {
    return this.withReservedPort(input, selected => this.create(selected, { ...context, initializeProperties: true }));
  }

  beginImportWithPort(input, context) {
    return this.withReservedPort(input, selected => this.beginImport(selected, context));
  }

  async withReservedPort(input, persist) {
    const explicit = input.port !== undefined && input.port !== null;
    if (explicit && (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535)) {
      throw ERRORS.BAD_REQUEST('port 必须是 1..65535 的整数或 null');
    }
    if (explicit && this.instances.findByPort(input.port)) throw ERRORS.INSTANCE_PORT_CONFLICT(input.port, 'existing-instance');
    for (let attempt = 0; attempt < 128; attempt += 1) {
      let reservation;
      try { reservation = await reserveLoopbackPort(explicit ? input.port : 0); }
      catch (error) {
        if (explicit && ['EADDRINUSE', 'EACCES'].includes(error.code)) throw ERRORS.INSTANCE_PORT_BUSY(input.port);
        throw ERRORS.CONFLICT('无法在本机预留实例端口', { code: 'INSTANCE_PORT_UNAVAILABLE' });
      }
      try {
        const port = reservation.port;
        // Do not allocate from the managed migration trial pool.
        if (!explicit && (port < 30000 || (port >= 40000 && port <= 40099) || this.instances.findByPort(port))) continue;
        return await persist({ ...input, port });
      } finally { await reservation.release(); }
    }
    throw ERRORS.CONFLICT('找不到未分配且可绑定的端口', { code: 'INSTANCE_PORT_UNAVAILABLE' });
  }

  /** @param {Record<string, unknown>} input */
  create(input, { requestId = null, actor = 'local-shell', deferRoot = false, initializeProperties = false } = {}) {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (name.length < 1 || name.length > 80) throw ERRORS.INSTANCE_NAME_INVALID('实例名称需为 1–80 个字符');
    const mcVersion = typeof input.mcVersion === 'string' ? input.mcVersion.trim() : '';
    if (!MC_VERSION_RE.test(mcVersion)) throw ERRORS.BAD_REQUEST('mcVersion 需形如 1.21.4');
    const core = typeof input.core === 'string' ? input.core.toLowerCase() : 'vanilla';
    if (!CORES.includes(core)) throw ERRORS.INSTANCE_CORE_UNSUPPORTED(core);
    const port = input.port === null || input.port === undefined ? null : Number(input.port);
    if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
      throw ERRORS.BAD_REQUEST('port 必须是 1..65535 的整数或 null');
    }
    const existing = this.instances.findByPort(port);
    if (existing) throw ERRORS.INSTANCE_PORT_CONFLICT(port, `instance:${existing.id}`);

    const now = Date.now();
    const id = uuidv7(now);
    const rootDir = path.join(this.dataDir, 'instances', id);
    const instance = {
      id,
      name,
      mcVersion,
      core,
      coreVersion: typeof input.coreVersion === 'string' ? input.coreVersion : null,
      loader: typeof input.loader === 'string' ? input.loader : null,
      loaderVersion: typeof input.loaderVersion === 'string' ? input.loaderVersion : null,
      rootDir,
      javaBindingId: null,
      port,
      state: 'stopped',
      stateReason: null,
      createdAtMs: now,
      updatedAtMs: now,
    };

    // `deferRoot` lets the import pipeline atomically rename its staging dir
    // into rootDir after validation; the instance row exists but has no root yet.
    if (!deferRoot) {
      fs.mkdirSync(path.dirname(rootDir), { recursive: true, mode: 0o700 });
      fs.mkdirSync(rootDir, { mode: 0o700 });
      try {
        for (const dir of SKELETON) fs.mkdirSync(path.join(rootDir, dir), { recursive: true, mode: 0o700 });
        initializeEulaFile(rootDir);
        if (initializeProperties) {
          fs.writeFileSync(path.join(rootDir, 'server.properties'), managedServerProperties(port), { flag: 'wx', mode: 0o600 });
        }
        this.instances.insert(instance);
      } catch (error) {
        if (!this.instances.get(id)) fs.rmSync(rootDir, { recursive: true, force: true });
        throw error;
      }
    } else {
      this.instances.insert(instance);
    }
    this.audit.append({
      instanceId: id,
      actor,
      action: 'instance.create',
      detail: { name, mcVersion, core, port },
      requestId,
    });
    this.bus.publish('instance.created', { instance: this.view(instance) }, { instanceId: id });
    return this.view(instance);
  }

  list(query = {}) {
    const page = this.instances.list(query);
    return { items: page.items.map((i) => this.view(i)), nextCursor: page.nextCursor };
  }

  /** R7/AI routes: only the live repository can resolve an instance root. */
  rootFor(instanceId) {
    const instance = this.instances.get(instanceId);
    if (!instance) throw ERRORS.INSTANCE_NOT_FOUND();
    return instance.rootDir;
  }

  authorize(instanceId) {
    return Boolean(this.instances.get(instanceId));
  }

  getOrThrow(id) {
    const instance = this.instances.get(id);
    if (!instance || instance.deletedAtMs) throw ERRORS.INSTANCE_NOT_FOUND();
    return this.view(instance);
  }

  /**
   * Import pipeline hook (sources): insert an instance in state=installing
   * WITHOUT creating rootDir; the importer renames its staging dir into place.
   * Holds the instance lock so it cannot be started concurrently.
   */
  beginImport(input, { actor = 'local-shell', requestId = null } = {}) {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (name.length < 1 || name.length > 80) throw ERRORS.INSTANCE_NAME_INVALID('实例名称需为 1–80 个字符');
    const mcVersion = typeof input.mcVersion === 'string' ? input.mcVersion.trim() : '';
    if (!MC_VERSION_RE.test(mcVersion)) throw ERRORS.BAD_REQUEST('mcVersion 需形如 1.21.4');
    const core = typeof input.core === 'string' ? input.core.toLowerCase() : 'vanilla';
    if (!CORES.includes(core)) throw ERRORS.INSTANCE_CORE_UNSUPPORTED(core);
    const port = input.port === null || input.port === undefined ? null : Number(input.port);
    if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
      throw ERRORS.BAD_REQUEST('port 必须是 1..65535 的整数或 null');
    }
    if (this.instances.findByPort(port)) throw ERRORS.INSTANCE_PORT_CONFLICT(port, 'existing-instance');
    let id = typeof input.instanceId === 'string' ? input.instanceId : null;
    if (id !== null) {
      if (!/^[0-9a-f-]{36}$/i.test(id)) throw ERRORS.BAD_REQUEST('instanceId 必须是 UUID');
      if (this.instances.get(id)) throw ERRORS.CONFLICT('instanceId 已存在');
    } else {
      id = uuidv7();
    }
    const now = Date.now();
    const rootDir = path.join(this.dataDir, 'instances', id);
    const instance = {
      id,
      name,
      mcVersion,
      core,
      coreVersion: typeof input.coreVersion === 'string' ? input.coreVersion : null,
      loader: typeof input.loader === 'string' ? input.loader : null,
      loaderVersion: typeof input.loaderVersion === 'string' ? input.loaderVersion : null,
      rootDir,
      javaBindingId: null,
      port,
      state: 'installing',
      stateReason: 'import-in-progress',
      createdAtMs: now,
      updatedAtMs: now,
    };
    this.instances.insert(instance);
    const lock = acquireInstanceLock(this.instances.db, id, { pid: process.pid });
    this.audit.append({ instanceId: id, actor, action: 'import.begin', detail: { planId: input.planId ?? null }, requestId });
    this.bus.publish('instance.state', { instanceId: id, state: 'installing' }, { instanceId: id });
    return { instance: this.view(instance), rootDir, lock };
  }

  finalizeImport(instanceId, { state = 'stopped', journalPath = null } = {}, { actor = 'local-shell', requestId = null } = {}) {
    const instance = this.instances.get(instanceId);
    if (!instance) throw ERRORS.INSTANCE_NOT_FOUND();
    if (instance.state !== 'installing') throw ERRORS.CONFLICT(`实例状态为 ${instance.state}，不是 installing`);
    if (!fs.existsSync(instance.rootDir) || !fs.statSync(instance.rootDir).isDirectory()) {
      throw ERRORS.CONFLICT('实例根目录尚未就位（import 未完成 rename）');
    }
    const now = Date.now();
    const finalState = state === 'ready' ? 'stopped' : state;
    this.instances.setState(instanceId, finalState, null, now);
    releaseInstanceLock(this.instances.db, instanceId, { pid: process.pid });
    this.audit.append({ instanceId, actor, action: 'import.finalize', detail: { state: finalState, journalPath }, requestId });
    this.bus.publish('instance.state', { instanceId, state: finalState }, { instanceId });
    return this.view(this.instances.get(instanceId));
  }

  failImport(instanceId, { error = 'import-failed', journalPath = null } = {}, { actor = 'local-shell', requestId = null } = {}) {
    const instance = this.instances.get(instanceId);
    if (!instance) throw ERRORS.INSTANCE_NOT_FOUND();
    if (instance.state !== 'installing') throw ERRORS.CONFLICT(`实例状态为 ${instance.state}，不是 installing`);
    this.instances.setState(instanceId, 'unknown', `import_failed:${String(error).slice(0, 200)}`, Date.now());
    releaseInstanceLock(this.instances.db, instanceId, { pid: process.pid });
    this.audit.append({ instanceId, actor, action: 'import.fail', detail: { error: String(error), journalPath }, requestId, result: 'error' });
    this.bus.publish('instance.state', { instanceId, state: 'unknown', reason: 'import_failed' }, { instanceId });
    return { instanceId, state: 'unknown' };
  }

  rename(instanceId, input, ifMatch, { actor = 'local-shell', requestId = null } = {}) {
    if (!input || typeof input.name !== 'string' || Object.keys(input).length !== 1) {
      throw ERRORS.BAD_REQUEST('请仅提交实例名称');
    }
    const name = input.name.trim().normalize('NFC');
    if (!name || name.length > 80 || !name.isWellFormed() || /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(input.name)) {
      throw ERRORS.INSTANCE_NAME_INVALID('请输入 1–80 个字符的单行实例名称');
    }
    // Serialize the collision check across different instance IDs. Only the
    // display name and its revision change, never the root or the game config.
    const db = this.instances.db;
    const stale = () => ERRORS.PRECONDITION_FAILED('实例名称已变更，请重新读取后再确认');
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.instances.get(instanceId);
      if (!current || current.deletedAtMs !== null) throw ERRORS.INSTANCE_NOT_FOUND();
      if (ifMatch !== nameEtag(current)) throw stale();
      if (current.name === name) {
        db.exec('COMMIT');
        return this.view(current);
      }
      const key = comparisonName(name);
      for (const other of this.instances.otherNames(instanceId)) {
        if (comparisonName(other.name) === key) {
          throw ERRORS.CONFLICT('此名称已被使用，请换一个名称', { code: 'INSTANCE_NAME_TAKEN' });
        }
      }
      if (!this.instances.rename(instanceId, name, current.nameRevision, Date.now())) throw stale();
      this.audit.append({ instanceId, actor, requestId, action: 'instance.rename', detail: { from: current.name, to: name } });
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
    this.bus.publish('instance.renamed', { instanceId }, { instanceId });
    return this.getOrThrow(instanceId);
  }

  delete(instanceId, { confirmName = null, purgeData = false } = {}, { actor = 'local-shell', requestId = null } = {}) {
    const instance = this.instances.get(instanceId);
    if (!instance || instance.deletedAtMs) throw ERRORS.INSTANCE_NOT_FOUND();
    if (['running', 'starting', 'stopping'].includes(instance.state)) throw ERRORS.CONFLICT('运行中的实例不能删除');
    if (confirmName !== instance.name) throw ERRORS.BAD_REQUEST('删除需要 confirm 参数等于实例名称');
    if (this.instances.db.prepare('SELECT count(*) c FROM instance_lock WHERE instance_id = ?').get(instanceId).c > 0) {
      throw ERRORS.CONFLICT('实例锁仍存在，拒绝删除');
    }
    const trashRoot = path.join(this.dataDir, 'trash');
    fs.mkdirSync(trashRoot, { recursive: true, mode: 0o700 });
    const trash = path.join(trashRoot, `${instanceId}-${Date.now()}`);
    let moved = false;
    if (fs.existsSync(instance.rootDir)) {
      fs.renameSync(instance.rootDir, trash);
      moved = true;
    }
    if (purgeData === true && moved) fs.rmSync(trash, { recursive: true, force: true });
    this.instances.setState(instanceId, 'unknown', `deleted-data-${purgeData ? 'purged' : 'retained'}`, Date.now());
    this.instances.setDeleted(instanceId, Date.now());
    this.audit.append({ instanceId, actor, action: 'instance.delete', detail: { retainedData: moved && !purgeData ? trash : null, purged: purgeData === true }, requestId });
    this.bus.publish('instance.deleted', { instanceId, retainedData: moved && !purgeData ? trash : null }, { instanceId });
    return { deleted: true, instanceId, retainedData: moved && purgeData !== true ? trash : null, purged: purgeData === true };
  }

  view(instance) {
    const saveRestriction = this.saveRestriction?.(instance);
    const binding = this.bindings?.activeForInstance(instance.id) ?? null;
    const proc = this.instances.db
      ? this.instances.db.prepare('SELECT pid, started_at_ms FROM instance_process WHERE instance_id = ?').get(instance.id)
      : null;
    return {
      id: instance.id,
      name: instance.name,
      nameEtag: nameEtag(instance),
      state: instance.state,
      stateReason: instance.stateReason ?? null,
      mcVersion: instance.mcVersion,
      ...(saveRestriction ? { saveRestriction } : {}),
      core: {
        type: instance.core,
        version: instance.coreVersion ?? null,
        loader: instance.loader ?? null,
        loaderVersion: instance.loaderVersion ?? null,
      },
      javaBinding: binding
        ? {
            runtimeId: binding.runtimeId,
            absPath: binding.resolvedAbsPath,
            vendor: binding.resolvedVendor,
            version: binding.resolvedVersion,
            arch: binding.resolvedArch,
            resolvedAtMs: binding.resolvedAtMs,
          }
        : null,
      javaBindingRunning: projectRunningJavaBinding(this.instances.db, instance.id),
      port: instance.port ?? null,
      players: null, // no real source in M1; null instead of 0
      metrics: { tps: null, mspt: null, tpsReason: 'no-source', msptReason: 'no-source' },
      isolation: {
        rootDir: instance.rootDir,
        pid: proc?.pid ?? null,
        startedAtMs: proc?.started_at_ms ?? null,
        trustBoundary: 'same-user-process',
        note: '逻辑/进程/数据隔离，不是恶意 mod 的 OS 级沙箱',
      },
      createdAtMs: instance.createdAtMs,
      updatedAtMs: instance.updatedAtMs,
    };
  }
}
