import type { AvailableComponentUpdate, ComponentPlan, ComponentRecord, ComponentUpdate } from "../../api/types";

const publicId = /^[a-zA-Z0-9]{8}$/;

export function linkedComponents(components: ComponentRecord[]) {
  const seen = new Set<string>();
  return components.filter(c => {
    const kind = c.kind ?? c.type;
    if (c.source !== "modrinth" || c.removalPending || (kind !== "mod" && kind !== "plugin") ||
        typeof c.project?.id !== "string" || !publicId.test(c.project.id) ||
        typeof c.id !== "string" || !/^[a-zA-Z0-9:_-][a-zA-Z0-9:._-]*$/.test(c.id) || seen.has(c.id)) return false;
    seen.add(c.id);
    return true;
  });
}

export function installedVersion(component: ComponentRecord) {
  return component.artifactVersion ?? component.version;
}

// Only the backend can establish release order and compatibility. The client
// binds that verdict to the displayed record, never inferring order from names.
export function matchesUpdate(component: ComponentRecord, update: AvailableComponentUpdate) {
  const { candidate: next, currentSha256 } = update;
  const current = installedVersion(component);
  const hashes = component.artifact?.hashes as { sha512?: unknown } | null;
  const upstream = component.artifact?.upstream as { versionId?: unknown; projectId?: unknown } | null;
  return component.source === "modrinth" && component.id === update.componentId &&
    typeof currentSha256 === "string" && /^[a-f0-9]{64}$/.test(currentSha256) && currentSha256 === component.sha256 &&
    next && next.projectId === component.project?.id && typeof next.versionId === "string" && publicId.test(next.versionId) &&
    typeof next.sha512 === "string" && /^[a-f0-9]{128}$/.test(next.sha512) &&
    Number.isSafeInteger(next.size) && next.size > 0 && typeof next.publishedAt === "string" &&
    /^\d{4}-\d\d-\d\dT/.test(next.publishedAt) && Number.isFinite(Date.parse(next.publishedAt)) &&
    typeof current === "string" && current.trim().length > 0 && typeof next.version === "string" && next.version.trim().length > 0 &&
    !/[\p{Cc}\p{Cf}]/u.test(next.version) && next.version.trim() !== current.trim() &&
    (!upstream?.projectId || upstream.projectId === next.projectId) && upstream?.versionId !== next.versionId &&
    (typeof hashes?.sha512 !== "string" || hashes.sha512.toLowerCase() !== next.sha512);
}

export function checkedBatch(batch: ComponentRecord[], items: ComponentUpdate[]) {
  if (!Array.isArray(items) || items.length !== batch.length) throw new Error();
  const byId = new Map(items.map(item => [item.componentId, item]));
  return batch.map(component => {
    const update = byId.get(component.id);
    if (!update) throw new Error();
    if (update.status === "available" && matchesUpdate(component, update)) return { component, update };
    if (["unavailable", "unverified", "unsupported", "current"].includes(update.status) &&
        !("candidate" in update) && (update.currentSha256 === undefined || update.currentSha256 === component.sha256)) {
      return { component, update };
    }
    return { component, update: { componentId: component.id, status: "unverified" as const } };
  });
}

export type UpdateReview = { component: ComponentRecord; update: AvailableComponentUpdate; plan: ComponentPlan };

export function matchesPlan({ component, update, plan }: UpdateReview) {
  const { candidate } = update;
  return matchesUpdate(component, update) && plan.source === "modrinth" &&
    plan.kind === (component.kind ?? component.type) && plan.project?.id === candidate.projectId &&
    plan.version?.id === candidate.versionId && plan.file?.sha512 === candidate.sha512 &&
    (plan.version.versionNumber == null || plan.version.versionNumber === candidate.version) &&
    (plan.file.size == null || plan.file.size === candidate.size) &&
    typeof plan.installable === "boolean" && Array.isArray(plan.blockers) && Array.isArray(plan.warnings) &&
    !(plan.installable && plan.blockers.length);
}
