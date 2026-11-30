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
  const fn = PROVIDERS[source];
  if (!fn) {
    const err = new Error(`unsupported source: ${source}`);
    err.code = "UNSUPPORTED_SOURCE";
    throw err;
  }
  const resolved = source === "mojang"
    ? await fn(gameVersion, opts)
    : await fn({ gameVersion, loaderVersion, installerVersion, build, opts });
  if (resolved.javaMajor == null && resolved.gameVersion) {
    try {
      resolved.javaMajor = await getJavaMajor(resolved.gameVersion, opts);
    } catch {
      resolved.javaMajor = null;
      resolved.warnings = [
        ...(resolved.warnings || []),
        {
          code: "JAVA_MAJOR_UNKNOWN",
          message: "could not resolve Java major from Mojang version metadata",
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
