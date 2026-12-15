import type { ApiClient } from "../../api/client";
import { ApiError, NetworkError } from "../../api/errors";
import { matchesPartial, resumable } from "./ResumePartial";
import type { PartialItem, ResumePlan } from "./types";

export const batchLimit = 6;
export type Review = { item: PartialItem; plan: ResumePlan; problem?: never; retryable?: never } |
  { item: PartialItem; plan?: never; problem: string; retryable?: true };
export type Receipt = "waiting" | "sending" | "busy" | "tracking" | "queued" | "changed" | "expired" | "lookup" | "limited" | "unknown" | "notSent";

function denied(error: unknown) {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}
function unavailable(error: unknown) {
  return error instanceof ApiError && error.status === 502 && error.code === "RESUME_LOOKUP_FAILED";
}

// Older backends return only the lookup code. Newer ones can distinguish a
// temporary read failure from a rejected source, invalid file or cooldown.
function temporaryLookup(error: unknown) {
  if (error instanceof NetworkError) return true;
  if (!(error instanceof ApiError) || !unavailable(error) || error.retryAfterMs) return false;
  if (error.details === null) return true;
  const { reason, upstreamStatus, retryAfterMs } = error.details;
  if (retryAfterMs !== undefined) return false;
  if (reason === "http") return typeof upstreamStatus === "number" && [408, 500, 502, 503, 504].includes(upstreamStatus);
  return upstreamStatus === undefined && (reason === "network" || reason === "timeout" || reason === "dns");
}

function validate(items: PartialItem[], reviews?: Review[]) {
  if (!items.length || items.length > batchLimit || (reviews && reviews.length !== items.length)) throw new Error();
  const ids = new Set<string>();
  const receipts = new Set<string>();
  for (const [index, item] of items.entries()) {
    if (typeof item?.id !== "string" || !/^[a-f0-9]{64}$/.test(item.id) || ids.has(item.id) ||
        !Number.isSafeInteger(item.bytes) || !Number.isSafeInteger(item.total) || !resumable(item) ||
        !Number.isSafeInteger(item.lastWriteMs) || item.lastWriteMs < 0 ||
        !Number.isSafeInteger(item.expiresAtMs) || item.expiresAtMs <= item.lastWriteMs || item.expiresAtMs > 8.64e15) throw new Error();
    ids.add(item.id);
    if (!reviews) continue;
    const row = reviews[index]!;
    if (row.item.id !== item.id || row.item.kind !== item.kind || row.item.resumeKind !== item.resumeKind ||
        row.item.bytes !== item.bytes || row.item.total !== item.total ||
        row.item.lastWriteMs !== item.lastWriteMs || row.item.expiresAtMs !== item.expiresAtMs) throw new Error();
    if (row.plan !== undefined) {
      const { plan } = row;
      if (row.problem !== undefined || row.retryable !== undefined || !matchesPartial(plan, item) ||
          plan.expiresAtMs <= item.lastWriteMs || plan.expiresAtMs > item.expiresAtMs ||
          receipts.has(plan.fingerprint)) throw new Error();
      receipts.add(plan.fingerprint);
    } else if (typeof row.problem !== "string" || !row.problem.trim() ||
        (row.retryable !== undefined && row.retryable !== true)) throw new Error();
  }
}

export async function checkBatch(client: ApiClient, items: PartialItem[], signal: AbortSignal,
  progress: (checked: number) => void): Promise<Review[]> {
  return lookup(client, items, signal, progress);
}

export async function recheckFailed(client: ApiClient, reviews: Review[], signal: AbortSignal,
  progress: (checked: number) => void): Promise<Review[]> {
  return lookup(client, reviews.map(row => row.item), signal, progress, reviews);
}

