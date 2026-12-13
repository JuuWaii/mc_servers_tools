import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { ERRORS } from '../core/errors.js';
import { isUuid } from '../core/ids.js';
import { CORES } from '../runtime/instance-service.js';

const MINUTE = 60_000;
const MAX_INVITATIONS = 32;
const digest = value => createHash('sha256').update(value, 'ascii').digest();
const invalid = () => ERRORS.UNAUTHORIZED('临时看板凭证无效或已过期');
const live = row => row && row.deletedAtMs == null && Number.isSafeInteger(row.createdAtMs);
const states = new Set(['running', 'starting', 'stopping', 'stopped']);
const count = n => Number.isInteger(n) && n >= 0 && n <= 0x7fffffff ? n : null;

// Names are user-entered. Do not expose obvious addresses, paths, identifiers,
// credentials or control characters from legacy imports as display names.
function displayName(value, port) {
  if (typeof value !== 'string' || !value.trim() || value.length > 80 ||
      (Number.isInteger(port) && value.includes(String(port))) ||
      /[\p{C}\/\\:@]|\d+\.\d+\.\d+\.\d+|[a-f\d]{4}(?:[\s-]*[a-f\d]{4}){3}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}/iu.test(value)) {
    return '服务器';
  }
  return value.trim();
}

export function projectWatchItem(row, sample, now) {
  let state = states.has(row.state) ? row.state : 'unknown';
  if (sample?.stopping) state = 'stopping';
  else if ((state === 'running' && !sample) || (state === 'stopped' && sample)) state = 'unknown';
  const started = sample?.startedAtMs;
  const running = state === 'running';
  return {
    name: displayName(row.name, row.port),
    core: CORES.includes(row.core) ? row.core : 'unknown',
    mcVersion: typeof row.mcVersion === 'string' && /^\d{1,4}\.\d{1,3}(?:\.\d{1,3})?$/.test(row.mcVersion)
      ? row.mcVersion : 'unknown',
    state,
    playersOnline: running ? count(sample?.online) : null,
    playersMax: running ? count(sample?.max) : null,
    uptimeSeconds: running && Number.isSafeInteger(started) && started > 0 && started <= now
      ? Math.floor((now - started) / 1000) : null,
    tps: null,
  };
}

function spend(window, now, limit) {
  if (now >= window.until) {
    window.until = now + MINUTE;
    window.used = 0;
  }
  if (window.used >= limit) throw ERRORS.RATE_LIMITED();
  window.used++;
}

// No database, session creation, event publication or polling. All transitions,
// including consumption of a pending code, complete synchronously.
export class WatchService {
  #entries = new Map();
  #redeems = { until: 0 };
  #failedReads = { until: 0 };
  #instances;
  #processes;
  #now;
  #onIssue;

  constructor({ instances, processManager, now = Date.now, onIssue }) {
    this.#onIssue = onIssue;
    this.#instances = instances;
    this.#processes = processManager;
    this.#now = now;
  }

