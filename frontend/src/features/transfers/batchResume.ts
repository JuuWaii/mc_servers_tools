import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import { matchesPartial } from "./ResumePartial";
import type { PartialItem, ResumePlan } from "./types";

export const batchLimit = 6;
export type Review = { item: PartialItem; plan: ResumePlan; problem?: never } |
  { item: PartialItem; plan?: never; problem: string };
export type Receipt = "waiting" | "sending" | "busy" | "tracking" | "queued" | "changed" | "expired" | "lookup" | "limited" | "unknown" | "notSent";

function denied(error: unknown) {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}
function unavailable(error: unknown) {
  return error instanceof ApiError && error.status === 502 && error.code === "RESUME_LOOKUP_FAILED";
}

// Keep display order independent of lookup latency. Each response belongs
// to one exact checkpoint. A review never submits an operation.
export async function checkBatch(client: ApiClient, items: PartialItem[], signal: AbortSignal,
  progress: (checked: number) => void): Promise<Review[]> {
  if (!items.length || items.length > batchLimit || new Set(items.map(item => item.id)).size !== items.length) throw new Error();
  const reviews: Review[] = [];
  let index = 0;
  let checked = 0;
  let limited = false;

  async function check(item: PartialItem): Promise<Review> {
    if (limited) return { item, problem: "核对请求较多，请稍后再试" };
    try {
      const { plan } = await client.planTransferPartial(item.id, signal);
      if (matchesPartial(plan, item)) {
        return { item, plan: { ...plan, expiresAtMs: Math.min(item.expiresAtMs, plan.expiresAtMs) } };
      }
      return { item, problem: "版本或进度不匹配，请刷新断点" };
    } catch (error) {
      if (signal.aborted || denied(error)) throw error;
      if (error instanceof ApiError && error.status === 429) limited = true;
      return { item, problem: unavailable(error) ? "暂时无法查询官方版本，请稍后重试" :
        limited ? "核对请求较多，请稍后再试" : "未能核对，请刷新断点或从原入口重选" };
    }
  }

  async function worker() {
    while (!signal.aborted && index < items.length) {
      const slot = index++;
      reviews[slot] = await check(items[slot]!);
      if (!signal.aborted) progress(++checked);
    }
  }
  await Promise.all([worker(), worker()]);
  signal.throwIfAborted();
  const tokens = reviews.flatMap(row => row.plan ? [row.plan.fingerprint] : []);
  if (tokens.length !== new Set(tokens).size) throw new Error();
  return reviews;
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
