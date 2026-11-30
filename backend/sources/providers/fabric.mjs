import { SOURCE_CATALOG, allowedHostsFor } from "../catalog.mjs";
import { fetchJson, fetchText } from "../http.mjs";

const META = SOURCE_CATALOG.fabric.endpoints.meta;
const HOSTS = [...allowedHostsFor(["fabric"])];

async function getJson(url, opts) {
  return fetchJson(url, { allowedHosts: HOSTS, maxBytes: 8 * 1024 * 1024, ...opts });
}

/** Resolve the Fabric server launcher + installer for a game/loader version. */
export async function resolveServer({
  gameVersion = "latest",
  loaderVersion = "latest",
  installerVersion = "latest",
  opts = {},
} = {}) {
  let game = gameVersion;
  if (!game || game === "latest") {
    const { json: games } = await getJson(`${META}/versions/game`, opts);
    const stable = (games || []).find((g) => g.stable);
    if (!stable) {
      const err = new Error("Fabric returned no stable game version");
      err.code = "VERSION_NOT_FOUND";
      throw err;
    }
    game = stable.version;
  }

  const { json: loaders } = await getJson(
    `${META}/versions/loader/${encodeURIComponent(game)}`,
    opts
  );
  if (!Array.isArray(loaders) || loaders.length === 0) {
    const err = new Error(`Fabric loader not found for ${game}`);
    err.code = "LOADER_NOT_FOUND";
    throw err;
  }
  let loader;
  if (!loaderVersion || loaderVersion === "latest") {
    loader = (loaders.find((l) => l.loader?.stable) || loaders[0]).loader.version;
  } else {
    loader = loaderVersion;
  }
  if (!loaders.some((l) => l.loader?.version === loader)) {
    const err = new Error(`Fabric loader ${loader} not listed for ${game}`);
    err.code = "LOADER_NOT_FOUND";
    throw err;
  }

  const { json: installers } = await getJson(`${META}/versions/installer`, opts);
  if (!Array.isArray(installers) || installers.length === 0) {
    const err = new Error("Fabric returned no installer versions");
    err.code = "ARTIFACT_MISSING";
    throw err;
  }
  let inst;
  if (!installerVersion || installerVersion === "latest") {
    inst = installers.find((i) => i.stable) || installers[0];
  } else {
    inst = installers.find((i) => i.version === installerVersion);
  }
  if (!inst) {
    const err = new Error(`Fabric installer ${installerVersion} not found`);
    err.code = "ARTIFACT_MISSING";
    throw err;
  }

  // Generated launcher: no upstream checksum (TOFU); installer has maven .sha1.
  const launcherUrl = `${META}/versions/loader/${encodeURIComponent(game)}/${encodeURIComponent(loader)}/${encodeURIComponent(inst.version)}/server/jar`;
  const { text: installerSha1 } = await fetchText(`${inst.url}.sha1`, {
    allowedHosts: HOSTS,
    maxBytes: 1024,
    ...opts,
  });
  if (!/^[0-9a-f]{40}$/i.test(installerSha1)) {
    const err = new Error(`invalid Fabric installer sha1: ${installerSha1}`);
    err.code = "HASH_MISSING";
    throw err;
  }

  const src = SOURCE_CATALOG.fabric;
  const warnings = [{
    code: "LAUNCHER_NO_UPSTREAM_HASH",
    message: "Fabric generated server launcher has no upstream checksum; TOFU until pinned",
  }];
  const launcher = {
    source: "fabric",
    url: launcherUrl,
    mirrors: [],
    size: null,
    hashes: {},
    sha256: null,
    unverified: true,
    trust: src.trust,
    license: src.license,
    fileName: `fabric-server-mc.${game}-loader.${loader}-launcher.${inst.version}.jar`,
    upstream: { gameVersion: game, loaderVersion: loader, installerVersion: inst.version },
    role: "launcher",
  };
  const installer = {
    source: "fabric",
    url: inst.url,
    mirrors: [],
    size: null,
    hashes: { sha1: installerSha1.toLowerCase() },
    sha256: null,
    unverified: true,
    trust: src.trust,
    license: src.license,
    fileName: `fabric-installer-${inst.version}.jar`,
    upstream: { installerVersion: inst.version },
    role: "installer",
  };

  return {
    source: "fabric",
    kind: "fabric",
    gameVersion: game,
    loader: { kind: "fabric-loader", version: loader },
    javaMajor: null,
    fileName: launcher.fileName,
    artifact: launcher,
    artifacts: [launcher, installer],
    warnings,
    chain: [],
  };
}
