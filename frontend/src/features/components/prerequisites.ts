import type { ComponentPlan } from "../../api/types";

export type RequiredProject = {
  projectId: string;
  versionId?: string;
  kind: "mod" | "plugin";
};
export type PinnedFile = RequiredProject & { versionId: string; sha512: string };
const publicId = /^[a-zA-Z0-9]{8}$/;
const id = (value: unknown): value is string => typeof value === "string" && publicId.test(value);

// A catalog ID is the only lookup key. Never follow a download URL, a slug,
// a JAR filename or a free-form suggestion from an error message.
export function missingProjects(plan: ComponentPlan): RequiredProject[] {
  const missing = plan.dependencies?.missing;
  if (plan.source !== "modrinth" || plan.installable !== false || !Array.isArray(missing) ||
      (plan.kind !== "mod" && plan.kind !== "plugin")) return [];
  const choices = new Map<string, RequiredProject>();
  for (const dep of missing) {
    if (!dep || typeof dep !== "object") continue;
    const { type, installed, projectId, versionId } = dep as Record<string, unknown>;
    if (type !== "required" || installed !== false || !id(projectId) || (versionId != null && !id(versionId))) continue;
    choices.set(projectId + "/" + (versionId ?? ""), {
      projectId, kind: plan.kind, ...(versionId != null ? { versionId } : {}),
    });
  }
  return [...choices.values()];
}

export function pinFile(plan: ComponentPlan): PinnedFile | null {
  const kind = plan.kind, projectId = plan.project?.id, versionId = plan.version?.id, sha512 = plan.file?.sha512;
  if (plan.source !== "modrinth" || (kind !== "mod" && kind !== "plugin") ||
      !id(projectId) || !id(versionId) || typeof sha512 !== "string" || !/^[a-f0-9]{128}$/i.test(sha512)) return null;
  return { projectId, versionId, sha512, kind };
}

export function sameFile(plan: ComponentPlan, before: PinnedFile) {
  const file = pinFile(plan);
  return file && file.projectId === before.projectId && file.versionId === before.versionId &&
    file.kind === before.kind && file.sha512 === before.sha512;
}

export function planRequest(target: RequiredProject) {
  return { source: "modrinth", projectIdOrSlug: target.projectId, kind: target.kind,
    ...(target.versionId ? { versionId: target.versionId } : {}) };
}

export function verifyPrerequisite(plan: ComponentPlan, target: RequiredProject, saved: PinnedFile | null) {
  // A duplicate project or unsupported release has no file to pin.
  if (plan.installable === false && !plan.project && plan.blockers?.length) {
    throw new Error(plan.blockers[0]?.message || "未找到适用的前置版本。");
  }
  if (plan.newProjectOnly !== true) {
    throw new Error("后台没有确认重复项目检查。请更新后台，再单独核对前置。");
  }
  const file = pinFile(plan);
  if (!file || file.projectId !== target.projectId || (target.versionId && file.versionId !== target.versionId) ||
      file.kind !== target.kind || (saved && !sameFile(plan, saved)) ||
      typeof plan.installable !== "boolean" || !Array.isArray(plan.blockers) || !Array.isArray(plan.warnings) ||
      (plan.installable && (plan.blockers.length || plan.dependencies?.missing?.length || plan.dependencies?.incompatible?.length))) {
    throw new Error("无法核对前置项目、版本、文件或依赖。请返回原计划重新检查。");
  }
  return file;
}

export function projectLabel(plan: ComponentPlan) {
  const name = [plan.project?.title, plan.project?.slug, plan.file?.fileName, plan.project?.id].find(
    (v): v is string => typeof v === "string" && !!v.trim() && !/[\p{Cc}\p{Cf}]/u.test(v));
  return name || "原组件";
}
