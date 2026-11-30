/**
 * Manager-owned paths that an imported archive must never publish as its own.
 * Normalization is deliberate: ZIP/FS paths may differ by case, Unicode form,
 * separators, or leading "./". This is a policy (root-owned namespaces + the
 * trusted launch entry), not a single filename string comparison.
 */

const MANAGER_ROOT_DIRS = new Set([
  ".mc-components", ".mc-backups", ".mc-import", ".mc-core", ".mc-installer",
]);
const MANAGER_ROOT_PREFIX = ".mc-";
const LAUNCH_ENTRIES = new Set(["server/server.jar", "server.jar"]);

export function normalizeManagedPath(path) {
  const cleaned = String(path ?? "")
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .split("/")
    .filter((p) => p && p !== ".");
  return cleaned.map((p) => p.normalize("NFKC").toLowerCase()).join("/");
}

/**
 * @returns {null | {reserved:true, reason:'manager-metadata'|'untrusted-launch-entry', normalized:string}}
 */
export function classifyReservedPath(path) {
  const normalized = normalizeManagedPath(path);
  if (!normalized) return null;
  const parts = normalized.split("/");
  const root = parts[0];
  if (MANAGER_ROOT_DIRS.has(root) || root.startsWith(MANAGER_ROOT_PREFIX) ||
      root === ".mc-core.json" || root === ".mc-import.json" || root === ".mc-installer.json") {
    return { reserved: true, reason: "manager-metadata", normalized };
  }
  if (LAUNCH_ENTRIES.has(normalized)) {
    return { reserved: true, reason: "untrusted-launch-entry", normalized };
  }
  return null;
}

export function isReservedPath(path) {
  return classifyReservedPath(path) !== null;
}

export function reservedWarning(hit, displayPath) {
  if (!hit) return null;
  if (hit.reason === "untrusted-launch-entry") {
    return {
      code: "UNTRUSTED_LAUNCH_ENTRY_EXCLUDED",
      message: `${displayPath}: 导入不把包内 server jar 当可信核心；需显式选择核心后再启动`,
      path: displayPath,
    };
  }
  return {
    code: "MANAGER_METADATA_EXCLUDED",
    message: `${displayPath}: 管理器保留路径，不从导入包发布`,
    path: displayPath,
  };
}
