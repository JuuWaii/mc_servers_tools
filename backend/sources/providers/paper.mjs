import { SOURCE_CATALOG, allowedHostsFor } from "../catalog.mjs";
import { fetchJson } from "../http.mjs";

const BASE = SOURCE_CATALOG.paper.endpoints.projects; // https://fill.papermc.io/v3/projects
const HOSTS = [...allowedHostsFor(["paper"])];

async function getJson(url, opts) {
  return fetchJson(url, { allowedHosts: HOSTS, maxBytes: 8 * 1024 * 1024, ...opts });
}

export async function getProject(project = "paper", opts = {}) {
  return getJson(`${BASE}/${project}`, opts);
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
    const err = new Error(`Paper project ${project} returned no exact versions`);
    err.code = "VERSION_NOT_FOUND";
    throw err;
  }
  const version = gameVersion === "latest" ? exactVersions[0] : gameVersion;
  if (!exactVersions.includes(version)) {
    const label = project === "folia" ? "Folia" : "Paper";
    const err = new Error(`${label} version not found: ${project}/${version}; supported exact versions: ${exactVersions.join(", ")}`);
    err.code = "VERSION_NOT_FOUND";
    err.detail = { project, requested: version, supportedVersions: exactVersions };
    throw err;
  }
  let builds;
  try {
    ({ json: builds } = await getJson(
      `${BASE}/${project}/versions/${encodeURIComponent(version)}/builds`,
      opts
    ));
  } catch (e) {
    if (e.code === "HTTP_ERROR" && e.detail?.status === 404) {
      const label = project === "folia" ? "Folia" : "Paper";
      const err = new Error(`${label} has no builds for ${project}/${version}; supported exact versions: ${exactVersions.join(", ")}`);
      err.code = "VERSION_NOT_FOUND";
      err.detail = { project, requested: version, supportedVersions: exactVersions, reason: "no-builds" };
      throw err;
    }
    throw e;
  }
  if (!Array.isArray(builds) || builds.length === 0) {
    const label = project === "folia" ? "Folia" : "Paper";
    const err = new Error(`${label} builds not found: ${project}/${version}`);
    err.code = "VERSION_NOT_FOUND";
    err.detail = { project, requested: version, supportedVersions: exactVersions, reason: "no-builds" };
    throw err;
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
    const err = new Error(`Paper build not found: ${project}/${version}/${build}`);
    err.code = "BUILD_NOT_FOUND";
    throw err;
  }
  const d = chosen.downloads?.["server:default"];
  if (!d?.url || !d?.checksums?.sha256) {
    const err = new Error(`Paper build ${chosen.id} has no server download/checksum`);
    err.code = "ARTIFACT_MISSING";
    throw err;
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
