import { ERRORS } from '../core/errors.js';
import { isUuid, uuidv4 } from '../core/ids.js';
import { restoreStartBlock } from '../storage/restore-recovery.js';
import { classifyMigrationIntegrity } from './migration-integrity.js';

const DELAYS = [60, 300, 600, 1800];
const REMINDERS = [300, 60, 10, 0];
const LATE_MS = 5000;
const RESTART_LIMIT_MS = 90000;
const RETENTION_MS = 300000;

class Rejected extends Error {}

function failure(error) {
  if (error instanceof Rejected) return error.message;
  if (error?.code === 'INSTANCE_MEMORY_INSUFFICIENT') return 'memory';
  if (['INSTANCE_BUSY', 'LOCK_TIMEOUT', 'LOCK_LOST', 'LOCK_NOT_OWNED', 'STORAGE_HOT_BUSY'].includes(error?.code)) return 'busy';
  if (['INSTANCE_NOT_RUNNING', 'PROCESS_IDENTITY_MISMATCH'].includes(error?.code)) return 'process-changed';
  if (error?.details?.code === 'RESTART_STOP_UNCONFIRMED') {
    return error.details.state === 'stopping' ? 'timeout' : 'save-unconfirmed';
  }
  if ((typeof error?.details?.code === 'string' && error.details.code.startsWith('CORE_RECEIPT_')) ||
      error?.code === 'EULA_REQUIRED') return 'launch-changed';
  return 'action-failed';
}

function response(view) {
  return { nowMs: Date.now(), countdown: view ? { ...view } : null };
}

function message(action, seconds) {
  const operation = action === 'restart' ? '重启' : '停服';
  if (seconds === null) return 'say [方屿] 已取消本次' + operation + '。';
  const delay = seconds === 10 ? '10 秒' : (seconds / 60) + ' 分钟';
  return 'say [方屿] 服务器将在 ' + delay + '后' + operation + '，请提前做好准备。';
}

export class MaintenanceCountdown {
  #plans = new Map();
  active = 0;

  constructor({ processManager, tokenStore, maintenance, bus, isClosing, elapsed = () => performance.now() }) {
    this.pm = processManager;
    this.tokenStore = tokenStore;
    this.maintenance = maintenance;
    this.isClosing = isClosing;
    this.elapsed = elapsed;
    bus.subscribe(({ topic, instanceId, data }) => {
      if (topic !== 'instance.state' || data.state === 'running') return;
      const plan = this.#plans.get(instanceId);
      if (plan?.view.state === 'waiting') this.#finish(plan, 'failed', 'process-changed');
    });
  }

  shutdown() {
    for (const plan of this.#plans.values()) {
      if (plan.view.state === 'waiting') this.#finish(plan, 'failed', 'shutdown');
      else if (plan.view.state === 'executing') plan.disabled = true;
    }
  }

