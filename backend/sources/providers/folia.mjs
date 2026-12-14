import { SOURCE_CATALOG, allowedHostsFor } from "../catalog.mjs";
import { fetchJson } from "../http.mjs";
import { getProject, resolveServer as resolvePaper } from "./paper.mjs";

/**
 * Folia uses PaperMC's official fill v3/project API. The project lists old
 * version keys (1.19/1.20/1.21) that have no builds any more, so we must only
 * advertise/build versions that the official builds endpoint actually returns.
 * Regionised threading changes plugin compatibility and metric semantics; this
 * provider returns official metadata + core jar only, never a running-ready claim.
 */
const BUILD_HOSTS = [...allowedHostsFor(["folia"])];
const CACHE_TTL_MS = 15 * 60 * 1000;
let versionCache = { atMs: 0, versions: [] };

async function buildsFor(version, opts = {}) {
  // The official metadata reader owns the entire retry and deadline budget.
  try {
    const { json } = await fetchJson(
      `https://fill.papermc.io/v3/projects/folia/versions/${encodeURIComponent(version)}/builds`,
      { allowedHosts: BUILD_HOSTS, maxBytes: 2 * 1024 * 1024, ...opts }
    );
    return Array.isArray(json) ? json : [];
  } catch (e) {
    if (e.code === "HTTP_ERROR" && e.detail?.status === 404) return [];
    throw e;
  }
}

export async function listFoliaVersions(opts = {}) {
  const now = Date.now();
  if (versionCache.versions.length && now - versionCache.atMs < CACHE_TTL_MS) {
    return versionCache.versions;
  }
  const { json: project } = await getProject("folia", opts);
  // `versions` maps groups -> exact versions; builds are per exact version.
  const exactVersions = [...new Set(Object.values(project.versions || {}).flat().filter((v) => typeof v === "string"))];
  const checked = await Promise.all(exactVersions.map(async (version) => {
    const builds = await buildsFor(version, opts);
    return builds.length > 0
      ? { version, builds: builds.length, latestBuild: builds[0].id }
      : null;
  }));
  const supported = checked.filter(Boolean);
  versionCache = { atMs: now, versions: supported };
  return supported;
}

export async function resolveServer({ gameVersion = "latest", build = "latest", opts = {} } = {}) {
  const supported = await listFoliaVersions(opts);
  const supportedVersions = supported.map((v) => v.version);
  if (!supportedVersions.length) {
    throw Object.assign(new Error("Folia has no official builds available"), {
      code: "VERSION_NOT_FOUND", detail: { project: "folia", supportedVersions: [] },
    });
  }
  let version = gameVersion;
  if (!version || version === "latest") version = supportedVersions[0];
  if (!supportedVersions.includes(version)) {
    const err = new Error(
      `Folia has no official builds for ${version}; supported: ${supportedVersions.join(", ")}`
    );
    err.code = "VERSION_NOT_FOUND";
    err.detail = {
      project: "folia", requested: version, supportedVersions,
      reason: "unsupported-or-no-builds",
    };
    throw err;
  }
  return resolveBuild(version, build, opts, supportedVersions);
}

// Exact library pins never need the version picker. resolvePaper checks the
// fresh Folia project and this version's builds, including the requested ID.
// Do not fan out to every other version or consult the picker cache.
export function resolveLibraryBuild({ gameVersion, build, opts }) {
  if (!gameVersion || gameVersion === "latest" || !build || build === "latest") {
    throw Object.assign(new Error("Expected a specific Folia build"), { code: "BUILD_NOT_FOUND" });
  }
  return resolveBuild(gameVersion, build, opts, [gameVersion]);
}

async function resolveBuild(version, build, opts, supportedVersions) {
  const base = await resolvePaper({ project: "folia", gameVersion: version, build, opts });
  const src = SOURCE_CATALOG.folia;
  return {
    ...base,
    source: "folia",
    kind: "folia",
    availableVersions: supportedVersions,
    artifact: { ...base.artifact, source: "folia", license: src.license, trust: src.trust },
    artifacts: (base.artifacts || [base.artifact]).map((a) => ({
      ...a, source: "folia", license: src.license, trust: src.trust,
    })),
    capabilities: {
      regionThreading: true,
      pluginCompatibility: "unverified",
      tpsMsptComparableToPaper: false,
    },
    status: "partial",
    warnings: [
      ...(base.warnings || []),
      {
        code: "FOLIA_REGION_THREADING",
        message: "Folia uses regionised threading; do not present Paper TPS/MSPT as comparable.",
      },
      {
        code: "FOLIA_PLUGIN_COMPAT_UNVERIFIED",
        message: "Bukkit plugin compatibility must be verified per plugin; not automatically supported.",
      },
    ],
  };
}
