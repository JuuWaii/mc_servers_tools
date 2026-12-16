// In-memory operations for long tasks (runtime install, imports). Persisted as
// rows in `operation` for status/audit; the runnable control lives in memory.
import { isUuid, uuidv7 } from '../core/ids.js';
import { ERRORS } from '../core/errors.js';
import { TransferHistory } from '../db/transfer-history.js';

const INSTANCE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Only import.commit terminal success exposes a sanitized exact instance id. */
export function importCommitResultProjection(op) {
  if (op?.kind !== 'import.commit' || op.state !== 'succeeded') return null;
  const id = op.result?.instanceId;
  return typeof id === 'string' && INSTANCE_ID_RE.test(id) ? { instanceId: id } : null;
}

const MANAGED_MIGRATION_OPERATIONS = new Set(['migration.publish', 'migration.rollback-published']);
const LOADER_INSTALL = 'core.installer.install';
export const FABRIC_PREPARE = 'core.fabric.prepare';
export const JAVA_PROVISION_OPERATION = 'runtime.provision';
export const JAVA_LIBRARY_OPERATION = 'runtime.library.install';
export const CORE_LIBRARY_OPERATION = 'core.library.download';

function publicResult(op) {
  if (op.kind === 'instance.clone') {
    return op.state === 'succeeded' && isUuid(op.result?.instanceId) ? { instanceId: op.result.instanceId } : null;
  }
  if (op.kind === JAVA_LIBRARY_OPERATION) {
    const runtimeId = op.result?.runtimeId;
    return op.state === 'succeeded' && /^managed-[a-z0-9._+-]{1,200}$/.test(runtimeId ?? '') ? { runtimeId } : null;
  }
  if (op.kind === CORE_LIBRARY_OPERATION) {
    const sha256 = op.result?.sha256;
    return op.state === 'succeeded' && /^[a-f0-9]{64}$/.test(sha256 ?? '') ? { sha256 } : null;
  }
  if (op.kind === JAVA_PROVISION_OPERATION) {
    if (op.state !== 'succeeded' || !op.result || Object.keys(op.result).length !== 3) return null;
    const { instanceId, bindingId, runtimeId } = op.result;
    if (instanceId !== op.instanceId || !isUuid(instanceId) || !isUuid(bindingId) ||
        typeof runtimeId !== 'string' || !/^managed-[a-z0-9._+-]{1,200}$/.test(runtimeId)) return null;
    return { instanceId, bindingId, runtimeId };
  }
  if (!MANAGED_MIGRATION_OPERATIONS.has(op.kind)) return importCommitResultProjection(op);
  if (op.state !== 'succeeded' || !op.result || Object.keys(op.result).length !== 3) return null;
  const { instanceId, migrationId, receiptId } = op.result;
  if (![instanceId, migrationId, receiptId].every(id => typeof id === 'string' && isUuid(id)) ||
      instanceId !== op.instanceId) return null;
  return { instanceId, migrationId, receiptId };
}

const INSTANCE_TASK_TRANSFER_PHASES = new Set(['download', 'downloading', 'pack-download']);
const INSTANCE_TASK_STATES = new Set(['queued', 'running', 'succeeded', 'failed', 'cancelled']);
const INSTANCE_TASK_COLUMNS = 'id,instance_id,kind,state,progress_json,error_json,created_at_ms,updated_at_ms';

function taskFields(json) {
  if (typeof json !== 'string' || json.length > 8192) return {};
  try { return JSON.parse(json) ?? {}; } catch { return {}; }
}

// An index can move backwards when a parallel lane finishes. Only expose
// measured counts from this stage, never file names or arbitrary metadata.
function taskLibraries(row, fields) {
  if (row.kind !== LOADER_INSTALL || row.state !== 'running' || fields.phase !== 'downloading') return;
  const { libraryCount: total, libraryVerified: completed, libraryReused: reused } = fields;
  if ([total, completed, reused].every(Number.isSafeInteger) &&
      total > 0 && completed <= total && reused >= 0 && reused <= completed) return { completed, total, reused };
}