  get(id) {
    const plan = this.#plans.get(id);
    if (!plan) return response(null);
    if (plan.expiresAtMs <= Date.now()) {
      clearTimeout(plan.timer);
      this.#plans.delete(id);
      return response(null);
    }
    if (plan.view.state === 'waiting') {
      try {
        this.#checkGrant(plan);
        this.#running(plan);
      } catch (error) { this.#finish(plan, 'failed', failure(error)); }
    }
    return response(plan.view);
  }

  // Unlike get(), this must never finish a plan, touch timers or probe a PID.
  // The desktop selection already contains the current non-deleted row state.
  glance(id, instanceState, sampledAtMs) {
    const plan = this.#plans.get(id);
    if (!plan || plan.id !== id) return null;
    const { rec, view: { action, state, dueAtMs } } = plan;
    const executing = state === 'executing';
    if (!executing && state !== 'waiting') return null;
    try {
      this.#checkGrant(plan, executing);
      if (executing && action === 'restart' && instanceState === 'stopped') {
        // Between confirmed stop and replacement, only the original stop's
        // proof can account for the absence of a child.
        const proof = rec.stopAttempt?.outcome;
        if (this.pm.children.has(id) || !proof?.stopped || !proof.graceful || proof.save !== 'confirmed') return null;
      } else {
        if (rec !== this.pm.children.get(id) || rec.child.exitCode !== null || rec.child.signalCode !== null ||
            !this.#matchesProcessRecord(plan)) return null;
        if (rec.stopping || rec.stopAttempt) {
          if (!executing || instanceState !== 'stopping' || !rec.stopping || !rec.stopAttempt || rec.stopAttempt.forced) return null;
        } else if (instanceState !== 'running') return null;
      }
      const remainingSeconds = executing ? 0 : Math.max(0, Math.min(1800, Math.ceil((dueAtMs - sampledAtMs) / 1000)));
      return { action, state, remainingSeconds };
    } catch { return null; }
  }

  schedule(id, body, { actor, sessionId }) {
    const { action, delaySeconds } = body;
    const restart = action === 'restart';
    if (body.confirm !== true || !DELAYS.includes(delaySeconds) ||
        !Number.isSafeInteger(body.expectedStartedAtMs) || body.expectedStartedAtMs < 1 ||
        (restart ? body.trustJar !== true || !isUuid(body.coreReceiptId) || Object.keys(body).length !== 6
          : action !== 'stop' || Object.keys(body).length !== 4)) {
      throw ERRORS.BAD_REQUEST('请选择正常停服或重启、指定时长并确认，重启还需信任当前核心。');
    }
    const prior = this.#plans.get(id);
    if (['waiting', 'executing'].includes(prior?.view.state)) throw ERRORS.CONFLICT('已有维护计划，请先查看当前进度。');
    const scheduledAtMs = Date.now();
    const view = { id: uuidv4(), action, state: 'waiting', scheduledAtMs, dueAtMs: scheduledAtMs + delaySeconds * 1000, notice: 'sent' };
    // Do not retain the request, its headers, the session object or caller-supplied commands.
    const plan = { id, actor, sessionId, view, started: this.elapsed(), rec: this.pm.children.get(id),
      reminders: REMINDERS.filter(seconds => seconds < delaySeconds) };
    try {
      // Bind the confirmation to the exact run the operator saw, including the
      // gap between opening the dialog and submitting a fresh core receipt.
      if (plan.rec?.startedAtMs !== body.expectedStartedAtMs) throw new Rejected('process-changed');
      plan.receiptId = this.pm.coreReceipts.getActive(id)?.id ?? null;
      plan.bindingId = this.pm.bindings.activeForInstance(id)?.id ?? null;
      if (restart && (plan.receiptId !== body.coreReceiptId || !plan.bindingId)) throw new Rejected('launch-changed');
      this.#checkTarget(plan);
    } catch (error) {
      throw ERRORS.CONFLICT('请确认原服务器仍在运行、控制台可用、核心和授权有效且没有其他维护操作。', { reason: failure(error) });
    }
    clearTimeout(prior?.timer);
    this.#plans.set(id, plan);
    this.#notify(plan, delaySeconds);
    this.#arm(plan);
    return response(view);
  }

  cancel(id, body, { actor }) {
    if (body.confirm !== true || !isUuid(body.id) || Object.keys(body).length !== 2) throw ERRORS.BAD_REQUEST('请确认取消当前计划。');
    const plan = this.#plans.get(id);
    if (plan?.view.id !== body.id || plan.view.state !== 'waiting') throw ERRORS.CONFLICT('计划已变更或已进入执行阶段，无法取消。');
    this.#finish(plan, 'cancelled');
    // Another authorized operator may cancel even after the creator lost access.
    try {
      this.#running(plan);
      if (this.pm.locks.inspect(id) || this.maintenance.isBusy(id)) throw new Rejected('busy');
      this.#notify(plan, null, actor);
    } catch { plan.view.notice = 'unavailable'; }
    return response(plan.view);
  }

  #running({ id, rec }) {
    const instance = this.pm.instances.get(id);
    if (!rec || rec !== this.pm.children.get(id) || rec.stopping || rec.stopAttempt ||
        rec.child.exitCode !== null || rec.child.signalCode !== null ||
        instance?.state !== 'running' || instance.deletedAtMs !== null) throw new Rejected('process-changed');
  }

  #checkGrant(plan, starting = false) {
    if (plan.disabled || this.isClosing()) throw new Rejected('shutdown');
    const now = Date.now();
    const skew = now - plan.view.scheduledAtMs - (this.elapsed() - plan.started);
    if (Math.abs(skew) > LATE_MS || now > plan.view.dueAtMs + (starting ? RESTART_LIMIT_MS : LATE_MS)) {
      throw new Rejected(starting ? 'timeout' : 'missed');
    }
    if (!this.tokenStore.canMaintain(plan.sessionId, plan.id)) throw new Rejected('access-lost');
  }

