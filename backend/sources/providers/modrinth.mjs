import { SOURCE_CATALOG, USER_AGENT, allowedHostsFor } from "../catalog.mjs";
import { DEFAULT_MAX_BYTES } from "../http.mjs";
import { catalogFailure, catalogJson, invalidCatalog } from "../catalog-feedback.mjs";
import { publicFile } from "../../runtime/client-pack/modrinth.js";

const API = SOURCE_CATALOG.modrinth.endpoints.api;
const HOSTS = [...allowedHostsFor(["modrinth"])];

async function getJson(step, url, opts = {}) {
  return catalogJson("modrinth", step, url, { allowedHosts: HOSTS, maxBytes: 8 * 1024 * 1024, ...opts });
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
  includeProjectMetadata = false,
  opts = {},
} = {}) {
  const params = new URLSearchParams();
  if (query) params.set("query", query);
  params.set("limit", String(Math.min(Math.max(limit, 1), 100)));
  params.set("offset", String(Math.max(offset, 0)));
  const facets = filters ?? facetsFor({ projectType, gameVersion, loader });
  if (facets.length) params.set("facets", JSON.stringify(facets));
  const { json } = await getJson("search", `${API}/search?${params}`, opts);
  if (!Array.isArray(json?.hits) || json.hits.some(hit => !hit || typeof hit !== "object" || Array.isArray(hit))) {
    throw invalidCatalog("modrinth", "search", "SOURCE_ERROR");
  }
  return {
    hits: json.hits.map((h) => ({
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
      ...(includeProjectMetadata && { projectType: h.project_type, projectStatus: h.status }),
    })),
    totalHits: json.total_hits,
    offset: json.offset,
    limit: json.limit,
  };
}

export async function getProject(idOrSlug, opts = {}) {
  const { json } = await getJson("project", `${API}/project/${encodeURIComponent(idOrSlug)}`, opts);
  return json;
}

