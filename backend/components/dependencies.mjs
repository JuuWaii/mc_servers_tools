/**
 * Modrinth dependency preflight (pure, no network, no auto-install).
 * Returns required/missing/optional/incompatible details plus blockers.
 */
export function dependencyCheck({ dependencies = [], installed, selfProjectId }) {
  const blockers = [];
  const warnings = [];
  const required = [];
  const missing = [];
  const optional = [];
  const incompatible = [];
  const active = Object.values(installed || {}).filter(c => c.enabled !== false);
  for (const dep of dependencies) {
    if (dep.project_id && dep.project_id === selfProjectId) continue;
    const matches = active.some(component => {
      if (dep.project_id && component.project?.id !== dep.project_id) return false;
      if (dep.version_id) {
        const installedVersion = component.artifact?.upstream?.versionId;
        if (!installedVersion && dep.project_id && dep.dependency_type === "incompatible") return true;
        return installedVersion === dep.version_id;
      }
      return Boolean(dep.project_id);
    });
    const identity = [dep.project_id, dep.version_id].filter(Boolean).join("@") || dep.file_name || "未标识";
    const item = {
      projectId: dep.project_id ?? null,
      versionId: dep.version_id ?? null,
      fileName: dep.file_name ?? null,
      type: dep.dependency_type,
      installed: matches,
    };
    if (dep.dependency_type === "required") {
      required.push(item);
      if (!item.installed) {
        missing.push(item);
        blockers.push({
          code: "DEPENDENCY_MISSING",
          message: `缺少必需依赖 ${identity}${dep.file_name ? ` (${dep.file_name})` : ""}；不会自动安装，请先安装或提供依赖`,
        });
      }
    } else if (dep.dependency_type === "incompatible") {
      if (item.installed) {
        incompatible.push(item);
        blockers.push({
          code: "DEPENDENCY_INCOMPATIBLE",
          message: `已安装不兼容 ${identity}`,
        });
      }
    } else if (dep.dependency_type === "optional") {
      optional.push(item);
      if (!item.installed) {
        warnings.push({
          code: "DEPENDENCY_OPTIONAL",
          message: `可选依赖 ${identity} 未安装`,
        });
      }
    }
  }
  return {
    blockers,
    warnings,
    dependencies: { required, missing, optional, incompatible, autoInstall: false },
  };
}
