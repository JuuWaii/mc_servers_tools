// R4 unified schedule engine (kind=save|snapshot). One ticker, per-instance
// serialization, global concurrency cap; snapshot work is delegated to storage
// (retention included), save uses console confirmation and never fakes success.
import { uuidv7 } from '../core/ids.js';
import { ERRORS } from '../core/errors.js';

const FREQS = new Set(['MINUTELY', 'HOURLY', 'DAILY', 'WEEKLY']);
const MIN_INTERVAL_MS = 60_000;
const SAVE_ACK = /^(?:(?:\[\d{2}:\d{2}:\d{2}\]\s*)?\[Server thread\/INFO\]|\[\d{2}:\d{2}:\d{2} INFO\]):\s*(?:Saved the game|Saved the world)\s*$/;

function snapshotOptionsFor(kind, options) {
  if (options == null) return null;
  if (kind !== 'snapshot' || typeof options !== 'object' || Array.isArray(options)) throw ERRORS.BAD_REQUEST('只有备份计划支持备份选项');
  if (options.stopIfRunning === true) throw ERRORS.BAD_REQUEST('自动备份不能自动停止实例');
  if (options.mode !== undefined && !['auto', 'stopped', 'hot'].includes(options.mode)) throw ERRORS.BAD_REQUEST('无效的备份方式');
  if (options.worldId !== undefined && (typeof options.worldId !== 'string' || options.worldId.length < 1 || options.worldId.length > 128)) throw ERRORS.BAD_REQUEST('无效的世界 ID');
  const policy = options.retention;
  if (policy != null && (typeof policy !== 'object' || Array.isArray(policy)
      || !['keepLast', 'maxAgeMs', 'maxTotalBytes'].every(key => policy[key] == null || (Number.isSafeInteger(policy[key]) && policy[key] >= 0)))) {
    throw ERRORS.BAD_REQUEST('备份保留数量、时长和容量必须为非负整数');
  }
  return options;
}

function parseRrule(text) {
  if (typeof text !== 'string' || text.length === 0 || text.length > 512) throw ERRORS.BAD_REQUEST('rrule 不合法');
  const ALLOWED = new Set(['FREQ', 'INTERVAL', 'BYHOUR', 'BYMINUTE', 'BYDAY', 'UNKNOWN']);
  const map = new Map();
  for (const part of text.split(';')) {
    const [k, v] = part.split('=');
    if (!k || !v) throw ERRORS.BAD_REQUEST('rrule 格式应为 KEY=VALUE;...');
    const key = k.trim().toUpperCase();
    if (!ALLOWED.has(key) || key === 'UNKNOWN') throw ERRORS.BAD_REQUEST(`不支持的 RRULE 字段：${key}`);
    if (map.has(key)) throw ERRORS.BAD_REQUEST(`重复的 RRULE 字段：${key}`);
    map.set(key, v.trim());
  }
  const freq = map.get('FREQ');
  if (!FREQS.has(freq)) throw ERRORS.BAD_REQUEST('rrule 仅支持 MINUTELY/HOURLY/DAILY/WEEKLY');
  const interval = Number(map.get('INTERVAL') ?? 1);
  if (!Number.isInteger(interval) || interval < 1 || interval > 365) throw ERRORS.BAD_REQUEST('rrule INTERVAL 不合法（1..365）');
  const byHour = map.has('BYHOUR') ? Number(map.get('BYHOUR')) : null;
  const byMinute = map.has('BYMINUTE') ? Number(map.get('BYMINUTE')) : 0;
  if (byHour !== null && (!Number.isInteger(byHour) || byHour < 0 || byHour > 23)) throw ERRORS.BAD_REQUEST('BYHOUR 不合法');
  if (!Number.isInteger(byMinute) || byMinute < 0 || byMinute > 59) throw ERRORS.BAD_REQUEST('BYMINUTE 不合法');
  const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
  let byDay = null;
  if (map.has('BYDAY')) {
    byDay = [];
    for (const token of map.get('BYDAY').split(',')) {
      const idx = DAYS.indexOf(token.trim().toUpperCase());
      if (idx < 0) throw ERRORS.BAD_REQUEST(`不支持的 BYDAY：${token}`);
      byDay.push(idx);
    }
    byDay = [...new Set(byDay)];
  }
  if (freq === 'MINUTELY' || freq === 'HOURLY') {
    if (byHour !== null || map.has('BYMINUTE') || byDay) {
      throw ERRORS.BAD_REQUEST(`${freq} 不支持 BYHOUR/BYMINUTE/BYDAY（按固定 INTERVAL 锚定 from）`);
    }
  }
  if (freq === 'DAILY' && byDay) throw ERRORS.BAD_REQUEST('DAILY 不支持 BYDAY（如需按星期请用 WEEKLY）');
  if (freq === 'WEEKLY' && !byDay) throw ERRORS.BAD_REQUEST('WEEKLY 需要 BYDAY');
  return { freq, interval, byHour, byMinute, byDay, hasByMinute: map.has('BYMINUTE'), raw: text };
}