// Keep original slots even when only a subset needs work. A review never
// submits an operation. The dialog owns the server clock and snapshot lifetime.
async function lookup(client: ApiClient, items: PartialItem[], signal: AbortSignal,
  progress: (checked: number) => void, previous?: Review[]): Promise<Review[]> {
  signal.throwIfAborted();
  validate(items, previous);
  const reviews = previous?.slice() ?? [];
  const slots = items.flatMap((_, i) => !previous || previous[i]?.retryable === true ? [i] : []);
  if (!slots.length) return reviews;
  // Pin the requested IDs and progress before either worker yields. Never
  // follow an in-place edit to a different checkpoint while waiting for a slot.
  const selected = items.map(item => ({ ...item }));
  const group = new AbortController();
  let cancel!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => { group.abort(signal.reason); reject(signal.reason); };
    signal.addEventListener("abort", cancel, { once: true });
  });
  let index = 0;
  let checked = 0;
  let limited = false;
  const busy = "核对请求较多，请稍后再试";

  async function check(item: PartialItem): Promise<Review> {
    try {
      const { plan } = await client.planTransferPartial(item.id, group.signal);
      if (matchesPartial(plan, item) && plan.expiresAtMs > item.lastWriteMs) {
        return { item, plan: { ...plan, expiresAtMs: Math.min(item.expiresAtMs, plan.expiresAtMs) } };
      }
      return { item, problem: "版本或进度不匹配，请刷新断点" };
    } catch (error) {
      group.signal.throwIfAborted();
      if (denied(error)) {
        group.abort(error);
        throw error;
      }
      if (error instanceof ApiError && (error.status === 429 || error.details?.upstreamStatus === 429)) {
        limited = true;
        return { item, problem: busy };
      }
      if (temporaryLookup(error)) {
        return { item, retryable: true, problem: error instanceof NetworkError
          ? "无法连接后台，请检查网络后重试" : "暂时无法查询官方版本，请稍后重试" };
      }
      return { item, problem: "未能核对，请刷新断点或从原入口重选" };
    }
  }

  async function worker() {
    while (!group.signal.aborted && !limited && index < slots.length) {
      const slot = slots[index++]!;
      const row = await check(selected[slot]!);
      group.signal.throwIfAborted();
      reviews[slot] = row;
      progress(++checked);
    }
  }

  try {
    await Promise.race([Promise.all([worker(), worker()]), cancelled]);
    signal.throwIfAborted();
    if (limited) {
      // Cover unstarted slots and temporary failures on either side of the 429.
      for (const [position, slot] of slots.entries()) {
        const row = position < index ? reviews[slot] : undefined;
        if (!row || row.retryable) reviews[slot] = { item: selected[slot]!, problem: row?.problem ?? busy };
      }
    }
    validate(items, reviews);
    return reviews;
  } catch (error) {
    group.abort(error);
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

function waitForQueue(signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const timer = window.setTimeout(end, 1500);
    signal.addEventListener("abort", end, { once: true });
    function end() {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", end);
      resolve();
    }
  });
}

function rejection(error: unknown): Receipt {
  if (unavailable(error)) return "lookup";
  if (!(error instanceof ApiError)) return "unknown";
  if (error.status === 409 && ["CORE_LIBRARY_BUSY", "JAVA_PROVISION_BUSY"].includes(error.code)) return "busy";
  if ([400, 404, 409].includes(error.status)) return "changed";
  if (error.status === 429 && error.code === "RATE_LIMITED") return "limited";
  return "unknown";
}

// Each library accepts one task at a time. Only follow the IDs received
// from this batch. Never resubmit if an acknowledgment could have been lost.
export async function queueBatch(client: ApiClient, plans: ResumePlan[], signal: AbortSignal,
  now: () => number, active: (id: string) => boolean, record: (index: number, receipt: Receipt) => void) {
  const occupied = new Map<ResumePlan["kind"], string>();
  const remaining = new Set(plans.keys());
  function skip(receipt: Receipt, kind?: ResumePlan["kind"]) {
    for (const i of remaining) {
      if (kind && plans[i]!.kind !== kind) continue;
      remaining.delete(i);
      record(i, receipt);
    }
  }

  while (remaining.size && !signal.aborted && !document.hidden) {
    for (const index of remaining) {
      if (plans[index]!.expiresAtMs <= now()) {
        remaining.delete(index);
        record(index, "expired");
      }
    }
    if (!remaining.size) return;
    const index = [...remaining].find(i => !occupied.has(plans[i]!.kind));
    if (index === undefined) {
      // The download page already polls for active tasks. Read a receipt
      // only when it drops out or hasn't appeared in that list yet.
      await waitForQueue(signal);
      for (const [kind, id] of occupied) {
        if (signal.aborted || document.hidden) return;
        if (active(id) || ![...remaining].some(i => plans[i]!.kind === kind)) continue;
        try {
          const { operation } = await client.getOperation(id, signal);
          if (signal.aborted) return;
          if (!operation || operation.id !== id) throw new Error();
          if (["queued", "running"].includes(operation.state)) continue;
          if (!["succeeded", "failed", "cancelled"].includes(operation.state)) throw new Error();
          if (operation.state === "cancelled") skip("notSent", kind);
          occupied.delete(kind);
        } catch (error) {
          if (signal.aborted) return;
          if (denied(error)) throw error;
          skip("tracking", kind);
        }
      }
      continue;
    }

    const plan = plans[index]!;
    remaining.delete(index);
    record(index, "sending");
    try {
      const { operation } = await client.resumeTransferPartial(plan.id, plan.fingerprint, signal);
      if (signal.aborted) return;
      if (typeof operation?.id !== "string" || !operation.id) throw new Error();
      occupied.set(plan.kind, operation.id);
      record(index, "queued");
    } catch (error) {
      if (signal.aborted) return;
      if (denied(error)) throw error;
      const receipt = rejection(error);
      record(index, receipt);
      if (receipt === "busy") skip("busy", plan.kind);
      if (receipt === "limited" || receipt === "unknown") skip("notSent");
    }
  }
}
