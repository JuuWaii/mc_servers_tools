/**
 * Component compatibility preflight (R2/R5, source side).
 *
 * Pure functions: no network, no file writes. Runtime stores the result with
 * the instance/component record; UI must show blockers instead of pretending a
 * component is usable.
 */

export const BUKKIT_CORES = new Set(["paper", "purpur", "folia"]);
export const MOD_CORES = new Set(["fabric", "forge", "neoforge", "quilt"]);
export const COMPONENT_KINDS = new Set(["mod", "plugin", "datapack", "core", "loader"]);

function result() {
  return { ok: true, blockers: [], warnings: [] };
}

function block(r, code, message) {
  r.ok = false;
  r.blockers.push({ code, message });
}

function warn(r, code, message) {
  r.warnings.push({ code, message });
}

/**
 * @param {object} input
 * @param {"mod"|"plugin"|"datapack"|"core"|"loader"} input.kind
 * @param {object} input.instance {core, mcVersion, loader?, loaderVersion?, javaMajor?}
 * @param {object} input.project {id?, slug?, gameVersions?, loaders?, license?}
 * @param {object} [input.file] {sha256?, sha1?, size?, fileName?}
 * @param {object} [input.env] {client?, server?}
 * @param {number|null} [input.javaMajor]
 */
export function preflightComponent({ kind, instance, project = {}, file = {}, env = {}, javaMajor = null, foliaCompatConfirmed = false }) {
  const r = result();
  if (!COMPONENT_KINDS.has(kind)) {
    block(r, "COMPONENT_KIND_INVALID", `unknown component kind: ${kind}`);
    return r;
  }
  const core = String(instance?.core || "").toLowerCase();
  const mcVersion = String(instance?.mcVersion || "");
  const instanceLoader = instance?.loader ? String(instance.loader).toLowerCase() : null;

  if (env?.server === "unsupported") {
    block(r, "SERVER_UNSUPPORTED", "该组件标记为仅客户端，不能装到服务端实例");
  }
  if (env?.server === "optional") {
    warn(r, "SERVER_OPTIONAL", "该组件服务端可选，需用户显式选择");
  }

  if (kind === "plugin" && core === "folia") {
    if (project.foliaCompatible === true) {
      warn(r, "FOLIA_PLUGIN_COMPAT_DECLARED",
        "插件声明 Folia 兼容；仍需在 Folia 实例实测，不能据 Paper 兼容推断");
    } else if (foliaCompatConfirmed === true) {
      warn(r, "FOLIA_PLUGIN_COMPAT_USER_CONFIRMED",
        "用户确认该插件已在 Folia 验证；未提供上游兼容声明");
    } else {
      block(r, "FOLIA_PLUGIN_COMPAT_UNVERIFIED",
        "Folia 使用 regionised threading；Bukkit 插件兼容必须逐插件验证，不能默认继承 Paper 兼容");
    }
  }
  if (kind === "plugin" && !BUKKIT_CORES.has(core)) {
    block(r, "BUKKIT_ON_VANILLA", `插件不能装到 ${core || "未指定"} 核心；仅 Paper/Purpur/Folia 支持 Bukkit 插件`);
  }
  if (kind === "mod" && BUKKIT_CORES.has(core)) {
    block(r, "MOD_ON_BUKKIT", `${core} 不能加载 Fabric/Forge/NeoForge mod；请使用对应核心或插件`);
  }
  if (kind === "mod" && !MOD_CORES.has(core) && core === "vanilla") {
    block(r, "MOD_ON_VANILLA", "Vanilla 不能加载 mod；需要 Fabric/Forge/NeoForge");
  }

  const loaders = Array.isArray(project.loaders) ? project.loaders.map((x) => String(x).toLowerCase()) : null;
  if (loaders && instanceLoader && !loaders.includes(instanceLoader)) {
    block(r, "LOADER_MISMATCH", `组件支持 [${loaders.join(", ")}]，实例 loader=${instanceLoader}`);
  }
  if (kind === "mod" && loaders && instanceLoader === null && core !== "vanilla") {
    warn(r, "LOADER_NOT_BOUND", "实例未绑定 loader，安装 mod 前需确定 loader");
  }

  const versions = Array.isArray(project.gameVersions) ? project.gameVersions.map(String) : null;
  if (versions && mcVersion && !versions.includes(mcVersion)) {
    block(r, "GAME_VERSION_MISMATCH", `组件支持 [${versions.join(", ")}]，实例 Minecraft=${mcVersion}`);
  }

  if (javaMajor !== null && instance?.javaMajor !== undefined && instance.javaMajor !== null) {
    if (Number(javaMajor) !== Number(instance.javaMajor)) {
      block(r, "JAVA_MAJOR_MISMATCH", `组件需要 Java ${javaMajor}，实例绑定 Java ${instance.javaMajor}`);
    }
  }

  if (!file?.sha256 && !file?.sha1 && !file?.sha512) {
    block(r, "HASH_MISSING", "组件缺少 sha256/sha1/sha512，不能进入安装记录");
  }
  if (!project.license?.id && !project.license?.spdx) {
    warn(r, "LICENSE_UNKNOWN", "组件未提供许可证，安装前需人工确认分发/使用条款");
  }
  if (kind === "core") {
    warn(r, "CORE_SWITCH_CANDIDATE", "换核心必须走候选实例/事务，不得直接覆盖运行中实例");
  }
  return r;
}

/** Immutable audit record shape for a component install/upgrade. */
export function componentRecord({ source, project, version, file, license, side, action = "install" }) {
  if (!file?.sha256) throw new Error("componentRecord requires file.sha256");
  return {
    schemaVersion: 1,
    action,
    source,
    project: project ? { id: project.id ?? null, slug: project.slug ?? null } : null,
    version: version ?? null,
    file: {
      fileName: file.fileName ?? null,
      size: file.size ?? null,
      sha256: file.sha256,
      sha1: file.sha1 ?? null,
    },
    license: license ?? project?.license ?? null,
    side: side ?? null,
    recordedAt: new Date().toISOString(),
  };
}