  #prune(now) {
    for (const [id, grant] of this.#entries) {
      if (grant.expiresAtMs <= now) this.#entries.delete(id);
    }
  }

  #rows(grant) {
    const rows = grant.targets.map(target => this.#instances.get(target.id));
    if (rows.some((row, i) => !live(row) || row.id !== grant.targets[i].id ||
        row.createdAtMs !== grant.targets[i].createdAtMs)) {
      this.#entries.delete(grant.id);
      return null;
    }
    return rows;
  }

  #find(state, secret, now) {
    this.#prune(now);
    const hash = digest(secret);
    for (const grant of this.#entries.values()) {
      if (grant.state === state && timingSafeEqual(hash, grant.hash)) return grant;
    }
    return null;
  }

  issue(body) {
    const { instanceIds, durationMinutes } = body;
    if (Object.keys(body).length !== 2 || !Array.isArray(instanceIds) ||
        instanceIds.length < 1 || instanceIds.length > 12 || !instanceIds.every(isUuid) ||
        new Set(instanceIds.map(id => id.toLowerCase())).size !== instanceIds.length ||
        ![15, 60, 720].includes(durationMinutes)) {
      throw ERRORS.BAD_REQUEST('请选择 1 至 12 台不同的服务器和有效查看时长');
    }
    const targets = instanceIds.map(id => {
      const row = this.#instances.get(id);
      if (!live(row) || row.id !== id) throw ERRORS.INSTANCE_NOT_FOUND();
      return { id, createdAtMs: row.createdAtMs };
    });
    const now = this.#now();
    this.#prune(now);
    if (this.#entries.size >= MAX_INVITATIONS) this.list(); // discard deleted targets before enforcing capacity
    if (this.#entries.size >= MAX_INVITATIONS) throw ERRORS.RATE_LIMITED('请先撤销不再使用的看板邀请');
    const id = randomUUID();
    const code = randomBytes(8).toString('hex').toUpperCase();
    const expiresAtMs = now + 5 * MINUTE;
    this.#entries.set(id, { id, targets, state: 'pending', createdAtMs: now, expiresAtMs, durationMinutes, hash: digest(code) });
    this.#onIssue?.();
    return { id, code, expiresAtMs, durationMinutes };
  }

  list() {
    this.#prune(this.#now());
    const items = [];
    for (const grant of this.#entries.values()) {
      if (!this.#rows(grant)) continue;
      const { id, targets, state, createdAtMs, expiresAtMs, durationMinutes } = grant;
      items.push({ id, instanceIds: targets.map(target => target.id), state, createdAtMs, expiresAtMs, durationMinutes });
    }
    return { items };
  }

  revoke(id) {
    this.#prune(this.#now());
    if (!this.#entries.delete(id)) throw ERRORS.NOT_FOUND('邀请不存在或已失效');
    return { revoked: true };
  }

  redeem(body) {
    const now = this.#now();
    spend(this.#redeems, now, 20);
    if (Object.keys(body).length !== 1 || typeof body.code !== 'string' ||
        !/^[0-9a-fA-F\s-]{16,64}$/.test(body.code)) throw invalid();
    const code = body.code.replace(/[\s-]/g, '').toUpperCase();
    if (code.length !== 16) throw invalid();
    const grant = this.#find('pending', code, now);
    if (!grant || !this.#rows(grant)) throw invalid();
    const token = randomBytes(32).toString('hex');
    grant.hash = digest(token);
    grant.state = 'active';
    grant.expiresAtMs = now + grant.durationMinutes * MINUTE;
    grant.reads = { until: 0 };
    return { token, expiresAtMs: grant.expiresAtMs };
  }

  // The local timer sees only target identities, never the invitation, viewer
  // or the submitted credential. Hidden or abandoned boards stop consuming samples.
  samplingPlan() {
    const now = this.#now();
    this.#prune(now);
    const targets = [];
    for (const grant of this.#entries.values()) {
      if (grant.state !== 'active' || grant.lastReadAtMs == null ||
          grant.lastReadAtMs > now || now - grant.lastReadAtMs >= 35_000) continue;
      targets.push(...grant.targets.map(({ id, createdAtMs }) => ({ id, createdAtMs })));
    }
    return { hasGrants: this.#entries.size > 0, targets };
  }

  status(header) {
    const sampledAtMs = this.#now();
    const token = /^Bearer ([0-9a-f]{64})$/.exec(header)?.[1];
    const grant = token && this.#find('active', token, sampledAtMs);
    if (!grant) {
      spend(this.#failedReads, sampledAtMs, 60);
      throw invalid();
    }
    spend(grant.reads, sampledAtMs, 60);
    const rows = this.#rows(grant);
    if (!rows) throw invalid();
    grant.lastReadAtMs = sampledAtMs;
    const items = rows.map(row => projectWatchItem(row, this.#processes.watchSnapshot(row.id, sampledAtMs), sampledAtMs));
    return { sampledAtMs, expiresAtMs: grant.expiresAtMs, items };
  }
}
