import { createHmac, randomBytes } from 'node:crypto';
import { readGuestJson } from '../auth/watch-routes.js';
import { ApiError, ERRORS } from '../core/errors.js';
import { isUuid } from '../core/ids.js';
import { STORAGE_ERRORS } from './errors.js';
import { normalizeRetention } from './retention.js';

const TTL = 5 * 60_000;
const MAX_ITEMS = 4096;
const MAX_PENDING = 256;
const pending = new WeakMap();
const count = value => Number.isSafeInteger(value) && value >= 0;
const stale = STORAGE_ERRORS.RETENTION_STALE;

export async function readScheduledCleanup(req, maxBytes, apply) {
  const body = await readGuestJson(req, Math.min(maxBytes ?? Infinity, 256 * 1024), text => {
    const data = JSON.parse(text, (_, value, context) => {
      // Do not let fractional/underflowing input round to a destructive zero.
      if (typeof value === 'number' && context.source !== String(value)) throw ERRORS.BAD_REQUEST();
      return value;
    });
    // No allowed string contains a colon. Count both levels before accepting
    // the parsed object so a duplicate key cannot silently change a rule.
    if (text.split(':', 10).length !== 1 + Object.keys(data).length + Object.keys(data.policy).length) return null;
    return data;
  });
  const { worldId, policy, token } = body;
  if (!isUuid(worldId) || !policy || typeof policy !== 'object' || Array.isArray(policy) ||
      Object.keys(body).length !== (apply ? 4 : 2) ||
      (apply && (body.confirm !== true || typeof token !== 'string'))) {
    throw ERRORS.BAD_REQUEST('请选择世界并核对定时备份清理参数。');
  }
  const { keepLast, maxAgeMs, maxTotalBytes, protectIds = [] } = policy;
  if (Object.keys(policy).some(key => !['keepLast', 'maxAgeMs', 'maxTotalBytes', 'protectIds'].includes(key)) ||
      !count(keepLast) || (maxAgeMs != null && !count(maxAgeMs)) || (maxTotalBytes != null && !count(maxTotalBytes)) ||
      !Array.isArray(protectIds) || protectIds.length > MAX_ITEMS || !protectIds.every(isUuid) ||
      new Set(protectIds).size !== protectIds.length) {
    throw ERRORS.BAD_REQUEST('请使用非负整数指定保留数量、时长或容量，并核对受保护的备份编号。');
  }
  return { worldId, policy: normalizeRetention({ ...policy, protectIds: protectIds.sort() }), token };
}

// Both passes use the scheduler's evaluator and its page-by-page restore
// protections. The preview requires only the index, even for a missing world.
function evaluate(service, instanceId, { worldId, policy }, now) {
  service.repo.getWorld(instanceId, worldId);
  const rows = [], references = new Set();
  const decisions = service.previewRetention(instanceId, policy, {
    now, worldId, kind: 'scheduled',
    onPage(page, protections) {
      if (rows.length + page.length > MAX_ITEMS) {
        throw new ApiError('STORAGE_RETENTION_LIMIT', '该世界的定时备份超过 4096 份，无法完整预览。', { status: 413 });
      }
      for (const row of page) {
        if (row.instanceId !== instanceId || row.worldId !== worldId || row.kind !== 'scheduled' ||
            row.state !== 'ready' || !isUuid(row.id) || !count(row.createdAtMs) || !count(row.totalBytes)) throw stale();
        if (protections.get(row.id)?.reason === 'referenced-by-restore') references.add(row.id);
        rows.push(row);
      }
    },
  });
  const byId = new Map();
  for (const action of ['keep', 'delete']) {
    for (const { snapshot, reason } of decisions[action]) byId.set(snapshot.id, { action, reason });
  }
  if (byId.size !== rows.length) throw stale();
  // Repository order is createdAtMs DESC, id DESC, also used to select the
  // newest scheduled snapshot independently of more recent manual backups.
  const items = rows.map(({ id, createdAtMs, totalBytes }, index) => {
    const { action, reason } = byId.get(id);
    return { snapshotId: id, createdAtMs, totalBytes, action,
      reason: index === 0 ? 'latest' : references.has(id) ? 'referenced-by-restore' : reason };
  });
  return { rows, references, items, targets: decisions.delete.map(entry => entry.snapshot) };
}

function signature(ticket, sessionId, instanceId, { worldId, policy }, { rows, references, items }) {
  // Bind even a new restore reference on an already protected row and the
  // underlying snapshot identity without disclosing either in the receipt.
  return createHmac('sha256', ticket.key).update(JSON.stringify([
    ticket.evaluatedAtMs, sessionId, instanceId, worldId, policy, items, [...references],
    rows.map(row => [row.manifestSha256, row.totalFiles, row.completedAtMs]),
  ])).digest('hex');
}

function expired(ticket, now) {
  return now < ticket.evaluatedAtMs || now >= ticket.evaluatedAtMs + TTL || performance.now() - ticket.started >= TTL;
}

export function previewScheduled(service, instanceId, sessionId, input) {
  const evaluatedAtMs = service.snapshots.now();
  const ticket = { evaluatedAtMs, started: performance.now(), key: randomBytes(32), sessionId, instanceId, worldId: input.worldId };
  const plan = evaluate(service, instanceId, input, evaluatedAtMs);
  const token = signature(ticket, sessionId, instanceId, input, plan);
  // Keep only bounded, single-use secrets, never snapshot lists or paths.
  const tickets = pending.get(service) ?? new Map();
  for (const [id, entry] of tickets) if (expired(entry, evaluatedAtMs)) tickets.delete(id);
  if (tickets.size >= MAX_PENDING) tickets.delete(tickets.keys().next().value);
  tickets.set(token, ticket);
  pending.set(service, tickets);
  return { worldId: input.worldId, evaluatedAtMs, expiresAtMs: evaluatedAtMs + TTL, token, items: plan.items };
}

export async function applyScheduled(service, instanceId, sessionId, input, authorize) {
  const { worldId, token } = input;
  const tickets = pending.get(service);
  const ticket = tickets?.get(token);
  if (!ticket || ticket.sessionId !== sessionId || ticket.instanceId !== instanceId || ticket.worldId !== worldId) throw stale();
  // Consume before the first await, including zero deletes and all-skipped
  // results. A lost response must never authorize a second deletion pass.
  tickets.delete(token);
  return service.cleanScheduled(instanceId, () => {
    const now = service.snapshots.now();
    if (expired(ticket, now)) throw stale();
    let plan;
    try { plan = evaluate(service, instanceId, input, now); }
    catch (error) {
      if (['STORAGE_INVALID_WORLD', 'STORAGE_RETENTION_LIMIT'].includes(error?.code)) throw stale();
      throw error;
    }
    if (signature(ticket, sessionId, instanceId, input, plan) !== token || expired(ticket, service.snapshots.now())) throw stale();
    return { worldId, targets: plan.targets };
  }, authorize);
}
