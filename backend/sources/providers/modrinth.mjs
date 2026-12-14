import { SOURCE_CATALOG, USER_AGENT, allowedHostsFor } from "../catalog.mjs";
import { fetchJson } from "../http.mjs";

const API = SOURCE_CATALOG.modrinth.endpoints.api;
const HOSTS = [...allowedHostsFor(["modrinth"])];

async function getJson(url, opts = {}) {
  return fetchJson(url, { allowedHosts: HOSTS, maxBytes: 8 * 1024 * 1024, ...opts });
}

function facetsFor({ projectType, gameVersion, loader }) {
  const facets = [];
  if (projectType) facets.push([`project_type:${projectType}`]);
  if (gameVersion) facets.push([`versions:${gameVersion}`]);
  if (loader) facets.push([`categories:${loader}`]);
  return facets;
}

export async function searchProjects({
  query = "",
  projectType = "modpack",
  gameVersion = undefined,
  loader = undefined,
  limit = 20,
  offset = 0,
  filters = undefined,
  opts = {},
} = {}) {
  const params = new URLSearchParams();
  if (query) params.set("query", query);
  params.set("limit", String(Math.min(Math.max(limit, 1), 100)));
  params.set("offset", String(Math.max(offset, 0)));
  const facets = filters ?? facetsFor({ projectType, gameVersion, loader });
  if (facets.length) params.set("facets", JSON.stringify(facets));
  const { json } = await getJson(`${API}/search?${params}`, opts);
  return {
    hits: (json.hits || []).map((h) => ({
      id: h.project_id,
      slug: h.slug,
      title: h.title,
      description: h.description,
      downloads: h.downloads,
      follows: h.follows,
      license: h.license,
      categories: h.categories,
      versions: h.versions,
      serverSide: h.server_side,
    })),
    totalHits: json.total_hits,
    offset: json.offset,
    limit: json.limit,
  };
}

export async function getProject(idOrSlug, opts = {}) {
  const { json } = await getJson(`${API}/project/${encodeURIComponent(idOrSlug)}`, opts);
  return json;
}

export async function getVersions(idOrSlug, { loaders, gameVersions, opts = {} } = {}) {
  const params = new URLSearchParams();
  if (loaders?.length) params.set("loaders", JSON.stringify(loaders));
  if (gameVersions?.length) params.set("game_versions", JSON.stringify(gameVersions));
  const qs = params.toString();
  const { json } = await getJson(
    `${API}/project/${encodeURIComponent(idOrSlug)}/version${qs ? `?${qs}` : ""}`,
    opts
  );
  return json;
}

function chooseFile(version, { side = "server", fileExtension, requireUnique = false } = {}) {
  const files = Array.isArray(version.files) ? version.files : [];
  const usable = files.filter((f) => {
    if (fileExtension && !f.filename?.toLowerCase().endsWith(fileExtension)) return false;
    const env = f.env || {};
    if (side === "server" && env.server === "unsupported") return false;
    if (side === "client" && env.client === "unsupported") return false;
    return true;
  });
  if (requireUnique && usable.length > 1 && usable.filter(f => f.primary === true).length !== 1) return null;
  return usable.find((f) => f.primary) || usable[0] || null;
}

export function pluginLoadersFor(core) {
  switch (core) {
    case "paper": return ["paper", "spigot", "bukkit"];
    case "purpur": return ["purpur", "paper", "spigot", "bukkit"];
    case "folia": return ["folia"];
    default: return [];
  }
}

const pluginTargets = new Set(["bukkit", "spigot", "paper", "purpur", "folia"]);
const proxyTargets = new Set(["velocity", "bungeecord", "waterfall"]);

function componentKind(projectType, loaders, version) {
  // ViaVersion and similar projects ship one JAR for both Paper and proxies.
  // A proxy tag alone cannot identify an installable server plugin. If the
  // release contains multiple JARs, the primary one may be proxy-only.
  if ((projectType === "mod" || projectType === "plugin") && loaders.some(l => proxyTargets.has(l))) {
    return loaders.some(l => pluginTargets.has(l)) &&
      loaders.every(l => pluginTargets.has(l) || proxyTargets.has(l)) &&
      version.files.filter(f => f.filename?.toLowerCase().endsWith(".jar")).length === 1 ? "plugin" : null;
  }
  if (projectType === "plugin" || projectType === "datapack") return projectType;
  if (projectType !== "mod") return null;
  // The v2 project category "mod" can contain version-specific Bukkit/Paper
  // distributions (including LuckPerms). Classify the selected version.
  const kinds = new Set(loaders.map((loader) => {
    if (pluginTargets.has(loader)) return "plugin";
    if (loader === "datapack") return "datapack";
    return "mod";
  }));
  if (kinds.size > 1) return null;
  return kinds.values().next().value ?? "mod";
}

