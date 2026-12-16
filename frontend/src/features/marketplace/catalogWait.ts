import { createReadWait } from "../readWait";
import type { ApiClient } from "../../api/client";
import type { ComponentPlan } from "../../api/types";
import { ApiError, isRateLimited, isUnauthorized } from "../../api/errors";
import { describeCatalog, type CatalogFeedback } from "../transfers/catalogFeedback";

export { retryTime } from "../readWait";
const catalog = createReadWait();
export const { cooldown, useWait: useMarketplaceWait } = catalog;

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
  catalog.remember(api, wait);
}
