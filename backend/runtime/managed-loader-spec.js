// The supported launcher inputs are extracted from the exact, upstream
// verified server installers. Other builds keep the existing download path.
export const MANAGED_LOADER_MANIFEST = 'server/loader/launch.json';
const GAME = '26.3';
// Mojang 26.3 version JSON a49f7d618fe9028d0a983d6dc24c8194b0e5dfb7,
// downloads.server. Each install_profile.json names a different input leaf.
const VANILLA = Object.freeze({
  size: 62294556, sha1: '33680f5f2ac32864d6d7cf5e56a705fdb3e05f4c',
  // Locally measured from the verified Mojang object, not a manifest field.
  sha256: 'd052f14d7a173734fba553711e5b570162e2f2a313267ee31a21b975a679be64',
});
const SPECS = Object.freeze([
  Object.freeze({
    source: 'forge', gameVersion: GAME, build: '66.1.8', javaMajor: 25,
    installerUrl: 'https://maven.minecraftforge.net/net/minecraftforge/forge/26.3-66.1.8/forge-26.3-66.1.8-installer.jar',
    installerSha1: '0e020c3e1827a4836c2ac1a897b23b8c479ce9da',
    installerSha256: 'a3b613a0e1ed8eb5e3df405affd2cc09a578e899beb7db932703f1175bf163e2',
    installerSize: 8002252,
    vanilla: VANILLA, serverJarPath: 'libraries/net/minecraft/server/26.3/server-26.3-bundled.jar',
    argsFile: 'libraries/net/minecraftforge/forge/26.3-66.1.8/unix_args.txt',
    argsSha256: '2d449cd79aaf7221b0716f4145c36cfaa7a5bbe8d66959bf5586b7679501fe17',
    shim: Object.freeze({
      path: 'forge-26.3-66.1.8-shim.jar',
      sha256: '1a3efb8932aa98edca5881dce9c374ddeb3885289221e25b165e5a1d40710db0',
    }),
  }),
  Object.freeze({
    source: 'neoforge', gameVersion: GAME, build: '26.3.0.109', javaMajor: 25,
    installerUrl: 'https://maven.neoforged.net/releases/net/neoforged/neoforge/26.3.0.109/neoforge-26.3.0.109-installer.jar',
    installerSha1: '1ef8560c1e640959e898419d0c2c15b17950d685',
    installerSha256: '9bb6677b68ee500f48a636dc4b354bb672eec87446f26ef68814ad39df0a45bb',
    installerSize: 3692262,
    vanilla: VANILLA, serverJarPath: 'libraries/net/minecraft/server/26.3/server-26.3.jar',
    argsFile: 'libraries/net/neoforged/neoforge/26.3.0.109/unix_args.txt',
    argsSha256: '83c98c5dd733c0728f7b86a1dd1758d81047564530a76dd2a908962a73c677a5',
    shim: null,
  }),
  Object.freeze({
    source: 'forge', gameVersion: '1.20.1', build: '47.4.28', javaMajor: 17, bootstrap: 'modlauncher',
    installerUrl: 'https://maven.minecraftforge.net/net/minecraftforge/forge/1.20.1-47.4.28/forge-1.20.1-47.4.28-installer.jar',
    installerSha1: '585dd6071897becaed3b09bff4c3d9559e0cbc75',
    installerSha256: 'd615397a6b2f1e99d4b454e2db2b4ca2e94be91d5e0243c8c7e023d965db39e7',
    installerSize: 8859760,
    // Mojang 1.20.1 version JSON c91cc6917f624154c5984cfb19bf40bb84c43dcc, downloads.server.
    vanilla: Object.freeze({
      size: 47791053, sha1: '84194a2f286ef7c14ed7ce0090dba59902951553',
      sha256: '3af73a9dc5a102e38147946360dd27d4d70bae7055bf91cf2151cd5d121b79e0',
    }),
    serverJarPath: 'libraries/net/minecraft/server/1.20.1/server-1.20.1.jar',
    argsFile: 'libraries/net/minecraftforge/forge/1.20.1-47.4.28/unix_args.txt',
    argsSha256: '543ff32fdb11b4ae5c86eeacd22849f2ef8ac36e687023aaee88fbd122e30a50',
    shim: null,
  }),
  Object.freeze({
    source: 'neoforge', gameVersion: '1.21.1', build: '21.1.268', javaMajor: 21, bootstrap: 'modlauncher',
    installerUrl: 'https://maven.neoforged.net/releases/net/neoforged/neoforge/21.1.268/neoforge-21.1.268-installer.jar',
    installerSha1: '616fbe33217edd12e7a74b0264176efa831a1cdd',
    installerSha256: '6e9da1f350ab34b303ebdec2d446389bd176632d84b61f7ba52eb5a80086c8ff',
    installerSize: 6992416,
    // Mojang 1.21.1 version JSON 0614beae96a61922fc396c3f51a5f9b46895ba6c, downloads.server.
    vanilla: Object.freeze({
      size: 51627615, sha1: '59353fb40c36d304f2035d51e7d6e6baa98dc05c',
      sha256: 'e3bc55693e93cda0188f2e60aea28113fc647c5e85a15fa3d1b347349231b4bb',
    }),
    serverJarPath: 'libraries/net/minecraft/server/1.21.1/server-1.21.1.jar',
    argsFile: 'libraries/net/neoforged/neoforge/21.1.268/unix_args.txt',
    argsSha256: '552db91f06da400a8a8866b6f95182c1ce76c48ba57b47438660c5faf57fc802',
    shim: null,
  }),
]);

// "latest" is a selection request only. Persisted manifests, instance bindings
// and install receipts must still match the concrete build.
export function managedLoaderSpec(source, gameVersion, build = undefined) {
  return SPECS.find(spec => spec.source === source && spec.gameVersion === gameVersion &&
    (build === undefined || build === 'latest' || spec.build === build)) ?? null;
}

// Eligibility and launch must resolve the same installed build. Unlike a
// download plan, the active receipt has no default or floating version.
export function installedLoaderSpec(instance, receipt) {
  const spec = managedLoaderSpec(instance.core, instance.mcVersion, instance.loaderVersion);
  return spec && instance.loader === spec.source && instance.loaderVersion === spec.build &&
    receipt.provider === spec.source && receipt.gameVersion === spec.gameVersion &&
    receipt.artifactPathRelative === MANAGED_LOADER_MANIFEST && receipt.artifactSourceUrl === spec.installerUrl &&
    typeof instance.id === 'string' && instance.id.length > 0 && receipt.instanceId === instance.id ? spec : null;
}

// Public UI hints expose the supported pairings only. Neither local file
// paths nor the pinned installer inventory are needed to choose a version.
export function managedLoaderChoices() {
  return SPECS.map(({ source, gameVersion, build, javaMajor }) => ({ source, gameVersion, build, javaMajor }));
}

export function validCoreReceiptPath(provider, relativePath) {
  if (SPECS.some(spec => spec.source === provider)) return relativePath === MANAGED_LOADER_MANIFEST;
  return relativePath === 'server/server.jar';
}
