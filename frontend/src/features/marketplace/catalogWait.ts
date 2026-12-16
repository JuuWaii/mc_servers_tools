import { useCallback, useSyncExternalStore } from "react";
import type { ApiClient } from "../../api/client";
import type { ComponentPlan } from "../../api/types";
import { ApiError, isRateLimited, isUnauthorized } from "../../api/errors";
import { describeCatalog, type CatalogFeedback } from "../transfers/catalogFeedback";

// Store only the deadline for this client's official catalog reads. Never
// retain queries, selections, server addresses or credentials in the store.
type Pause = { until: number; listeners: Set<() => void>; timer?: ReturnType<typeof setTimeout> };
const pauses = new WeakMap<ApiClient, Pause>();

function pauseFor(api: ApiClient) {
  let pause = pauses.get(api);
  if (!pause) {
    pause = { until: 0, listeners: new Set() };
    pauses.set(api, pause);
  }
  return pause;
}

function schedule(pause: Pause) {
  clearTimeout(pause.timer);
  if (!pause.listeners.size || !pause.until) return;
  const left = pause.until - Date.now();
  if (left > 0) {
    pause.timer = setTimeout(() => schedule(pause), Math.min(left, 2_147_483_647));
  } else {
    pause.until = 0;
    pause.listeners.forEach(update => update());
  }
}

export function cooldown(api: ApiClient) {
  const deadline = pauses.get(api)?.until ?? 0;
  return deadline > Date.now() ? deadline : 0;
}

export function useMarketplaceWait(api: ApiClient) {
  const subscribe = useCallback((update: () => void) => {
    const pause = pauseFor(api);
    pause.listeners.add(update);
    schedule(pause);
    return () => {
      pause.listeners.delete(update);
      if (!pause.listeners.size) clearTimeout(pause.timer);
    };
  }, [api]);
  return useSyncExternalStore(subscribe, () => cooldown(api));
}

export class BlockedCatalog extends Error {
  constructor(readonly feedback: CatalogFeedback) {
    super(feedback.hint);
  }
}

export class WaitingForCatalog extends Error {
  constructor() { super("Modrinth 暂时限制了请求。请稍后手动重试。"); }
}

export function modrinthDetails(details: Record<string, unknown> | null | undefined) {
  return details?.source === "modrinth" ? describeCatalog(details) : null;
}

// Read failures may arrive as an HTTP 200 plan. Do this before pinning
// its file so a missing upstream response is not reported as version drift.
export function checkCatalogPlan(plan: ComponentPlan) {
  if (plan.source !== "modrinth" || plan.installable !== false || plan.project) return;
  for (const blocker of plan.blockers ?? []) {
    const feedback = modrinthDetails(blocker.details);
    if (feedback) throw new BlockedCatalog(feedback);
  }
}

export function deniedCatalogRead(error: unknown) {
  return isUnauthorized(error) || (error instanceof ApiError && error.code === "AUTH_RATE_LIMITED");
}

export function metadataProblem(error: unknown) {
  if (error instanceof BlockedCatalog) return error.feedback;
  if (!(error instanceof ApiError) || deniedCatalogRead(error)) return null;
  return modrinthDetails(error.details);
}

export function rememberWait(api: ApiClient, error: unknown) {
  // A login throttle still protects the local API. It must not be labelled
  // as an upstream failure or offered as a retryable component plan.
  if (isUnauthorized(error) && !(error instanceof ApiError && error.code === "AUTH_RATE_LIMITED")) return;
  const hint = metadataProblem(error);
  const wait = Math.max(hint?.wait ?? 0, error instanceof ApiError ? (error.retryAfterMs ??
    (isRateLimited(error) || error.code === "RATE_LIMIT" || error.code === "RATE_LIMITED" ? 60_000 : 0)) : 0);
  if (!Number.isFinite(wait) || wait <= 0) return;
  const pause = pauseFor(api);
  pause.until = Math.max(pause.until, Math.min(8.64e15, Date.now() + wait));
  schedule(pause);
  pause.listeners.forEach(update => update());
}

export function retryTime(until: number) {
  if (until - Date.now() > 86_400_000) return "需要等待超过一天，请稍后再试。";
  const time = new Date(Math.ceil(until / 1000) * 1000);
  const day = time.toDateString() === new Date().toDateString() ? "" : "明天 ";
  return "请在 " + day + time.toLocaleTimeString("zh-CN", { hour12: false }) + " 后手动重试。";
}
