import { SOURCE_CATALOG, allowedHostsFor } from "../catalog.mjs";
import { catalogJson, invalidCatalog } from "../catalog-feedback.mjs";

const MANIFEST = SOURCE_CATALOG.mojang.endpoints.versionManifest;
const HOSTS = [...allowedHostsFor(["mojang"])];

export async function getManifest(opts = {}) {
  const { json, chain } = await catalogJson("mojang", "versions", MANIFEST, {
    allowedHosts: HOSTS,
    maxBytes: 4 * 1024 * 1024,
    ...opts,
  });
  return { manifest: json, chain };
}

export async function getVersionEntry(version, opts = {}) {
  const { manifest, chain } = await getManifest(opts);
  const id = version === "latest" || version === undefined
    ? manifest.latest.release
    : version;
  const entry = (manifest.versions || []).find((v) => v.id === id);
  if (!entry) {
    const err = new Error("Mojang 未列出所选游戏版本，请重新选择。");
    err.code = "VERSION_NOT_FOUND";
    throw err;
  }
  return { entry, manifest, chain };
}

export async function getVersionJson(version, opts = {}) {
  const { entry, chain } = await getVersionEntry(version, opts);
  const { json, chain: chain2 } = await catalogJson("mojang", "version", entry.url, {
    allowedHosts: HOSTS,
    maxBytes: 4 * 1024 * 1024,
    ...opts,
  });
  return { version: json, entry, chain: [...chain, ...chain2] };
}

export async function getJavaMajor(version, opts = {}) {
  const { version: v } = await getVersionJson(version, opts);
  return v.javaVersion?.majorVersion ?? null;
}

/**
 * Resolve a Vanilla server artifact. Returns metadata only; call
 * downloadVerified + storeArtifact to actually fetch it.
 */
export async function resolveServer(version = "latest", opts = {}) {
  const { version: v, chain } = await getVersionJson(version, opts);
  const d = v.downloads?.server;
  if (!d?.url || !d?.sha1) {
    throw invalidCatalog("mojang", "version", "ARTIFACT_MISSING");
  }
  const src = SOURCE_CATALOG.mojang;
  return {
    source: "mojang",
    kind: "vanilla",
    gameVersion: v.id,
    javaMajor: v.javaVersion?.majorVersion ?? null,
    releaseTime: v.releaseTime,
    loader: null,
    fileName: `minecraft-server-${v.id}.jar`,
    artifact: {
      source: "mojang",
      url: d.url,
      mirrors: [],
      size: d.size,
      hashes: { sha1: d.sha1 },
      sha256: null,
      unverified: true,
      trust: src.trust,
      license: src.license,
      fileName: `minecraft-server-${v.id}.jar`,
      upstream: { versionId: v.id },
    },
    warnings: [],
    chain,
  };
}
