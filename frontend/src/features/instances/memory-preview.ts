import type { MemoryPreview, MemoryPreviewItem } from "../../api/types";

export const MAX_SERVERS = 16;

const amount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

function hasHeap(item: Pick<MemoryPreviewItem, "initialMiB" | "maxMiB" | "nativeMiB" | "requestedMiB">) {
  return amount(item.initialMiB) && amount(item.maxMiB) && amount(item.nativeMiB) && amount(item.requestedMiB) &&
    item.initialMiB > 0 && item.maxMiB >= item.initialMiB && item.requestedMiB === item.maxMiB + item.nativeMiB;
}

// Never label a stale response with the names of a different selection.
// Check the accounting, but leave all heap sizing and admission to the backend.
export function consistentPreview(data: MemoryPreview, ids: readonly string[]) {
  if (!amount(data?.sampledAtMs) || data.sampledAtMs === 0 || !Number.isFinite(new Date(data.sampledAtMs).getTime()) ||
      !amount(data.budget?.budgetMiB) || !amount(data.budget.systemReserveMiB) || !amount(data.budget.otherCommittedMiB) ||
      !Array.isArray(data.items) || data.items.length !== ids.length || !ids.length || ids.length > MAX_SERVERS ||
      new Set(ids).size !== ids.length) return false;
  let remaining = data.budget.budgetMiB;
  let minimum = 0;
  const eligible: MemoryPreviewItem[] = [];
  for (const [index, item] of data.items.entries()) {
    if (!item || item.instanceId !== ids[index] || item.budgetMiB !== remaining ||
        (item.mode !== "auto" && item.mode !== "manual")) return false;
    if (item.status === "fits" || item.status === "insufficient-memory") {
      if (!hasHeap(item) || !amount(item.requestedMiB) || !amount(item.minimumRequiredMiB) || !item.minimumRequiredMiB ||
          item.shortfallMiB !== Math.max(0, item.requestedMiB - remaining) ||
          (item.shortfallMiB === 0) !== (item.status === "fits")) return false;
      if (item.status === "fits") remaining -= item.requestedMiB;
      minimum += item.minimumRequiredMiB;
      eligible.push(item);
    } else if ((item.status !== "java-binding" && item.status !== "not-stopped") ||
        [item.requestedMiB, item.shortfallMiB, item.minimumRequiredMiB, item.initialMiB, item.maxMiB, item.nativeMiB]
          .some(n => n !== null)) return false;
    if (remaining !== item.remainingMiB) return false;
  }
  const plan = data.balanced;
  if (remaining !== data.remainingMiB || !Array.isArray(plan?.items) || plan.count !== eligible.length ||
      !amount(plan.minimumRequiredMiB) || plan.minimumRequiredMiB !== minimum ||
      plan.shortfallMiB !== Math.max(0, minimum - data.budget.budgetMiB)) return false;
  if (plan.shortfallMiB || !eligible.length) return !plan.items.length && plan.remainingMiB === null;
  if (plan.items.length !== eligible.length) return false;
  let balance = data.budget.budgetMiB;
  for (const [index, item] of plan.items.entries()) {
    const target = eligible[index]!;
    if (!item || item.instanceId !== target.instanceId || !hasHeap(item) ||
        item.requestedMiB < target.minimumRequiredMiB! || item.requestedMiB > balance) return false;
    balance -= item.requestedMiB;
  }
  return plan.remainingMiB === balance;
}

const format = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 });
export const mib = (n: number) => format.format(n) + " MiB";

export function changeOrder(ids: string[], id: string, offset: -1 | 1) {
  const index = ids.indexOf(id);
  const target = index + offset;
  if (index < 0 || target < 0 || target >= ids.length) return ids;
  const next = [...ids];
  next.splice(index, 1);
  next.splice(target, 0, id);
  return next;
}