  #matchesProcessRecord({ id, rec }) {
    const row = this.pm.db.prepare(`SELECT p.pid, p.proc_start_text, p.start_token FROM instance_process p
      JOIN instance_lock l ON l.instance_id=p.instance_id AND l.owner_boot_id=p.boot_epoch
      WHERE p.instance_id=? AND l.owner_pid=? AND p.boot_epoch=?`).get(id, process.pid, String(this.pm.bootEpoch));
    return rec.procStartText && rec.startToken && row?.pid === rec.child.pid &&
      row.proc_start_text === rec.procStartText && row.start_token === rec.startToken;
  }

  // Run once before dispatch and again inside the actual mutation lock, after
  // asynchronous launch checks. No lock or budget is reserved while waiting.
  #checkTarget(plan, ownerToken, starting = false) {
    const { id, rec, view } = plan;
    const pm = this.pm;
    if (view.state === 'executing') {
      if (!ownerToken) throw new Rejected('busy');
      pm.locks.assertOwned(id, ownerToken, { purpose: view.action === 'stop' ? 'stop' : 'start' });
    } else if (pm.locks.inspect(id)) throw new Rejected('busy');
    if (this.maintenance.isBusy(id) || pm.hotCritical.has(id) || rec?.hotBackupRecoveryRequired ||
        restoreStartBlock(pm.db, id) || !classifyMigrationIntegrity(pm.db, id).startAllowed) throw new Rejected('busy');
    if (starting) {
      const instance = pm.instances.get(id);
      if (pm.children.has(id) || instance?.state !== 'stopped' || instance.deletedAtMs !== null) throw new Rejected('process-changed');
    } else {
      this.#running(plan);
      if (!this.#matchesProcessRecord(plan) || !rec.child.stdin?.writable || rec.child.stdin.destroyed) throw new Rejected('process-changed');
      pm.verifyIdentity(id);
    }
    if ((pm.coreReceipts.getActive(id)?.id ?? null) !== plan.receiptId ||
        (pm.bindings.activeForInstance(id)?.id ?? null) !== plan.bindingId) throw new Rejected('launch-changed');
    this.#checkGrant(plan, starting);
  }

  #notify({ id, rec, view, actor }, seconds, sender = actor) {
    try {
      this.pm.writeConsole(id, message(view.action, seconds), { actor: sender, expectedRec: rec,
        onWritten(error) { if (error) view.notice = 'unavailable'; } });
    } catch { view.notice = 'unavailable'; }
  }

  #arm(plan) {
    const seconds = plan.reminders[0];
    const at = plan.view.dueAtMs - seconds * 1000;
    plan.timer = setTimeout(() => this.#wake(plan, at), Math.max(0, at - Date.now()));
    plan.timer.unref?.();
  }

  async #wake(plan, at) {
    const { id, view } = plan;
    if (this.#plans.get(id) !== plan || view.state !== 'waiting') return;
    try {
      this.#checkGrant(plan);
      const now = Date.now();
      if (now < at) return this.#arm(plan);
      // Coalesce delayed reminders. Never replay an old notice or action.
      let seconds;
      while (plan.reminders.length && view.dueAtMs - plan.reminders[0] * 1000 <= now) {
        if (seconds !== undefined) view.notice = 'unavailable';
        seconds = plan.reminders.shift();
      }
      this.#checkTarget(plan);
      if (seconds !== 0) {
        if (now - (view.dueAtMs - seconds * 1000) <= LATE_MS) this.#notify(plan, seconds);
        else view.notice = 'unavailable';
        return this.#arm(plan);
      }
      view.state = 'executing';
      plan.timer = setTimeout(() => {
        plan.disabled = true;
        this.#finish(plan, 'failed', 'timeout');
      }, RESTART_LIMIT_MS);
      plan.timer.unref?.();
      this.active++;
      try {
        const context = { actor: plan.actor, countdown: {
          beforeStop: token => this.#checkTarget(plan, token),
          beforeStart: token => this.#checkTarget(plan, token, true),
        } };
        if (view.action === 'restart') {
          await this.pm.restart(id, { trustJar: true, coreReceiptId: plan.receiptId }, context);
        } else {
          const result = await this.pm.stop(id, { gracefulOnly: true, timeoutMs: 60000 }, context);
          if (result.state === 'stopping') throw new Rejected('timeout');
          if (!result.stopped || !result.graceful || result.save !== 'confirmed') throw new Rejected('save-unconfirmed');
        }
        this.#finish(plan, 'succeeded');
      } finally { this.active--; }
    } catch (error) { this.#finish(plan, 'failed', failure(error)); }
  }

  #finish(plan, state, reason) {
    if (this.#plans.get(plan.id) !== plan) return;
    clearTimeout(plan.timer);
    const { id, view } = plan;
    view.state = state;
    if (reason) view.reason = reason;
    // Terminal records keep only the public result, never a child or grant.
    const result = { view, expiresAtMs: Date.now() + RETENTION_MS };
    result.timer = setTimeout(() => {
      if (this.#plans.get(id) === result) this.#plans.delete(id);
    }, RETENTION_MS);
    result.timer.unref?.();
    this.#plans.set(id, result);
  }
}
