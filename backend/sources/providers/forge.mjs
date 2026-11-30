import { SOURCE_CATALOG, allowedHostsFor } from "../catalog.mjs";
import { fetchJson, fetchText } from "../http.mjs";

const HOSTS = [...allowedHostsFor(["forge"])];
const PROMOS = SOURCE_CATALOG.forge.endpoints.promotions;
const MAVEN = SOURCE_CATALOG.forge.endpoints.maven;

async function sha1For(url, opts) {
  const { text } = await fetchText(`${url}.sha1`, { allowedHosts: HOSTS, maxBytes: 1024, ...opts });
  if (!/^[0-9a-f]{40}$/i.test(text)) {
    const err = new Error(`invalid Forge installer sha1: ${text}`);
    err.code = "HASH_MISSING";
    throw err;
  }
  return text.toLowerCase();
}

/** Resolve the Forge installer for a Minecraft version (metadata only). */
export async function resolveServer({ gameVersion = "latest", build = "latest", opts = {} } = {}) {
  let mc = gameVersion;
  let forge;
  const { json: promos } = await fetchJson(PROMOS, { allowedHosts: HOSTS, maxBytes: 1024 * 1024, ...opts });
  if (build === "latest" || build === "recommended") {
    if (!mc || mc === "latest") {
      // Newest key with -recommended, falling back to -latest.
      const keys = Object.keys(promos.promos || {});
      const recommended = keys.filter((k) => k.endsWith("-recommended"));
      const chosenKey = (recommended.sort().at(-1)) || keys.filter((k) => k.endsWith("-latest")).sort().at(-1);
      if (!chosenKey) throw Object.assign(new Error("Forge promotions empty"), { code: "VERSION_NOT_FOUND" });
      mc = chosenKey.replace(/-(recommended|latest)$/, "");
      forge = promos.promos[chosenKey];
    } else {
      forge = promos.promos[`${mc}-recommended`] || promos.promos[`${mc}-latest`];
    }
  } else {
    forge = build;
  }
  if (!forge) {
    const err = new Error(`Forge version not found for ${mc}`);
    err.code = "VERSION_NOT_FOUND";
    throw err;
  }
  const installer = `${MAVEN}/net/minecraftforge/forge/${mc}-${forge}/forge-${mc}-${forge}-installer.jar`;
  const sha1 = await sha1For(installer, opts);
  const src = SOURCE_CATALOG.forge;
  const artifact = {
    source: "forge",
    url: installer,
    mirrors: [],
    size: null,
    hashes: { sha1 },
    sha256: null,
    unverified: true,
    trust: src.trust,
    license: src.license,
    fileName: `forge-${mc}-${forge}-installer.jar`,
    upstream: { minecraft: mc, forge },
  };
  return {
    source: "forge",
    kind: "forge",
    gameVersion: mc,
    loader: { kind: "forge", version: forge },
    javaMajor: null,
    fileName: artifact.fileName,
    artifact,
    artifacts: [artifact],
    warnings: [{
      code: "INSTALLER_NOT_RUN",
      message: "Forge installer downloads libraries and writes files; it must be explicitly confirmed and staged",
    }],
    chain: [],
  };
}
