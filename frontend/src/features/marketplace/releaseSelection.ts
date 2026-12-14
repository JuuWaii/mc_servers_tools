import type { ComponentPlan } from "../../api/types";
import type { ComponentRelease, MarketplaceHit } from "./types";

const id = /^[A-Za-z0-9]{8}$/;
const channelPriority = { release: 0, beta: 1, alpha: 2 };

export type Selection = {
  item: MarketplaceHit;
  kind: "mod" | "plugin";
  selected?: ComponentRelease;
  versionId?: string;
};

// Browsing old backends still works. Once a version list is present,
// never silently fall back to a different upstream version or a slug.
export function selectRelease(item: MarketplaceHit, kind: Selection["kind"], requested?: string): Selection {
  const { compatibleVersions: list, compatibleVersionId: initial } = item;
  const invalid = () => new Error("无法核对兼容版本列表，请重新搜索。");
  if (list === undefined && !requested) return { item, kind, versionId: initial };
  if (!Array.isArray(list) || !list.length || list.length > 32 || !id.test(item.id) || initial !== list[0]?.id) throw invalid();
  const known = new Set<string>();
  for (const row of list) {
    if (!row || typeof row.id !== "string" || !id.test(row.id) || known.has(row.id) ||
        typeof row.version !== "string" || !row.version.trim() || row.version.length > 256 ||
        /[\p{Cc}\p{Cf}]/u.test(row.version) ||
        typeof row.channel !== "string" || !Object.hasOwn(channelPriority, row.channel) ||
        typeof row.publishedAt !== "string" || !/^\d{4}-\d\d-\d\dT/.test(row.publishedAt) || !Number.isFinite(Date.parse(row.publishedAt)) ||
        !Number.isSafeInteger(row.size) || row.size < 1 ||
        typeof row.sha512 !== "string" || !/^[a-f0-9]{128}$/i.test(row.sha512)) throw invalid();
    known.add(row.id);
  }
  const selected = list.find(option => option.id === (requested ?? initial));
  if (!selected || (list[0]?.channel !== "release" && list.some(row => row.channel === "release"))) throw invalid();
  return { item, kind, selected, versionId: selected.id };
}

export function releaseRequest({ item, kind, versionId }: Selection) {
  return { source: "modrinth", projectIdOrSlug: item.id, kind, ...(versionId ? { versionId } : {}) };
}

export function checkSelection(plan: ComponentPlan, { item, kind, versionId, selected }: Selection) {
  if (plan.installable === false && !plan.project && !plan.version && !plan.file && plan.blockers?.length) return;
  if (selected && (plan.kind !== kind || plan.source !== "modrinth" || plan.project?.id !== item.id ||
    plan.version?.id !== selected.id || plan.version.versionNumber !== selected.version || plan.version.channel !== selected.channel ||
    plan.file?.sha512 !== selected.sha512 || plan.file.size !== selected.size ||
    (plan.installable && (plan.blockers?.length || plan.dependencies?.missing?.length || plan.dependencies?.incompatible?.length)))) {
    throw new Error("版本、文件大小或校验值与搜索结果不一致。请重新搜索并核对。");
  }
  if (versionId && plan.installable && (plan.version?.id !== versionId || plan.project?.id !== item.id)) {
    throw new Error("安装计划与选中的发行文件不一致，请重新搜索。");
  }
}
