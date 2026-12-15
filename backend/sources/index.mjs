import { getJavaMajor, resolveServer as resolveMojang } from "./providers/mojang.mjs";
import { resolveServer as resolvePaper } from "./providers/paper.mjs";
import { resolveServer as resolveFabric } from "./providers/fabric.mjs";
import { resolveServer as resolvePurpur } from "./providers/purpur.mjs";
import { resolveServer as resolveFolia } from "./providers/folia.mjs";
import { resolveServer as resolveForge } from "./providers/forge.mjs";
import { resolveServer as resolveNeoForge } from "./providers/neoforge.mjs";

export const PROVIDERS = {
  mojang: resolveMojang,
  paper: resolvePaper,
  fabric: resolveFabric,
  purpur: resolvePurpur,
  folia: resolveFolia,
  forge: resolveForge,
  neoforge: resolveNeoForge,
};

/**
 * Resolve a component to verified metadata + artifact references.
 * Returns `status` explicitly: verified / metadata-only / unverified.
 */
export async function resolveComponent({
  source,
  gameVersion = "latest",
  loaderVersion = "latest",
  installerVersion = "latest",
  build = "latest",
  opts = {},
} = {}) {
  const fn = Object.hasOwn(PROVIDERS, source) && PROVIDERS[source];
  if (!fn) {
    const err = new Error("请选择支持的核心来源。");
    err.code = "UNSUPPORTED_SOURCE";
    throw err;
  }
  let resolved;
  try {
    resolved = source === "mojang"
      ? await fn(gameVersion, opts)
      : await fn({ gameVersion, loaderVersion, installerVersion, build, opts });
  } catch (error) {
    // Unexpected metadata shapes may throw native exceptions. Do not copy
    // their text into a plan response or the persisted installation task.
    if (error?.code) throw error;
    throw new Error("无法核验官方核心信息，请稍后重新获取。");
  }
  if (resolved.javaMajor == null && resolved.gameVersion) {
    try {
      resolved.javaMajor = await getJavaMajor(resolved.gameVersion, opts);
    } catch {
      resolved.javaMajor = null;
      resolved.warnings = [
        ...(resolved.warnings || []),
        {
          code: "JAVA_MAJOR_UNKNOWN",
          message: "暂时无法从 Mojang 版本信息核对 Java 要求，请在启动前检查绑定的 Java 版本。",
        },
      ];
    }
  }
  const artifact = resolved.artifact;
  if (!resolved.status) {
    resolved.status = !artifact?.sha256
      ? "unverified"
      : (resolved.downloaded ? "downloaded-verified" : "verified-metadata");
  }
  return resolved;
}
