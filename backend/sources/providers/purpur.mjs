import { SOURCE_CATALOG, allowedHostsFor } from "../catalog.mjs";
import { catalogJson, invalidCatalog } from "../catalog-feedback.mjs";

const BASE = SOURCE_CATALOG.purpur.endpoints.projects;
const HOSTS = [...allowedHostsFor(["purpur"])];

async function getJson(step, url, opts) {
  return catalogJson("purpur", step, url, { allowedHosts: HOSTS, maxBytes: 8 * 1024 * 1024, ...opts });
}

/** Resolve a Purpur server jar (upstream publishes MD5 only). */
export async function resolveServer({ gameVersion = "latest", build = "latest", opts = {} } = {}) {
  const { json: proj } = await getJson("versions", BASE, opts);
  const versions = proj.versions || [];
  if (!versions.length) {
    const err = new Error("Purpur 暂未列出可用版本，请稍后重试。");
    err.code = "VERSION_NOT_FOUND";
    throw err;
  }
  const version = !gameVersion || gameVersion === "latest"
    ? (proj.metadata?.current || versions[versions.length - 1])
    : gameVersion;
  if (!versions.includes(version)) {
    const err = new Error("Purpur 未列出所选游戏版本，请重新选择。");
    err.code = "VERSION_NOT_FOUND";
    throw err;
  }

  let buildId = build;
  if (!buildId || buildId === "latest") {
    const { json: vinfo } = await getJson("builds", `${BASE}/${encodeURIComponent(version)}`, opts);
    buildId = vinfo.builds?.latest;
  }
  if (!buildId) {
    const err = new Error("Purpur 暂未列出适配此游戏版本的构建。");
    err.code = "BUILD_NOT_FOUND";
    throw err;
  }
  const buildUrl = `${BASE}/${encodeURIComponent(version)}/${encodeURIComponent(String(buildId))}`;
  const { json: binfo } = await getJson("build", buildUrl, opts);
  if (!binfo.md5) {
    throw invalidCatalog("purpur", "build", "HASH_MISSING");
  }
  const url = `${buildUrl}/download`;
  const fileName = `purpur-${version}-${buildId}.jar`;
  const src = SOURCE_CATALOG.purpur;
  const artifact = {
    source: "purpur",
    url,
    mirrors: [],
    size: null,
    hashes: { md5: binfo.md5.toLowerCase() },
    sha256: null,
    unverified: true,
    trust: src.trust,
    license: src.license,
    fileName,
    upstream: { project: "purpur", version, build: String(buildId) },
  };
  return {
    source: "purpur",
    kind: "purpur",
    gameVersion: version,
    loader: null,
    javaMajor: null,
    fileName,
    artifact,
    artifacts: [artifact],
    warnings: [{
      code: "UPSTREAM_MD5_ONLY",
      message: "Purpur publishes MD5 only; SHA-256 is computed locally after download",
    }],
    chain: [],
  };
}