/**
 * Resolve one Modrinth project version for a server component.
 * Returns metadata only; downloads go through the shared verified downloader.
 */
export async function resolveComponent({
  projectIdOrSlug,
  gameVersion,
  loader,
  loaders = loader ? [loader] : undefined,
  versionId = null,
  side = "server",
  fileExtension,
  opts = {},
} = {}) {
  if (!projectIdOrSlug) {
    const err = new Error("projectIdOrSlug is required");
    err.code = "BAD_ARGUMENT";
    throw err;
  }
  const project = await getProject(projectIdOrSlug, opts);
  const versions = await getVersions(projectIdOrSlug, {
    loaders,
    gameVersions: gameVersion ? [gameVersion] : undefined,
    opts,
  });
  if (!Array.isArray(versions) || versions.length === 0) {
    const err = new Error(`no Modrinth version for ${projectIdOrSlug} (${gameVersion || "any"}/${loader || "any"})`);
    err.code = "VERSION_NOT_FOUND";
    throw err;
  }
  const version = versionId
    ? versions.find((v) => v.id === versionId)
    : fileExtension ? versions.find((v) => chooseFile(v, { side, fileExtension })) : versions[0];
  if (!version) {
    const err = new Error(`Modrinth version not found: ${versionId}`);
    err.code = "VERSION_NOT_FOUND";
    throw err;
  }
  return describeComponent(project, version, { side, fileExtension, gameVersion });
}

// Plans, update checks and downloads must select the very same file,
// including primary versus secondary files on multi-platform releases.
export function describeComponent(project, version, { side = "server", fileExtension, gameVersion, requireUnique } = {}) {
  if (version.project_id != null && version.project_id !== project.id) {
    throw Object.assign(new Error("Modrinth 版本与项目不符"), { code: "VERSION_NOT_FOUND" });
  }
  const file = chooseFile(version, { side, fileExtension, requireUnique });
  if (!file) {
    const err = new Error(`no ${side} file in Modrinth version ${version.id}`);
    err.code = "ARTIFACT_MISSING";
    throw err;
  }
  if (!file.hashes?.sha1 || !file.hashes?.sha512) {
    const err = new Error(`Modrinth file lacks sha1/sha512: ${file.filename}`);
    err.code = "HASH_MISSING";
    throw err;
  }
  const warnings = [];
  const fileEnv = {
    client: project.client_side ?? file.env?.client ?? "unknown",
    server: project.server_side ?? file.env?.server ?? "unknown",
  };
  if (fileEnv.server === "optional") {
    warnings.push({ code: "SERVER_OPTIONAL", message: "file is optional on server" });
  }
  if (!project.license?.id) {
    warnings.push({ code: "LICENSE_UNKNOWN", message: "project has no license id" });
  }
  const src = SOURCE_CATALOG.modrinth;
  const versionLoaders = Array.isArray(version.loaders) ? version.loaders : [];
  return {
    source: "modrinth",
    kind: componentKind(project.project_type, versionLoaders, version),
    project: {
      id: project.id,
      slug: project.slug,
      title: project.title,
      projectType: project.project_type,
      license: project.license,
      sourceUrl: project.source_url ?? null,
    },
    gameVersion: version.game_versions?.[0] ?? gameVersion ?? null,
    gameVersions: version.game_versions || [],
    loaders: versionLoaders,
    version: {
      id: version.id,
      name: version.name,
      versionNumber: version.version_number,
      datePublished: version.date_published,
      dependencies: version.dependencies || [],
    },
    fileEnv,
    artifact: {
      source: "modrinth",
      url: file.url,
      mirrors: [],
      size: file.size,
      hashes: { sha1: file.hashes.sha1.toLowerCase(), sha512: file.hashes.sha512.toLowerCase() },
      sha256: file.hashes.sha256?.toLowerCase() ?? null,
      unverified: !file.hashes.sha256,
      trust: src.trust,
      license: project.license,
      fileName: file.filename,
      upstream: { projectId: project.id, versionId: version.id, fileId: String(file.id ?? "") },
    },
    warnings,
    userAgent: USER_AGENT,
  };
}
