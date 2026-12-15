import type { ScheduledCleanupInput, ScheduledCleanupItem, ScheduledCleanupResult, ScheduledCleanupReview } from "../../api/types";

const reasons = {
  latest: "最新一份自动备份",
  "referenced-by-restore": "恢复记录正在引用",
  protected: "受保护",
  "keep-last": "在保留份数内",
  "within-age": "在保留天数内",
  expired: "已超过保留时间",
  "over-capacity": "超过容量上限",
  "excess-count": "超过保留份数",
} satisfies Record<ScheduledCleanupItem["reason"], string>;

export const cleanupReason = (item: ScheduledCleanupItem) => reasons[item.reason];
const deletionReasons = new Set(["expired", "over-capacity", "excess-count"]);
const validInt = (n: number) => Number.isSafeInteger(n) && n >= 0;
const validTime = (ms: number) => validInt(ms) && Number.isFinite(new Date(ms).getTime());
const validText = (x: string) => typeof x === "string" && x.trim().length > 0;

export interface CleanupPlan {
  input: ScheduledCleanupInput;
  token: string;
  expires: number;
  removing: ScheduledCleanupItem[];
  keeping: ScheduledCleanupItem[];
  bytes: number;
}

// 仅接受完整、可解释的清单。以服务端有效时长减去请求耗时，避免本机时区或时钟偏移。
export function cleanupPlan(input: ScheduledCleanupInput, review: ScheduledCleanupReview, started: number): CleanupPlan | null {
  if (!review || review.worldId !== input.worldId || !validText(review.token) || !Array.isArray(review.items)
    || !validTime(review.evaluatedAtMs) || !validTime(review.expiresAtMs) || review.expiresAtMs <= review.evaluatedAtMs) return null;
  const ids = new Set<string>();
  const removing: ScheduledCleanupItem[] = [];
  const keeping: ScheduledCleanupItem[] = [];
  let bytes = 0;
  const protectedIds = new Set(input.policy.protectIds);
  for (const item of review.items) {
    if (!item || !validText(item.snapshotId) || ids.has(item.snapshotId) || !validInt(item.totalBytes)
      || !validTime(item.createdAtMs) || typeof item.reason !== "string" || !Object.hasOwn(reasons, item.reason)
      || item.action !== (deletionReasons.has(item.reason) ? "delete" : "keep")) return null;
    ids.add(item.snapshotId);
    if (item.action === "delete") {
      if (protectedIds.has(item.snapshotId)) return null;
      removing.push(item);
      bytes += item.totalBytes;
    } else keeping.push(item);
  }
  if (!Number.isSafeInteger(bytes) || (removing.length > 0 && !keeping.length)) return null;
  const newest = (a: ScheduledCleanupItem, b: ScheduledCleanupItem) => b.createdAtMs - a.createdAtMs;
  removing.sort(newest);
  keeping.sort(newest);
  if (keeping.length && (keeping[0]?.reason !== "latest" || keeping.slice(1).some(item => item.reason === "latest"))) return null;
  if (removing[0] && keeping[0] && removing[0].createdAtMs > keeping[0].createdAtMs) return null;
  return { input, token: review.token, expires: started + (review.expiresAtMs - review.evaluatedAtMs), removing, keeping, bytes };
}

// 成功和跳过必须恰好覆盖用户确认过的全部备份，缺失或重复均按结果未确认处理。
export function cleanupComplete(plan: CleanupPlan, result: ScheduledCleanupResult) {
  if (!result || result.worldId !== plan.input.worldId || !Array.isArray(result.deletedIds) || !Array.isArray(result.skipped)) return false;
  const pending = new Set(plan.removing.map(row => row.snapshotId));
  return result.deletedIds.every(id => pending.delete(id))
    && result.skipped.every(row => row && validText(row.code) && pending.delete(row.snapshotId))
    && pending.size === 0;
}
