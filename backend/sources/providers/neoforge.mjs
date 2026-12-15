import { SOURCE_CATALOG, allowedHostsFor } from "../catalog.mjs";
import { catalogText, invalidCatalog } from "../catalog-feedback.mjs";

const HOSTS = [...allowedHostsFor(["neoforge"])];
const MAVEN = SOURCE_CATALOG.neoforge.endpoints.maven;

function pickVersion(xml, mc) {
  const versions = [...xml.matchAll(/<version>([^<]+)<\/version>/g)].map((m) => m[1]);
  const prefix = `${mc}.`;
  const candidates = versions.filter((v) => v.startsWith(prefix));
  if (!candidates.length) return null;
  return candidates.sort((a, b) => {
    const pa = a.split(".").map(Number);
    const pb = b.split(".").map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d) return d;
    }
    return 0;
  }).at(-1);
}

/** Resolve the NeoForge installer for a Minecraft version (metadata only). */
export async function resolveServer({ gameVersion = "latest", build = "latest", opts = {} } = {}) {
  const { text: xml } = await catalogText("neoforge", "versions", `${MAVEN}/maven-metadata.xml`, {
    allowedHosts: HOSTS, maxBytes: 1024 * 1024, ...opts,
  });
  let mc = gameVersion;
  if (!mc || mc === "latest") {
    const latest = xml.match(/<release>([^<]+)<\/release>/)?.[1]
      || xml.match(/<latest>([^<]+)<\/latest>/)?.[1];
    if (!latest) throw Object.assign(new Error("NeoForge 版本目录缺少最新发行信息。"), { code: "VERSION_NOT_FOUND" });
    mc = latest.split(".").slice(0, 2).join(".");
  }
  let version = build;
  if (!version || version === "latest") version = pickVersion(xml, mc);
  if (!version) {
    const err = new Error("NeoForge 未列出适配此游戏版本的构建，请重新选择。");
    err.code = "VERSION_NOT_FOUND";
    throw err;
  }
  const url = `${MAVEN}/${version}/neoforge-${version}-installer.jar`;
  const { text: sha1 } = await catalogText("neoforge", "checksum", `${url}.sha1`, { allowedHosts: HOSTS, maxBytes: 1024, ...opts });
  if (!/^[0-9a-f]{40}$/i.test(sha1)) {
    throw invalidCatalog("neoforge", "checksum", "HASH_MISSING");
  }
  const src = SOURCE_CATALOG.neoforge;
  const artifact = {
    source: "neoforge",
    url,
    mirrors: [],
    size: null,
    hashes: { sha1: sha1.toLowerCase() },
    sha256: null,
    unverified: true,
    trust: src.trust,
    license: src.license,
    fileName: `neoforge-${version}-installer.jar`,
    upstream: { minecraft: mc, neoforge: version },
  };
  return {
    source: "neoforge",
    kind: "neoforge",
    gameVersion: mc,
    loader: { kind: "neoforge", version },
    javaMajor: null,
    fileName: artifact.fileName,
    artifact,
    artifacts: [artifact],
    warnings: [{
      code: "INSTALLER_NOT_RUN",
      message: "NeoForge installer downloads libraries and writes files; it must be explicitly confirmed and staged",
    }],
    chain: [],
  };
}
