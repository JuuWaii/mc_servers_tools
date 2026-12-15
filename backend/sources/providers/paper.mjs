import { SOURCE_CATALOG, allowedHostsFor } from "../catalog.mjs";
import { catalogFailure, catalogJson, invalidCatalog } from "../catalog-feedback.mjs";

const BASE = SOURCE_CATALOG.paper.endpoints.projects; // https://fill.papermc.io/v3/projects
const HOSTS = [...allowedHostsFor(["paper"])];

async function getJson(project, step, url, opts) {
  return catalogJson(project, step, url, { allowedHosts: HOSTS, maxBytes: 8 * 1024 * 1024, ...opts });
}

export async function getProject(project = "paper", opts = {}) {
  return getJson(project, "versions", `${BASE}/${project}`, opts);
}

// Keep the old version picker fields without echoing arbitrary response text.
export function unavailableVersion(project, requested, versions, reason) {
  const folia = project === "folia";
  const valid = value => typeof value === "string" && /^\d{1,4}\.\d{1,4}(?:\.\d{1,4})?(?:-(?:pre|rc)\d{1,3})?$/.test(value);
  const error = new Error((folia ? "Folia" : "Paper") + " 没有该版本的可用构建，请重新选择游戏版本。");
  error.code = "VERSION_NOT_FOUND";
  error.detail = {
    project: folia ? "folia" : "paper", ...(valid(requested) && { requested }),
    supportedVersions: versions.filter(valid), ...(reason && { reason }),
  };
  return error;
}

export async function resolveServer({
  project = "paper",
  gameVersion = "latest",
  build = "latest",
  opts = {},
} = {}) {
  const { json: proj } = await getProject(project, opts);
  // Fill v3 project schema: `versions` maps a release GROUP (e.g. "1.21") to
  // exact Minecraft versions (e.g. ["1.21.11", ..., "1.21.4"]). Builds are
  // queried by exact version, so flatten groups before validating.
  const groups = proj.versions || {};
  const exactVersions = [...new Set(Object.values(groups).flat().filter((v) => typeof v === "string"))];
  if (exactVersions.length === 0) {
    throw invalidCatalog(project, "versions", "VERSION_NOT_FOUND");
  }
  const version = gameVersion === "latest" ? exactVersions[0] : gameVersion;
  if (!exactVersions.includes(version)) throw unavailableVersion(project, version, exactVersions);
  let builds;
  try {
    ({ json: builds } = await getJson(
      project, "builds", `${BASE}/${project}/versions/${encodeURIComponent(version)}/builds`,
      opts
    ));
  } catch (e) {
    if (e.code === "HTTP_ERROR" && e.detail?.status === 404) {
      throw catalogFailure(unavailableVersion(project, version, exactVersions, "no-builds"), e);
    }
    throw e;
  }
  if (!Array.isArray(builds) || builds.length === 0) {
    throw unavailableVersion(project, version, exactVersions, "no-builds");
  }
  let chosen;
  if (build === "latest") {
    chosen = builds.find((b) => b.channel === "STABLE") || builds[0];
    if (!builds.some((b) => b.channel === "STABLE")) {
      chosen = builds[0];
    }
  } else {
    chosen = builds.find((b) => String(b.id) === String(build));
  }
  if (!chosen) {
    const err = new Error("PaperMC 未列出所选构建，请重新选择。");
    err.code = "BUILD_NOT_FOUND";
    throw err;
  }
  const d = chosen.downloads?.["server:default"];
  if (!d?.url || !d?.checksums?.sha256) {
    throw invalidCatalog(project, "builds", "ARTIFACT_MISSING");
  }
  const src = SOURCE_CATALOG.paper;
  const warnings = [];
  if (chosen.channel !== "STABLE") {
    warnings.push({
      code: "EXPERIMENTAL_BUILD",
      message: `Paper build ${chosen.id} channel=${chosen.channel}; prefer STABLE in production`,
    });
  }
  return {
    source: "paper",
    kind: "paper",
    gameVersion: version,
    javaMajor: null,
    loader: null,
    fileName: d.name,
    availableVersions: exactVersions,
    artifact: {
      source: "paper",
      url: d.url,
      mirrors: [],
      size: d.size,
      hashes: { sha256: d.checksums.sha256 },
      sha256: d.checksums.sha256,
      unverified: false,
      trust: src.trust,
      license: src.license,
      fileName: d.name,
      upstream: { project, version, build: chosen.id, channel: chosen.channel, time: chosen.time },
    },
    warnings,
    chain: [],
  };
}
