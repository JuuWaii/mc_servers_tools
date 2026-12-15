import { SOURCE_CATALOG, allowedHostsFor } from "../catalog.mjs";
import { catalogJson, catalogText, invalidCatalog } from "../catalog-feedback.mjs";

const META = SOURCE_CATALOG.fabric.endpoints.meta;
const HOSTS = [...allowedHostsFor(["fabric"])];

async function getJson(step, url, opts) {
  return catalogJson("fabric", step, url, { allowedHosts: HOSTS, maxBytes: 8 * 1024 * 1024, ...opts });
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
    const { json: games } = await getJson("versions", `${META}/versions/game`, opts);
    const stable = (games || []).find((g) => g.stable);
    if (!stable) {
      const err = new Error("Fabric 暂未列出稳定的游戏版本，请稍后重试。");
      err.code = "VERSION_NOT_FOUND";
      throw err;
    }
    game = stable.version;
  }

  const { json: loaders } = await getJson(
    "loaders", `${META}/versions/loader/${encodeURIComponent(game)}`,
    opts
  );
  if (!Array.isArray(loaders) || loaders.length === 0) {
    const err = new Error("Fabric 暂未列出适配此游戏版本的加载器。");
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
    const err = new Error("Fabric 未列出所选加载器，请核对游戏版本和加载器版本。");
    err.code = "LOADER_NOT_FOUND";
    throw err;
  }

  const { json: installers } = await getJson("installers", `${META}/versions/installer`, opts);
  if (!Array.isArray(installers) || installers.length === 0) {
    const err = new Error("Fabric 暂未列出安装器版本，请稍后重试。");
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
    const err = new Error("Fabric 未列出所选安装器，请重新选择版本。");
    err.code = "ARTIFACT_MISSING";
    throw err;
  }

  // Generated launcher: no upstream checksum (TOFU); installer has maven .sha1.
  const launcherUrl = `${META}/versions/loader/${encodeURIComponent(game)}/${encodeURIComponent(loader)}/${encodeURIComponent(inst.version)}/server/jar`;
  const { text: installerSha1 } = await catalogText("fabric", "checksum", `${inst.url}.sha1`, {
    allowedHosts: HOSTS,
    maxBytes: 1024,
    ...opts,
  });
  if (!/^[0-9a-f]{40}$/i.test(installerSha1)) {
    throw invalidCatalog("fabric", "checksum", "HASH_MISSING");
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