export async function getVersions(idOrSlug, { loaders, gameVersions, opts = {} } = {}) {
  const params = new URLSearchParams();
  if (loaders?.length) params.set("loaders", JSON.stringify(loaders));
  if (gameVersions?.length) params.set("game_versions", JSON.stringify(gameVersions));
  const qs = params.toString();
  const { json } = await getJson(
    "versions",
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

const publicId = value => typeof value === "string" && /^[A-Za-z0-9]{8}$/.test(value);
const serverSide = value => value === "required" || value === "optional";
const channels = new Set(["release", "beta", "alpha"]);

// Require an actual instant, with an explicit zone. Date.parse alone accepts
// local time and silently rolls some invalid calendar dates into the next month.
export function publicationTime(value) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms <= Date.now() &&
    new Date(value.slice(0, 10)).toISOString().slice(0, 10) === value.slice(0, 10) ? ms : NaN;
}

// Shared by the marketplace, plans, prerequisite checks and update checks.
// Validate the actual descriptor's selected file, not another file on the row.
export function verifiedServerJar(project, version, { kind, gameVersion, loaders, maxBytes = DEFAULT_MAX_BYTES }) {
  if (!publicId(project?.id) || !publicId(version?.id) || version.project_id !== project.id ||
      version.status !== "listed" || !Array.isArray(version.loaders) ||
      !version.loaders.some(l => loaders.includes(l)) || !version.loaders.every(l => typeof l === "string") ||
      (kind === "plugin" && version.loaders.some(l => !pluginTargets.has(l) && !proxyTargets.has(l))) ||
      !Array.isArray(version.game_versions) || !version.game_versions.includes(gameVersion) ||
      !Array.isArray(version.files) || version.files.length > 128 ||
      !version.files.every(file => file && typeof file.filename === "string" &&
        (file.primary === undefined || typeof file.primary === "boolean")) ||
      !Array.isArray(version.dependencies) || version.dependencies.length > 256) return null;
  try {
    const resolved = describeComponent(project, version, {
      fileExtension: ".jar", gameVersion, requireUnique: true,
    });
    const { artifact } = resolved;
    const address = publicFile(artifact.url);
    if (address.project !== project.id || address.version !== version.id || address.filename !== artifact.fileName) return null;
    const files = version.files.filter(f => f.url === artifact.url);
    if (files.length !== 1 || files[0].file_type != null ||
        (files[0].env?.server !== undefined && !serverSide(files[0].env.server)) ||
        resolved.kind !== kind || !Number.isSafeInteger(artifact.size) || artifact.size < 1 || artifact.size > maxBytes ||
        !/^[a-f0-9]{40}$/.test(artifact.hashes.sha1) || !/^[a-f0-9]{128}$/.test(artifact.hashes.sha512) ||
        (artifact.sha256 != null && !/^[a-f0-9]{64}$/.test(artifact.sha256))) return null;
    if (channels.has(version.version_type)) resolved.version.channel = version.version_type;
    return resolved;
  } catch {
    return null;
  }
}

// Compatibility for old abbreviated results only. A damaged or mixed modern
// listing must never fall back to the old "first JAR" heuristic.
export function abbreviatedVersions(versions) {
  return versions.every(row => row && typeof row === "object" && !Array.isArray(row) &&
    ["project_id", "status", "version_type", "version_number", "date_published"].every(key => !Object.hasOwn(row, key)));
}

// Keep the best N distinct versions, not the first N upstream rows. A fixed
// selection may be outside the search window, and must never be substituted.
export function serverJarReleases(project, versions, { kind, gameVersion, loaders, versionId, limit = 1 }) {
  if (!publicId(project?.id) || (project.status !== undefined && project.status !== "approved") ||
      !serverSide(project.server_side) || !["mod", "plugin"].includes(project.project_type) ||
      !gameVersion || !loaders?.length || versions.length > 4096) return [];
  const seen = new Set(), duplicates = new Set();
  for (const row of versions) {
    if (!publicId(row?.id)) continue;
    if (seen.has(row.id)) duplicates.add(row.id);
    seen.add(row.id);
  }
  const candidates = [];
  for (const row of versions) {
    if (!publicId(row?.id) || duplicates.has(row.id) || (versionId != null && row.id !== versionId) ||
        !channels.has(row.version_type) || typeof row.version_number !== "string" ||
        !/^[^\p{C}/\\]{1,128}$/u.test(row.version_number) || !row.version_number.trim()) continue;
    const time = publicationTime(row.date_published);
    if (!Number.isFinite(time)) continue;
    // Modrinth can publish timestamps with more precision than Date.parse.
    const fraction = row.date_published.match(/\.\d{3}(\d{1,6})/)?.[1];
    candidates.push({ row, time, nanos: fraction ? Number(fraction.padEnd(6, "0")) : 0,
      preview: row.version_type !== "release" });
  }
  candidates.sort((a, b) => a.preview - b.preview || b.time - a.time || b.nanos - a.nanos ||
    (a.row.id < b.row.id ? -1 : 1));
  const releases = [];
  for (const { row, time } of candidates) {
    const resolved = verifiedServerJar(project, row, { kind, gameVersion, loaders });
    if (!resolved || !resolved.version.dependencies.every(dep => dep && typeof dep === "object" && !Array.isArray(dep))) continue;
    releases.push({ resolved, time });
    if (releases.length === limit) break;
  }
  return releases;
}

/**
 * Resolve one Modrinth project version for a server component.
 * Returns metadata only; downloads go through the shared verified downloader.
 */
export async function resolveComponent({
  projectIdOrSlug,
  kind,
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
  if (typeof project?.id !== "string" || !project.id) {
    throw invalidCatalog("modrinth", "project", "VERSION_NOT_FOUND");
  }
  const versions = await getVersions(projectIdOrSlug, {
    loaders,
    gameVersions: gameVersion ? [gameVersion] : undefined,
    opts,
  });
  if (!Array.isArray(versions)) throw invalidCatalog("modrinth", "versions", "VERSION_NOT_FOUND");
  if (!versions.length) throw Object.assign(new Error("没有匹配的 Modrinth 版本。"), { code: "VERSION_NOT_FOUND" });
  const serverJar = side === "server" && fileExtension === ".jar" && (kind ?? project?.project_type) !== "datapack";
  if (serverJar && (project?.status !== undefined || !abbreviatedVersions(versions))) {
    if (publicId(projectIdOrSlug) && projectIdOrSlug !== project?.id && projectIdOrSlug !== project?.slug) {
      throw Object.assign(new Error("项目与所选编号不符。"), { code: "VERSION_NOT_FOUND" });
    }
    const target = kind ?? (loaders?.some(loader => pluginTargets.has(loader)) ? "plugin" : "mod");
    const [selected] = serverJarReleases(project, versions, { kind: target, gameVersion, loaders, versionId });
    if (!selected) throw Object.assign(new Error("没有可核实的兼容服务端版本，请重新选择。"), { code: "VERSION_NOT_FOUND" });
    return selected.resolved;
  }
  // Older abbreviated listings and packs use the legacy descriptor. A
  // malformed row must not expose a native exception or upstream filename.
  try {
    const version = versionId
      ? versions.find((v) => v.id === versionId)
      : fileExtension ? versions.find((v) => chooseFile(v, { side, fileExtension })) : versions[0];
    if (!version) throw Object.assign(new Error("未找到所选 Modrinth 版本。"), { code: "VERSION_NOT_FOUND" });
    return describeComponent(project, version, { side, fileExtension, gameVersion });
  } catch (error) {
    if (error.code === "VERSION_NOT_FOUND") throw error;
    throw catalogFailure(error, error, "modrinth", "versions");
  }
}

// Plans, update checks and downloads must select the very same file,
// including primary versus secondary files on multi-platform releases.
export function describeComponent(project, version, { side = "server", fileExtension, gameVersion, requireUnique } = {}) {
  if (version.project_id != null && version.project_id !== project.id) {
    throw Object.assign(new Error("Modrinth 版本与项目不符"), { code: "VERSION_NOT_FOUND" });
  }
  const file = chooseFile(version, { side, fileExtension, requireUnique });
  if (!file) {
    throw Object.assign(new Error("缺少可用的 Modrinth 发行文件。"), { code: "ARTIFACT_MISSING" });
  }
  if (!file.hashes?.sha1 || !file.hashes?.sha512) {
    throw Object.assign(new Error("Modrinth 发行文件缺少校验信息。"), { code: "HASH_MISSING" });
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
