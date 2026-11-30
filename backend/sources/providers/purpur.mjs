import { SOURCE_CATALOG, allowedHostsFor } from "../catalog.mjs";
import { fetchJson } from "../http.mjs";

const BASE = SOURCE_CATALOG.purpur.endpoints.projects;
const HOSTS = [...allowedHostsFor(["purpur"])];

async function getJson(url, opts) {
  return fetchJson(url, { allowedHosts: HOSTS, maxBytes: 8 * 1024 * 1024, ...opts });
}

/** Resolve a Purpur server jar (upstream publishes MD5 only). */
export async function resolveServer({ gameVersion = "latest", build = "latest", opts = {} } = {}) {
  const { json: proj } = await getJson(BASE, opts);
  const versions = proj.versions || [];
  if (!versions.length) {
    const err = new Error("Purpur returned no versions");
    err.code = "VERSION_NOT_FOUND";
    throw err;
  }
  const version = !gameVersion || gameVersion === "latest"
    ? (proj.metadata?.current || versions[versions.length - 1])
    : gameVersion;
  if (!versions.includes(version)) {
    const err = new Error(`Purpur version not found: ${version}`);
    err.code = "VERSION_NOT_FOUND";
    throw err;
  }

  let buildId = build;
  if (!buildId || buildId === "latest") {
    const { json: vinfo } = await getJson(`${BASE}/${encodeURIComponent(version)}`, opts);
    buildId = vinfo.builds?.latest;
  }
  if (!buildId) {
    const err = new Error(`Purpur build not found: ${version}`);
    err.code = "BUILD_NOT_FOUND";
    throw err;
  }
  const buildUrl = `${BASE}/${encodeURIComponent(version)}/${encodeURIComponent(String(buildId))}`;
  const { json: binfo } = await getJson(buildUrl, opts);
  if (!binfo.md5) {
    const err = new Error(`Purpur build ${buildId} has no md5`);
    err.code = "HASH_MISSING";
    throw err;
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
