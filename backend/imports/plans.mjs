/**
 * Short-lived, one-time import plans.
 *
 * The HTTP API never accepts an arbitrary client path for commit: inspect
 * stores the validated plan (including the real archive path and its sha256)
 * under a planId. Commit must present that id, confirm=true and a target
 * instanceId; archive bytes are re-hashed before any work starts.
 */

import { randomUUID } from "node:crypto";

const TTL_MS = 30 * 60 * 1000;
const MAX_PLANS = 50;
const plans = new Map();
const resources = new WeakMap();

export function releasePlan(plan) {
  const dispose = resources.get(plan);
  if (!dispose) return;
  resources.delete(plan);
  void Promise.resolve().then(dispose).catch(() => {});
}

function discard(id) {
  const entry = plans.get(id);
  if (!entry) return;
  plans.delete(id);
  clearTimeout(entry.timer);
  releasePlan(entry.record);
}

function prune(now = Date.now()) {
  for (const [id, entry] of plans) {
    if (entry.record.expiresAtMs <= now) discard(id);
  }
  while (plans.size >= MAX_PLANS) {
    const oldest = [...plans.entries()].sort((a, b) => a[1].record.createdAtMs - b[1].record.createdAtMs)[0];
    if (!oldest) break;
    discard(oldest[0]);
  }
}

export class PlanError extends Error {
  constructor(code, message, detail = undefined) {
    super(message);
    this.name = "PlanError";
    this.code = code;
    this.detail = detail;
  }
}

export function putPlan(plan, { owner = null, dispose } = {}) {
  prune();
  const planId = randomUUID();
  const now = Date.now();
  const record = {
    ...plan,
    planId,
    createdAtMs: now,
    expiresAtMs: now + TTL_MS,
  };
  if (dispose && owner !== null) {
    for (const [id, entry] of plans) {
      if (entry.owner === owner) discard(id);
    }
  }
  if (dispose) resources.set(record, dispose);
  const timer = dispose ? setTimeout(() => discard(planId), TTL_MS).unref() : null;
  plans.set(planId, { record, owner, timer });
  return record;
}

export function takePlan(planId, owner) {
  prune();
  const entry = plans.get(planId);
  if (!entry || (entry.owner !== null && entry.owner !== owner)) {
    throw new PlanError("IMPORT_PLAN_NOT_FOUND", "导入计划不存在或已过期，请重新 inspect");
  }
  plans.delete(planId);
  clearTimeout(entry.timer);
  return entry.record;
}

export function planCount() {
  prune();
  return plans.size;
}
