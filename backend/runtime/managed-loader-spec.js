// The supported launcher inputs are extracted from the two exact, upstream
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
const SPECS = Object.freeze({
  forge: Object.freeze({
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
  neoforge: Object.freeze({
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
});

export function managedLoaderSpec(source, gameVersion, build = undefined) {
  const spec = Object.hasOwn(SPECS, source) ? SPECS[source] : null;
  return spec && spec.gameVersion === gameVersion && (build === undefined || spec.build === build) ? spec : null;
}

export function validCoreReceiptPath(provider, relativePath) {
  if (Object.hasOwn(SPECS, provider)) return relativePath === MANAGED_LOADER_MANIFEST;
  return relativePath === 'server/server.jar';
}