function instanceTask(row) {
  const fields = taskFields(row.progress_json);
  const { phase, done, total, bytes } = fields;
  const libraries = taskLibraries(row, fields);
  const { code } = taskFields(row.error_json);
  return {
    id: row.id,
    instanceId: row.instance_id,
    kind: row.kind,
    state: row.state,
    phase: typeof phase === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(phase) ? phase : null,
    progress: Number.isFinite(done) && Number.isFinite(total) && done >= 0 && total > 0 ? { done, total } : null,
    ...(libraries && { libraries }),
    ...(INSTANCE_TASK_TRANSFER_PHASES.has(phase) && Number.isSafeInteger(bytes) && bytes >= 0 ? {
      transfer: { bytes, totalBytes: Number.isSafeInteger(total) && total > 0 ? total : null },
    } : {}),
    errorCode: typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : null,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

export function durableWrite(db, write) {
  const { synchronous } = db.prepare('PRAGMA synchronous').get();
  if (synchronous >= 2) return write();
  db.exec('PRAGMA synchronous=FULL');
  try { return write(); }
  finally { db.exec(`PRAGMA synchronous=${synchronous}`); }
}

export class OperationService {
  constructor({ db, bus, audit, transfers = null, ownsLocalAttempt }) {
    this.transfers = transfers;
    this.transferHistory = transfers && db ? new TransferHistory(db, ownsLocalAttempt) : null;
    this.db = db;
    this.bus = bus;
    this.audit = audit;
    this.runs = new Map();
    this.loaderInstallsClosing = false;
    this.closing = false;
  }

  create({ kind, instanceId = null, cancellable = true, writeCompanion = null }) {
    if (this.closing) throw ERRORS.CONFLICT('后台正在停止', { code: 'DAEMON_CLOSING' });
    if (kind === LOADER_INSTALL && this.loaderInstallsClosing) {
      throw ERRORS.CONFLICT('管理器正在关闭', { code: 'INSTALLER_SHUTDOWN' });
    }
    const now = Date.now();
    const op = {
      id: uuidv7(now),
      kind,
      instanceId,
      state: 'queued',
      cancellable,
      controller: new AbortController(),
      progress: { phase: 'queued', done: 0, total: 0, bytes: 0 },
      committing: false,
      error: null,
      createdAtMs: now,
      updatedAtMs: now,
    };
    const insert = () => this.db
      .prepare(`INSERT INTO operation (id, kind, instance_id, state, progress_json, steps_json, error_json, cancellable, created_at_ms, updated_at_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(op.id, kind, instanceId, op.state, JSON.stringify(op.progress), null, null, cancellable ? 1 : 0, now, now);
    if (writeCompanion) {
      durableWrite(this.db, () => {
        this.db.exec('BEGIN IMMEDIATE');
        try {
          insert();
          writeCompanion(op.id);
          this.db.exec('COMMIT');
        } catch (error) {
          try { this.db.exec('ROLLBACK'); } catch { /* keep the original failure */ }
          throw error;
        }
      });
      op.privateProgress = true;
    } else insert();
    this.runs.set(op.id, op);
    this.transfers?.register(op);
    return op;
  }

  publishProgress(op, data) {
    if (op.privateProgress || op.kind === JAVA_LIBRARY_OPERATION || op.kind === CORE_LIBRARY_OPERATION) return;
    const scoped = MANAGED_MIGRATION_OPERATIONS.has(op.kind) || op.kind === LOADER_INSTALL ||
      op.kind === FABRIC_PREPARE || op.kind === JAVA_PROVISION_OPERATION;
    this.bus.publish('operation.progress', data, scoped ? { instanceId: op.instanceId } : undefined);
  }

  reconcileInterruptedMigrations() {
    // Called at single-daemon startup, before accepting requests. Disk/receipt
    // evidence remains authoritative and is never replayed from a progress row.
    this.db.prepare(`UPDATE operation SET state='failed',cancellable=0,error_json=?,updated_at_ms=?
      WHERE kind IN ('migration.publish','migration.rollback-published') AND state IN ('queued','running')`).run(JSON.stringify({
        code: 'MANAGED_MIGRATION_INTERRUPTED',
        message: '迁移操作已中断。请查询本实例的迁移状态，保留候选、原目录及日志，确认阶段后再恢复。',
      }), Date.now());
  }

  reconcileInterruptedLoaderInstalls() {
    this.db.prepare(`UPDATE operation SET state='failed',cancellable=0,error_json=?,updated_at_ms=?
      WHERE kind=? AND state IN ('queued','running')`).run(JSON.stringify({
        code: 'INSTALLER_INTERRUPTED',
        message: '安装进程已中断。请核对当前核心收据，并保留尚未确认的安装目录。',
      }), Date.now(), LOADER_INSTALL);
  }

  reconcileInterruptedFabricPreparations() {
    this.db.prepare(`UPDATE operation SET state='failed',cancellable=0,error_json=?,updated_at_ms=?
      WHERE kind=? AND state IN ('queued','running')`).run(JSON.stringify({
        code: 'FABRIC_PREPARE_INTERRUPTED', message: '原版服务端准备中断，请重新检查已有文件。',
      }), Date.now(), FABRIC_PREPARE);
  }

  reconcileInterruptedJavaProvision() {
    this.db.prepare(`UPDATE operation SET state='failed',cancellable=0,error_json=?,updated_at_ms=?
      WHERE kind=? AND state IN ('queued','running')`).run(JSON.stringify({
        code: 'JAVA_PROVISION_INTERRUPTED',
        message: 'Java 配置任务已中断，请查看实例当前 Java 绑定后重新确认。',
      }), Date.now(), JAVA_PROVISION_OPERATION);
  }

  activeLibraryOperation(kind) {
    return [...this.runs.values()].find(op => op.kind === kind && !op.settled)?.id ?? null;
  }

  hasUnsettledWork() {
    return [...this.runs.values()].some(op => !op.settled);
  }

  reconcileInterruptedLibraryDownloads() {
    this.db.prepare(`UPDATE operation SET state='failed',cancellable=0,error_json=?,updated_at_ms=?
      WHERE kind IN (?,?) AND state IN ('queued','running')`).run(JSON.stringify({
        code: 'LIBRARY_DOWNLOAD_INTERRUPTED',
        message: '下载任务已中断。请查看资源库或重新确认下载。',
      }), Date.now(), JAVA_LIBRARY_OPERATION, CORE_LIBRARY_OPERATION);
  }

  async stopLoaderInstalls() {
    this.loaderInstallsClosing = true;
    const active = [...this.runs.values()].filter(op => op.kind === LOADER_INSTALL && op.done);
    for (const op of active) {
      if (!op.committing && op.cancellable && ['running', 'queued'].includes(op.state)) this.cancel(op.id);
    }
    await Promise.allSettled(active.map(op => op.done));
  }

  beginShutdown() {
    if (this.transfers) this.transfers.closing = true;
    this.closing = true;
    const active = [...this.runs.values()].filter(op => op.done && !op.settled);
    for (const op of active) {
      if (!op.committing && op.cancellable && ['running', 'queued'].includes(op.state)) this.cancel(op.id);
    }
    return active;
  }

  resumeAfterShutdown() {
    this.closing = false;
    if (this.transfers) this.transfers.closing = false;
  }

  /** Start `run(ctx)` as the operation body; returns immediately. */
  start(op, run) {
    op.state = 'running';
    this.progress(op, { phase: 'running' });
    op.done = Promise.resolve()
      .then(() => run({
        signal: op.controller.signal,
        progress: (p) => this.progress(op, p),
        // Sync commit barrier. Call immediately before the first side effect
        // that publishes selected files; if cancellation was accepted earlier,
        // this throws and the caller must not touch files. After it returns,
        // cancel() returns 409 OPERATION_COMMITTING atomically.
        beginCommit: () => this.beginCommit(op),
        commitWarning: (warning) => this.commitWarning(op, warning),
      }))
      .then((result) => {
        // Cancellation accepted before beginCommit wins; once committing, a
        // successful run is stable because cancel() is rejected after commit.
        if (op.controller.signal.aborted) {
          op.state = 'cancelled';
          op.error = { code: 'CANCELLED', message: '操作已取消' };
          this.persist(op);
          this.publishProgress(op, {
            operationId: op.id, kind: op.kind, state: 'cancelled', error: op.error,
          });
          return;
        }
        op.state = 'succeeded';
        op.result = result;
        // A clone commits the result in the same transaction as its new instance.
        if (op.kind !== 'instance.clone') this.persist(op);
        const eventResult = (op.kind === 'import.commit' || MANAGED_MIGRATION_OPERATIONS.has(op.kind) ||
          op.kind === JAVA_PROVISION_OPERATION) ? publicResult(op) : result;
        this.publishProgress(op, { operationId: op.id, kind: op.kind, state: 'succeeded', result: eventResult });
      })
      .catch((error) => {
        if (op.controller.signal.aborted || error?.code === 'CANCELLED') {
          op.state = 'cancelled';
          op.error = { code: 'CANCELLED', message: '操作已取消' };
        } else {
          op.state = 'failed';
          op.error = op.kind === 'import.commit'
            ? { code: typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : 'IMPORT_FAILED', message: '导入任务失败；未提供本机路径或文件详情。' }
            : { code: error?.code ?? 'INTERNAL', message: error?.message ?? String(error) };
        }
        this.persist(op);
        this.publishProgress(op, {
          operationId: op.id,
          kind: op.kind,
          state: op.state,
          error: op.error,
        });
      }).finally(() => { op.settled = true; this.transfers?.finish(op); });
    return op;
  }

  /**
   * Enter the non-cancellable commit region. Must be synchronous and called
   * immediately before the first commit side effect. Once it returns, cancel
   * is rejected (409) until the operation reaches a terminal state.
   */
  beginCommit(op) {
    if (op.controller.signal.aborted) {
      throw Object.assign(new Error('操作已在提交前取消'), { code: 'CANCELLED' });
    }
    if (op.state !== 'running') throw ERRORS.OPERATION_COMMITTING({ operationId: op.id, state: op.state });
    op.committing = true;
    op.cancellable = false;
    if (op.privateProgress) durableWrite(this.db, () => this.persist(op));
    else this.persist(op);
    this.publishProgress(op, {
      operationId: op.id, kind: op.kind, state: 'committing', progress: op.progress,
    });
    return { operationId: op.id, committing: true };
  }

  /**
   * Persist a minimal, safe durability warning after commit so polling after
   * the transient SSE event/disconnect still sees it. Only an allowlisted code
   * is stored; no paths/metadata/tokens.
   */
  commitWarning(op, warning) {
    if (!op.committing) throw ERRORS.BAD_REQUEST('commitWarning 只能在 beginCommit 之后调用');
    const code = String(warning?.code ?? '');
    if (!/^[A-Z][A-Z0-9_]{2,63}$/.test(code)) throw ERRORS.BAD_REQUEST('warning code 不合法');
    op.progress = {
      ...op.progress,
      durability: { state: 'warning', warningCode: code },
    };
    op.updatedAtMs = Date.now();
    this.db.prepare('UPDATE operation SET progress_json = ?, updated_at_ms = ? WHERE id = ?')
      .run(JSON.stringify(op.progress), op.updatedAtMs, op.id);
    this.publishProgress(op, {
      operationId: op.id, kind: op.kind, state: 'committing', progress: op.progress,
    });
    return op.progress.durability;
  }

  whenSettled(id) {
    const op = this.runs.get(id);
    return op?.done ?? Promise.resolve();
  }

  isSettled(id) {
    const op = this.runs.get(id);
    return !op || op.settled === true;
  }

  progress(op, progress) {
    // Terminal state is final; late progress from a cancelled/finished run must
    // not resurrect a `running` event.
    if (['succeeded', 'failed', 'cancelled'].includes(op.state)) return;
    op.progress = { ...op.progress, ...progress };
    op.updatedAtMs = Date.now();
    this.db
      .prepare('UPDATE operation SET progress_json = ?, updated_at_ms = ? WHERE id = ?')
      .run(JSON.stringify(op.progress), op.updatedAtMs, op.id);
    this.publishProgress(op, {
      operationId: op.id, kind: op.kind, state: op.committing ? 'committing' : 'running', progress: op.progress,
    });
  }

  persist(op) {
    // Persist only bounded public result fields for recognized operations.
    const durableResult = publicResult(op);
    const resultJson = durableResult ? JSON.stringify(durableResult) : null;
    // A cancellation is persisted immediately, then the runner can persist
    // it again after draining its files. Both writes share one end time.
    const now = op.endedAtMs ?? Date.now();
    this.db
      .prepare('UPDATE operation SET state = ?, progress_json = ?, error_json = ?, result_json = ?, cancellable = ?, updated_at_ms = ? WHERE id = ?')
      .run(op.state, JSON.stringify(op.progress), op.error ? JSON.stringify(op.error) : null, resultJson, op.cancellable ? 1 : 0, now, op.id);
    op.updatedAtMs = now;
    if (op.endedAtMs !== undefined || !['succeeded', 'failed', 'cancelled'].includes(op.state)) return;
    op.endedAtMs = now;
    // Serialize the first transition with clear, opt-in and shutdown on the
    // same writer, outside the operation commit. Never replay after cleanup.
    if (this.transferHistory) {
      try {
        const receipt = this.transfers.takeHistoryReceipt?.(op);
        if (receipt) this.transferHistory.remember(op, receipt, now, durableResult);
      } catch { /* Optional storage cannot fail or replay a completed task. */ }
    }
  }

  downloadHistory(sessionId, action) {
    if (action !== undefined) durableWrite(this.db, () => this.transferHistory.change(action));
    return this.transferHistory.read(sessionId);
  }

  listForInstance(instanceId, { limit, state, cursor, marketplaceViewer }) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw ERRORS.BAD_REQUEST('limit 必须为 1..50');
    if (state !== null && !INSTANCE_TASK_STATES.has(state)) throw ERRORS.BAD_REQUEST('任务状态不合法');
    if (cursor && (!Number.isSafeInteger(cursor.createdAtMs) || cursor.createdAtMs < 0 || !isUuid(cursor.id))) {
      throw ERRORS.BAD_REQUEST('任务游标不合法');
    }
    const rows = this.db.prepare(`SELECT ${INSTANCE_TASK_COLUMNS} FROM operation
      WHERE instance_id=? AND (? IS NULL OR state=?)
        AND (? = 0 OR NOT EXISTS (SELECT 1 FROM marketplace_install_attempt AS attempt
          WHERE attempt.operation_id=operation.id AND attempt.session_id IS NOT ?))
        AND (? IS NULL OR (created_at_ms,id)<(?,?))
      ORDER BY created_at_ms DESC,id DESC LIMIT ?`).all(
      instanceId, state, state, marketplaceViewer === undefined ? 0 : 1, marketplaceViewer ?? null,
      cursor?.createdAtMs ?? null, cursor?.createdAtMs ?? null, cursor?.id ?? null, limit + 1,
    );
    const items = rows.slice(0, limit).map(instanceTask);
    const last = items.at(-1);
    return { items, nextCursor: last && rows.length > limit ? { id: last.id, createdAtMs: last.createdAtMs } : null };
  }

  getForInstance(instanceId, id) {
    if (!isUuid(id)) throw ERRORS.OPERATION_NOT_FOUND();
    const row = this.db.prepare(`SELECT ${INSTANCE_TASK_COLUMNS} FROM operation WHERE instance_id=? AND id=?`)
      .get(instanceId, id);
    if (!row) throw ERRORS.OPERATION_NOT_FOUND();
    return instanceTask(row);
  }

  get(id) {
    const run = this.runs.get(id);
    if (run) return this.view(run);
    const row = this.db.prepare('SELECT * FROM operation WHERE id = ?').get(id);
    if (!row) throw ERRORS.OPERATION_NOT_FOUND();
    let result = null;
    if (typeof row.result_json === 'string' && row.result_json.length > 0 && row.result_json.length <= 1024) {
      try {
        const parsed = JSON.parse(row.result_json);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
            (row.kind !== 'import.commit' || Object.keys(parsed).length === 1 && Object.hasOwn(parsed, 'instanceId'))) {
          result = publicResult({ kind: row.kind, state: row.state, instanceId: row.instance_id, result: parsed });
        }
      } catch { result = null; }
    }
    let error = row.error_json ? JSON.parse(row.error_json) : null;
    // Legacy persisted import failures may contain raw paths/messages. Scrub on
    // fresh read; current in-memory failures are already sanitized at catch time.
    if (row.kind === 'import.commit' && error) {
      const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : 'IMPORT_FAILED';
      error = { code, message: '导入任务失败；未提供本机路径或文件详情。' };
    }
    return {
      id: row.id,
      kind: row.kind,
      instanceId: row.instance_id,
      state: row.state,
      cancellable: row.cancellable === 1,
      progress: row.progress_json ? JSON.parse(row.progress_json) : null,
      error,
      ...(result ? { result } : {}),
      createdAtMs: row.created_at_ms,
      updatedAtMs: row.updated_at_ms,
    };
  }

  view(op) {
    const result = publicResult(op);
    return {
      id: op.id,
      kind: op.kind,
      instanceId: op.instanceId,
      state: op.state,
      cancellable: op.cancellable,
      progress: op.progress,
      error: op.error,
      ...(result ? { result } : {}),
      createdAtMs: op.createdAtMs,
      updatedAtMs: op.updatedAtMs,
    };
  }

  cancel(id) {
    const op = this.runs.get(id);
    if (!op) throw ERRORS.OPERATION_NOT_FOUND();
    if (op.committing) throw ERRORS.OPERATION_COMMITTING({ operationId: op.id, purpose: op.kind });
    if (!op.cancellable) throw ERRORS.OPERATION_NOT_CANCELLABLE();
    if (['succeeded', 'failed', 'cancelled'].includes(op.state)) return this.view(op);
    op.controller.abort();
    op.state = 'cancelled';
    op.error = { code: 'CANCELLED', message: '操作已取消' };
    this.persist(op);
    return this.view(op);
  }
}