// Reuse the same immutable, explicitly zoned formatter for validation and
// conversion. Bound the set of calendars even for many distinct schedules.
const calendars = new Map();
function calendar(timeZone) {
  let formatter = calendars.get(timeZone);
  if (formatter) return formatter;
  formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  if (timeZone.length <= 128) {
    if (calendars.size >= 8) calendars.delete(calendars.keys().next().value);
    calendars.set(timeZone, formatter);
  }
  return formatter;
}

function assertTimezone(timezone) {
  if (typeof timezone !== 'string' || timezone.length === 0) throw ERRORS.BAD_REQUEST('timezone 必须是 IANA 名称（如 Asia/Shanghai）');
  // Fixed-rate schedules use absolute time; UTC never needs a locale lookup.
  if (timezone === 'UTC') return timezone;
  try {
    calendar(timezone);
    return timezone;
  } catch {
    throw ERRORS.BAD_REQUEST(`无效的 IANA timezone：${timezone}`);
  }
}

function partsInTz(ms, timeZone) {
  const formatter = calendar(timeZone);
  const parts = Object.fromEntries(formatter.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

function offsetAt(ms, timeZone) {
  const p = partsInTz(ms, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms;
}

/**
 * Convert a wall-clock time in an IANA zone to epoch ms.
 * - DST gap (nonexistent local time) -> null, caller skips that occurrence.
 * - DST fold (repeated local time) -> the earlier instant, once.
 */
function zonedEpoch(year, month, day, hour, minute, timeZone) {
  const base = Date.UTC(year, month - 1, day, hour, minute, 0);
  const offsets = new Set([
    offsetAt(base - 86_400_000, timeZone),
    offsetAt(base, timeZone),
    offsetAt(base + 86_400_000, timeZone),
  ]);
  const matches = [];
  for (const offset of offsets) {
    const candidate = base - offset;
    const p = partsInTz(candidate, timeZone);
    if (p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute) {
      matches.push(candidate);
    }
  }
  if (matches.length === 0) return null;
  return Math.min(...matches);
}

function fixedIntervalMs(rule) {
  if (rule.freq === 'MINUTELY') return rule.interval * MIN_INTERVAL_MS;
  if (rule.freq === 'HOURLY') return rule.interval * 60 * MIN_INTERVAL_MS;
  return null;
}

function nextScheduleOccurrence(ruleText, now, timezone, createdAt) {
  const intervalMs = fixedIntervalMs(parseRrule(ruleText));
  if (intervalMs === null) return nextOccurrence(ruleText, now, timezone);
  // The creation timestamp survives retries and daemon restarts. A delayed run
  // consumes the due slot and resumes at the next future point on this cadence.
  const periods = Math.max(1, Math.floor((now - createdAt) / intervalMs) + 1);
  return createdAt + intervalMs * periods;
}

/**
 * Next occurrence for the supported subset in the given IANA timezone.
 * MINUTELY/HOURLY use absolute intervals; DAILY/WEEKLY respect INTERVAL,
 * BYHOUR/BYMINUTE and BYDAY in local wall time.
 */
export function nextOccurrence(rruleText, fromMs = Date.now(), timeZone = 'UTC') {
  const tz = assertTimezone(timeZone);
  const rule = parseRrule(rruleText);
  const intervalMs = fixedIntervalMs(rule);
  if (intervalMs !== null) return fromMs + intervalMs;
  const local = partsInTz(fromMs, tz);
  const hour = rule.byHour ?? local.hour;
  const minute = rule.hasByMinute ? rule.byMinute : rule.byHour === null ? local.minute : 0;
  const localDay = Date.UTC(local.year, local.month - 1, local.day);
  const jsDay = new Date(localDay).getUTCDay();
  if (rule.freq === 'DAILY') {
    for (let k = 0; k <= rule.interval * 400 + 2; k += rule.interval) {
      const dayMs = localDay + k * 86_400_000;
      const d = new Date(dayMs);
      const candidate = zonedEpoch(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), hour, minute, tz);
      if (candidate !== null && candidate > fromMs) return candidate;
      // DST gap: skip this nonexistent local time, continue to next scheduled day.
    }
    throw ERRORS.BAD_REQUEST('无法计算下一次 DAILY 调度');
  }
  // WEEKLY: anchor on the current local week's Monday (in local calendar days).
  const daysSinceMonday = (jsDay + 6) % 7;
  const weekAnchor = localDay - daysSinceMonday * 86_400_000;
  for (let k = 0; k <= 7 * rule.interval * 8 + 14; k++) {
    const dayMs = localDay + k * 86_400_000;
    const weekOffset = Math.floor((dayMs - weekAnchor) / (7 * 86_400_000));
    if (weekOffset % rule.interval !== 0) continue;
    const d = new Date(dayMs);
    if (!rule.byDay.includes(d.getUTCDay())) continue;
    const candidate = zonedEpoch(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), hour, minute, tz);
    if (candidate !== null && candidate > fromMs) return candidate;
  }
  throw ERRORS.BAD_REQUEST('无法计算下一次 WEEKLY 调度');
}

export class SchedulerService {
  #dueQuery;

  constructor({ db, instances, processManager, audit, bus, storageProvider, snapshotsEnabled = true, maintenance = null, locks = null, lockWaitMs = 5000, tickMs = 30_000, maxConcurrent = 2, maxDuePerTick = 20 }) {
    this.db = db;
    this.instances = instances;
    this.processManager = processManager;
    this.audit = audit;
    this.bus = bus;
    this.storageProvider = storageProvider;
    this.snapshotsEnabled = snapshotsEnabled;
    this.maintenance = maintenance;
    this.locks = locks;
    this.lockWaitMs = lockWaitMs;
    this.tickMs = tickMs;
    this.maxConcurrent = maxConcurrent;
    this.maxDuePerTick = maxDuePerTick;
    this.instanceRunning = new Set();
    this.timer = null;
    this.active = 0;
    this.ticking = false;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick().catch((error) => console.error('[scheduler] tick failed', error.message)), this.tickMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  list(instanceId) {
    const history = this.db.prepare(`SELECT created_at_ms, detail_json FROM audit_log
      WHERE instance_id = ? AND actor = 'scheduler' AND action LIKE 'schedule.%'
        AND CASE WHEN json_valid(detail_json) THEN json_extract(detail_json, '$.scheduleId') = ? ELSE 0 END
      ORDER BY created_at_ms DESC, id DESC LIMIT 5`);
    return this.db.prepare('SELECT * FROM instance_schedule WHERE instance_id = ? ORDER BY created_at_ms DESC').all(instanceId).map(row => {
      const item = mapRow(row);
      return { ...item, lastResult: item.lastResult && runSummary(item.lastResult),
        history: history.all(instanceId, item.id).map(entry => ({ atMs: entry.created_at_ms, ...runSummary(JSON.parse(entry.detail_json)) })) };
    });
  }

  assertSaveSupported(instance) {
    if (this.processManager?.saveRestriction?.(instance)) {
      throw ERRORS.CONFLICT('Folia 1.21.4 #6 不支持手动或定时保存。请正常停服，确认世界保存后再备份。', { code: 'SAVE_UNSUPPORTED' });
    }
  }

  create(instanceId, input, { actor = 'local-shell', requestId = null } = {}) {
    const instance = this.instances.get(instanceId);
    if (!instance || instance.deletedAtMs) throw ERRORS.INSTANCE_NOT_FOUND();
    const kind = input.kind ?? 'save';
    if (!['save', 'snapshot'].includes(kind)) throw ERRORS.BAD_REQUEST('kind 仅支持 save/snapshot');
    if (kind === 'snapshot' && !this.snapshotsEnabled) throw ERRORS.NOT_IMPLEMENTED('当前未启用备份计划');
    if (kind === 'save') this.assertSaveSupported(instance);
    if (kind === 'save' && input.retention) throw ERRORS.BAD_REQUEST('save 调度不能带 retention（retention 归快照）');
    const snapshotOptions = snapshotOptionsFor(kind, input.snapshotOptions);
    const rule = parseRrule(input.rrule);
    const timezone = assertTimezone(input.timezone ?? 'UTC');
    const now = Date.now();
    const nextRunAt = nextOccurrence(rule.raw, now, timezone);
    const row = {
      id: uuidv7(now),
      instanceId,
      kind,
      rrule: rule.raw,
      timezone,
      enabled: input.enabled !== false ? 1 : 0,
      nextRunAtMs: input.enabled === false ? null : nextRunAt,
      snapshotOptionsJson: snapshotOptions ? JSON.stringify(snapshotOptions) : null,
      createdAtMs: now,
      updatedAtMs: now,
    };
    this.db.prepare(`INSERT INTO instance_schedule (id, instance_id, kind, rrule, timezone, enabled, next_run_at_ms, snapshot_options_json, created_at_ms, updated_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(row.id, instanceId, kind, row.rrule, timezone, row.enabled, row.nextRunAtMs, row.snapshotOptionsJson, now, now);
    this.audit.append({ instanceId, actor, action: 'schedule.create', detail: { scheduleId: row.id, kind, rrule: rule.raw }, requestId });
    return this.get(row.id);
  }

  get(id) {
    const row = this.db.prepare('SELECT * FROM instance_schedule WHERE id = ?').get(id);
    if (!row) throw ERRORS.NOT_FOUND('调度不存在');
    return mapRow(row);
  }

  update(instanceId, id, input, { actor = 'local-shell', requestId = null } = {}) {
    const current = this.get(id);
    if (current.instanceId !== instanceId) throw ERRORS.NOT_FOUND('调度不存在');
    const enabled = input.enabled === undefined ? current.enabled : input.enabled !== false;
    if (current.kind === 'save' && enabled) this.assertSaveSupported(this.instances.get(instanceId));
    const rrule = input.rrule ?? current.rrule;
    const timezone = input.timezone ? assertTimezone(input.timezone) : current.timezone;
    const rule = parseRrule(rrule);
    const snapshotOptions = input.snapshotOptions === undefined ? current.snapshotOptions : snapshotOptionsFor(current.kind, input.snapshotOptions);
    const now = Date.now();
    const nextRunAt = enabled ? nextScheduleOccurrence(rule.raw, now, timezone, current.createdAtMs) : null;
    const updatedAt = Math.max(now, current.updatedAtMs + 1);
    this.db.prepare('UPDATE instance_schedule SET enabled = ?, rrule = ?, timezone = ?, next_run_at_ms = ?, updated_at_ms = ?, snapshot_options_json = ? WHERE id = ?')
      .run(enabled ? 1 : 0, rule.raw, timezone, nextRunAt, updatedAt, snapshotOptions ? JSON.stringify(snapshotOptions) : null, id);
    this.audit.append({ instanceId: current.instanceId, actor, action: 'schedule.update', detail: { scheduleId: id, enabled, rrule: rule.raw }, requestId });
    return this.get(id);
  }

  remove(instanceId, id, { actor = 'local-shell', requestId = null } = {}) {
    const current = this.get(id);
    if (current.instanceId !== instanceId) throw ERRORS.NOT_FOUND('调度不存在');
    this.db.prepare('DELETE FROM instance_schedule WHERE id = ?').run(id);
    this.audit.append({ instanceId: current.instanceId, actor, action: 'schedule.delete', detail: { scheduleId: id }, requestId });
    return { deleted: true, scheduleId: id };
  }

  async tick(now = Date.now()) {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.#dueQuery ??= this.db.prepare('SELECT * FROM instance_schedule WHERE enabled = 1 AND next_run_at_ms IS NOT NULL AND next_run_at_ms <= ? ORDER BY next_run_at_ms, created_at_ms, id LIMIT ?');
      const due = this.#dueQuery.all(now, this.maxDuePerTick);
      if (!due.length) return;
      // DB claim: advance next_run_at to a lease before running so a reentrant
      // tick / second process cannot run the same due row twice.
      const lease = now + Math.max(this.tickMs * 2, 120_000);
      const claimed = new Map();
      const claim = this.db.prepare('UPDATE instance_schedule SET next_run_at_ms = ? WHERE id = ? AND enabled = 1 AND next_run_at_ms = ? AND updated_at_ms = ?');
      for (const row of due) {
        const res = claim.run(lease, row.id, row.next_run_at_ms, row.updated_at_ms);
        if (res.changes === 1) {
          if (!claimed.has(row.instance_id)) claimed.set(row.instance_id, []);
          claimed.get(row.instance_id).push({ ...row, next_run_at_ms: lease });
        }
      }
      const queue = [...claimed.values()];
      const worker = async () => {
        while (queue.length > 0) {
          for (const row of queue.shift()) await this.runOne(row, now);
        }
      };
      await Promise.all(Array.from({ length: Math.min(this.maxConcurrent, Math.max(queue.length, 1)) }, worker));
    } finally {
      this.ticking = false;
    }
  }

  async runOne(row, claimedAt = Date.now()) {
    const schedule = mapRow(row);
    const currentPlan = () => {
      const current = this.db.prepare('SELECT enabled, next_run_at_ms, updated_at_ms FROM instance_schedule WHERE id = ?').get(schedule.id);
      return current?.enabled === 1 && current.next_run_at_ms === schedule.nextRunAtMs && current.updated_at_ms === schedule.updatedAtMs;
    };
    if (!currentPlan()) return;
    const startedAt = Date.now();
    const finish = result => {
      this.reschedule(schedule, result, claimedAt);
      this.bus.publish(`schedule.${schedule.kind}.${result.state}`, { scheduleId: schedule.id, instanceId: schedule.instanceId,
        ...result, durationMs: Date.now() - startedAt });
      this.audit.append({ instanceId: schedule.instanceId, actor: 'scheduler', action: `schedule.${schedule.kind}.${result.state}`,
        detail: { scheduleId: schedule.id, ...result }, result: result.state === 'failed' ? 'error' : 'ok' });
    };
    if (this.instanceRunning.has(schedule.instanceId) || this.maintenance?.isBusy?.(schedule.instanceId)) {
      finish({ state: 'skipped', reason: 'instance-busy' });
      return;
    }
    this.instanceRunning.add(schedule.instanceId);
    this.active += 1;
    this.bus.publish('schedule.started', { scheduleId: schedule.id, instanceId: schedule.instanceId, kind: schedule.kind });
    try {
      const purpose = schedule.kind === 'save' ? 'save' : 'storage-write';
      const result = await this.withMaintenanceLock(schedule.instanceId, { purpose, operationId: `schedule:${schedule.id}` }, () => {
        if (!currentPlan()) return { state: 'skipped', reason: 'plan-updated' };
        return schedule.kind === 'save' ? this.runSave(schedule.instanceId) : this.runSnapshot(schedule, currentPlan);
      }).catch(error => ({ state: 'failed', errorCode: error?.code ?? 'INTERNAL' }));
      finish(result);
    } finally {
      this.instanceRunning.delete(schedule.instanceId);
      this.active -= 1;
    }
  }

  withMaintenanceLock(instanceId, { purpose, operationId, waitMs = this.lockWaitMs }, run) {
    if (!this.locks) throw ERRORS.LOCK_UNAVAILABLE();
    const guarded = () => this.locks.withLock(instanceId, { purpose, waitMs, operationId }, run);
    // Lock order: in-memory maintenance first, then durable operation gate.
    return this.maintenance ? this.maintenance.withLock(instanceId, guarded) : guarded();
  }

  async saveNow(instanceId, { actor, requestId }) {
    const instance = this.instances.get(instanceId);
    if (!instance || instance.deletedAtMs != null) throw ERRORS.INSTANCE_NOT_FOUND();
    this.assertSaveSupported(instance);
    if (this.maintenance?.isBusy(instanceId)) {
      throw ERRORS.CONFLICT('实例有存档操作正在执行', { code: 'SAVE_STORAGE_BUSY' });
    }
    const result = await this.withMaintenanceLock(instanceId, { purpose: 'save', operationId: `manual-save:${instanceId}`, waitMs: 0 },
      () => this.runSave(instanceId, 10_000));
    if (result.reason === 'save-unsupported') this.assertSaveSupported(this.instances.get(instanceId));
    if (result.reason === 'stopped') throw ERRORS.INSTANCE_NOT_RUNNING();
    if (result.state === 'skipped') throw ERRORS.CONFLICT('实例有存档操作正在执行', { code: 'SAVE_STORAGE_BUSY' });
    if (result.state !== 'succeeded') throw ERRORS.CONFLICT('游戏没有确认本次保存', { code: 'SAVE_CONFIRM_UNAVAILABLE' });
    this.audit.append({ instanceId, actor, requestId, action: 'instance.save', detail: { confirmed: true } });
    return { saved: true };
  }

  async runSave(instanceId, timeoutMs = 60_000) {
    const instance = this.instances.get(instanceId);
    if (this.processManager?.saveRestriction?.(instance)) return { state: 'skipped', reason: 'save-unsupported' };
    if (!instance || instance.state !== 'running') return { state: 'skipped', reason: 'stopped' };
    if (typeof this.processManager?.consoleCommand !== 'function') return { state: 'failed', reason: 'save-confirm-missing' };
    const storage = await this.storageProvider();
    if (storage?.isBusy) {
      const busy = storage.isBusy(instanceId);
      if (busy?.busy) return { state: 'skipped', reason: `storage-busy:${busy.kinds?.join(',') ?? ''}` };
    }
    try {
      const result = await this.processManager.consoleCommand(instanceId, 'save-all flush', {
        expect: SAVE_ACK,
        timeoutMs,
      });
      if (!result.matched) return { state: 'failed', reason: result.timedOut ? 'save-confirm-timeout' : 'save-confirm-missing' };
      return { state: 'succeeded', evidence: result.output.slice(-200) };
    } catch (error) {
      if (error?.code === 'INSTANCE_NOT_RUNNING') return { state: 'skipped', reason: 'stopped' };
      return { state: 'failed', errorCode: error?.code ?? 'INTERNAL' };
    }
  }

  async runSnapshot(schedule, currentPlan) {
    if (!this.snapshotsEnabled) return { state: 'skipped', reason: 'storage-unavailable' };
    const storage = await this.storageProvider();
    if (!storage?.createScheduledSnapshot) return { state: 'skipped', reason: 'storage-unavailable' };
    if (storage.isBusy?.(schedule.instanceId)?.busy) return { state: 'skipped', reason: 'storage-busy' };
    const options = schedule.snapshotOptions ?? {};
    const { retention: retentionPolicy, ...snapshotOptions } = options;
    let snapshot;
    try {
      snapshot = await storage.createScheduledSnapshot(schedule.instanceId, { ...snapshotOptions, stopIfRunning: false, kind: 'scheduled' });
    } catch (error) {
      if (['STORAGE_QUIESCE_UNSUPPORTED', 'INSTANCE_RUNNING'].includes(error?.code)) return { state: 'skipped', reason: 'hot-unavailable' };
      throw error;
    }
    let retention = null;
    if (retentionPolicy && snapshot?.worldId && storage.applyRetention && currentPlan()) {
      retention = await storage.applyRetention(schedule.instanceId, { ...retentionPolicy, keepPreRestore: true },
        { kind: 'scheduled', worldId: snapshot.worldId });
    }
    return { state: 'succeeded', snapshotId: snapshot?.id ?? null, consistency: snapshot?.consistency ?? null, retention };
  }

  reschedule(schedule, result, claimedAt) {
    const finishedAt = Date.now();
    const nextRunAt = nextScheduleOccurrence(schedule.rrule, Math.max(claimedAt, finishedAt), schedule.timezone, schedule.createdAtMs);
    this.db
      .prepare(`UPDATE instance_schedule SET last_run_at_ms = ?, last_result_json = ?,
        next_run_at_ms = CASE WHEN enabled = 1 AND next_run_at_ms = ? AND updated_at_ms = ? THEN ? ELSE next_run_at_ms END WHERE id = ?`)
      .run(finishedAt, JSON.stringify(result), schedule.nextRunAtMs, schedule.updatedAtMs, nextRunAt, schedule.id);
  }
}

function runSummary(run) {
  const reason = /^(?:stopped|plan-updated|hot-unavailable|instance-busy|storage-unavailable|storage-busy(?::[a-z,]+)?|save-confirm-timeout|save-confirm-missing|save-unsupported)$/;
  return {
    state: run.state,
    reason: typeof run.reason === 'string' && reason.test(run.reason) ? run.reason : null,
    errorCode: run.errorCode ?? null,
    snapshotId: run.snapshotId ?? null,
    consistency: run.consistency ?? null,
    retentionSkipped: run.retention?.skipped?.length ?? 0,
  };
}

function mapRow(r) {
  return {
    id: r.id,
    instanceId: r.instance_id,
    kind: r.kind,
    rrule: r.rrule,
    timezone: r.timezone,
    enabled: r.enabled === 1,
    nextRunAtMs: r.next_run_at_ms,
    lastRunAtMs: r.last_run_at_ms,
    lastResult: r.last_result_json ? JSON.parse(r.last_result_json) : null,
    snapshotOptions: r.snapshot_options_json ? JSON.parse(r.snapshot_options_json) : null,
    createdAtMs: r.created_at_ms,
    updatedAtMs: r.updated_at_ms,
  };
}
