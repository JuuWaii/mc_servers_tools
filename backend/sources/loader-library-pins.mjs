import { modLauncherReleases } from './loader-modlauncher-pins.mjs';

// Audited server libraries of the exact installers. No runtime repository,
// URL, path or checksum is accepted from a request, pack or installer output.
// [repository, Maven coordinate, bytes, installer SHA-1, SHA-256]
// SHA-256 from Forge bootstrap-shim.list, Maven .sha256 or a measured
// SHA-1-verified official object (see docs/MANAGED_LOADERS.md).
const releases = {
  ...modLauncherReleases,
  'forge@26.3': {
    build: '66.1.8', installerSha256: 'a3b613a0e1ed8eb5e3df405affd2cc09a578e899beb7db932703f1175bf163e2',
    rows: [
      ['bundled', 'com.google.guava:guava:33.6.0-jre', 3064793, 'c376b13067cc99a5774403530953f7b05a91e218', 'dc573e1fca4fd5454f4a5fd3d7da2df03002876a4175bafc14a95980dd7713b3'],
      ['maven', 'org.spongepowered:mixin:0.8.7', 1134454, '8ab114ac385e6dbdad5efafe28aba4df8120915f', '87aaa7ee080465ed7ea13616679534abcdbfdd636b4752d0eff0a00017e235c0'],
      ['maven', 'io.github.llamalad7:mixinextras-forge:0.5.4', 634046, 'ff3cadb413a78c2b4a32a02dd1a9260f2e0b6238', '7922899a121a27f63a69a9ffe57470d8719cc52d239dfa9408e15d32a7b4c264'],
      ['maven', 'trove:trove:1.0.2', 361155, '112b40581ab9a4d3de4636d49985a7f686d181c8', 'ad68a86cfd0255a2bc0525ce11ec49640caea7e34ff91eb89c3193dcccd77f05'],
      ['maven', 'com.electronwill.night-config:core:3.7.4', 360099, 'fcd552161d0a6c2f0fcf75e337abbb040c597e1d', 'ca45c88482c0f909810889df14a05350bf8ac7b82c57ebbbaf32aace8ddb6b52'],
      ['minecraft', 'com.google.code.gson:gson:2.10.1', 283367, 'b3add478d4382b78ea20b1671390a858002feb6c', '4241c14a7727c34feea6507ec801318a3d4a90f070e4525681079fb94ee4c593'],
      ['maven', 'org.jline:jline-terminal:3.25.1', 261895, '44e0e53397c39d01c525bad3735097596a7d889a', 'c0f5d70901255da66a94e59778b265d19f9308342578e34c88fc92d1b0c65fef'],
      ['maven', 'net.minecraftforge:fmlloader:26.3-66.1.8', 259013, '6bb0d4d1c0a1ca48584ae8773788ab5963e0879f', '90756cab3b6749e94b9edbb6d897d5c3c344d158e1f493c95326d887cd9da830'],
      ['maven', 'org.jline:jline-reader:3.25.1', 183668, '46d87459a98d74be8c77645f2bc3c65bb2fc4f3a', '26333a275de502adf1dd9e6ea50aa0b4021412c71490df9ed5e88a648886ee89'],
      ['maven', 'net.minecraftforge:fmlearlydisplay:26.3-66.1.8', 171641, 'ae731b1ef932310e376141df969d3671b7dd0b61', 'f6c48e1571d0db7d7c447d08a1c47e79a0113f1620c3a660fe27735c502c52bd'],
      ['maven', 'net.minecraftforge:modlauncher:10.2.6', 136147, '9594303353e913090ee1100152fd14d9ef62c5ef', '7370c0a0d59b5bb8c52a04269616abf0e3a4909e21c2b4da8670ca252c2a0834'],
      ['maven', 'org.ow2.asm:asm:9.10.1', 126151, 'ada2141c0cc52ee8f5c48cd5fa4ce0e794f22236', 'ed825d10ab1399c8c0cb669e688cf0c8c82629b4c8399b58352b68e92ca10fcb'],
      ['maven', 'net.minecraftforge:fmlcore:26.3-66.1.8', 121352, 'd828b34fc1c03117da6b1a431c83b12c26527b77', 'cc25646b25f4eb5408048b9722d0fdff05ec5d1c665cd85e2798cc6bd887fd7a'],
      ['maven', 'net.minecraftforge:securemodules:2.2.24', 101247, 'd8402fa81935b1a6440240f98079b14d0462ccac', '40cb1fa55f48e3812eb3f823019cf906d9995bc4c9015f3f8f28471315c2a656'],
      ['maven', 'org.ow2.asm:asm-util:9.10.1', 95628, '7bb9d450e8d4cbf9f9e04096c44bbfe7fba80b15', '1bb99d091fba2597dc6d51193e9bbcf0d8447e7ed96bd8f0198b18152f09655c'],
      ['maven', 'net.minecraftforge:installertools:1.4.6', 93323, '6cbb6511802e23a045dc1d69ce1412582eb5e2d6', '72e2740937852210a477f516fba8b4766a0a47415f02517c7d80e9ce5bb4b35b'],
      ['maven', 'net.sf.jopt-simple:jopt-simple:6.0-alpha-3', 79368, '02ab1a73e1e22d2b73469362a0908a98644b681d', 'd440ceb839d6adb5cfa81aa321813d60255e68a3e9ca564c91126599310abde5'],
      ['maven', 'net.minecraftforge:srgutils:0.6.6', 75476, 'e17ec4f1f08313c5b3d1753a57d4bb867b24fcee', '66db62e296555a1261a5c8f55608cfd141480792064ecc869328446b3f68eef7'],
      ['maven', 'org.ow2.asm:asm-commons:9.10.1', 74840, '4229e4c55fd8e01c23f9fe9884075cc628aacc50', '6d0abefb7cbf972ea16edb37ec14835372505063a45f976ab7ea889ed9497895'],
      ['maven', 'net.minecraftforge:srgutils:0.6.2', 74235, 'e8e7d58835222461405514ab69fd6b29726e950d', 'f10b366cdc4df20de8a50511f49fded5ea0fe8f7a476ff984a12f65a1602533e'],
      ['maven', 'org.jline:jline-terminal-jna:3.25.1', 73759, '7e39efe62b2710b9f2bbefd2911e176b2efe1105', '58ca9d719c373206af15775ee3cd5f268136ea0d0c4e009c3e96a6d4612d5c66'],
      ['maven', 'org.apache.maven:maven-artifact:3.8.8', 58097, 'c4324db6f73f14e1327da2a1acec293d75212ae7', '813233a8485cbaf97b1f9a2c17cef723b068f7260a4319cf4958f221d04b9937'],
      ['maven', 'net.minecraftforge:eventbus:7.0.6', 55369, 'e48b41bf58cf9120b76701430ba10255949915f8', '88f9fa4da5cb6ea72ca2ff11e8ac15955bb00ddf3769eac1f2c6720ff890fd56'],
      ['maven', 'org.ow2.asm:asm-tree:9.10.1', 51958, 'e244332a17564c1d1572449399a842de35881be2', '3dfb0d5b6a106cd40b5b250e39935fbf2f927f4477546a5369a3ac609cf0506b'],
      ['maven', 'com.github.jponge:lzma-java:1.3', 51041, 'a25db9d4d385ccda4825ae1b47a7a61d86e595af', '75ccc0e24d37ed5b8916e1bcffad1e067c2b1cfa21b635287f968db5c3c1963a'],
      ['maven', 'net.minecraftforge:accesstransformers:8.2.17', 41635, '8834af62843c7c8fb17d00208a3831e9efb3e6b1', 'd89305f8de0c1ba48a0e898b7da95e29262cb55d14970fcbbcade0ac93631457'],
      ['maven', 'com.electronwill.night-config:toml:3.7.4', 39542, 'aae582c90434a801bc1c34806631446f78ef1797', '835783cb048326b02dd701e04a7edaf141068da1e4554a1f1d37466bb4d7810b'],
      ['maven', 'com.nothome:javaxdelta:2.0.1', 38995, 'd4f5d077f1b15c6f67595015d69572303ad3f66d', 'a661dfcb749053fc26eada2a0a8e619a8ead1ca9eda29e1698687aa2cdd80152'],
      ['maven', 'org.ow2.asm:asm-analysis:9.10.1', 35140, '8d49f14d51f632cb1d87c88d1ceaf50db0d8af1b', 'dede75a21306b65974ecd8f87114ff6970f09fb794157a4ca09ab25c888c2bfc'],
      ['maven', 'net.minecraftforge:JarJarFileSystems:0.4.2', 33497, 'b47957ee0163282fc1116ab71e56c3d5e305d786', 'd5d1b5464fc5e44e874ebefea2eb92cb1ae01c0b8eddb8235e5b6206b69edc70'],
      ['maven', 'de.siegmar:fastcsv:2.2.2', 32060, '40562843510397296de200889d9ed5f3af155e52', 'bfda71abcd7c2b62db498deba24c14aec0e9059a9c183477840ac1bae9c98ad2'],
      ['maven', 'net.minecraftforge:binarypatcher:1.3.4', 30805, '62739687c274efb763805eff3db9acc738ca321c', 'f8cb33b4d4f038e19c70f5b7471127a407be5df2e899493828bfc17ee9859f23'],
      ['maven', 'net.minecraftforge:roimfs:1.0.0', 30240, '8a9f5b427f8e419d635ba1e347e323b355a43007', 'ed862aa6927a05e2e2a2f7486858624c390527fb77a8a6d44d9b31ee8691f423'],
      ['maven', 'net.minecraftforge:forgespi:8.0.0', 30082, '60512b0b4cbc4c3ddd82c89f89226527d21904b2', 'bd275f984edefa63769a752046587184ad8858767eb96e46ff58b3e03753c5e8'],
      ['maven', 'net.minecraftforge:javafmllanguage:26.3-66.1.8', 26589, 'dfb4c027b32ea047fd02e58cb04427fe37811aec', 'dbfb8b4afd3ffa715b5e2de1ba8fc939ab6d35634d38b8372cfdd84bc68dfa5c'],
      ['maven', 'net.minecraftforge:hash-utils:0.2.3', 22442, 'd929552990be336b5cd7fbb67c7b25cdf263f5d2', 'cecf5e68a4ddcd94cb08dde28fc7d19b3cb873343f8bfdf671f805d15cbba45b'],
      ['maven', 'net.minecraftforge:JarJarSelector:0.4.2', 16658, '01d78218008febe9715df57e1e337736dbd4e602', '1c667d815b35b39fb5878ad89d58b3ba15fc690ea7eab3a7f8e9a3b057580f35'],
      ['maven', 'net.minecraftforge:JarJarMetadata:0.4.2', 15990, 'bfc05a595d113838628a0ddc90139b4edc9445c1', 'd6ffad4eac80785bd7aff9d21ce26ebbeef419e8f7a30182f072f9f5270f87f3'],
      ['maven', 'net.minecrell:terminalconsoleappender:1.2.0', 15977, '96d02cd3b384ff015a8fef4223bcb4ccf1717c95', '912e432c9355c4b2025d788ed87fd72bb95542e2fc967ad6875fbbeb6e1c7a1c'],
      ['maven', 'net.minecraftforge:coremods-api:5.3.1', 15300, '86c7b8efae5d43de06bc7d4da4292c1ee0f543bf', '5c2f1f88ebd1a74c56c4a8fcd6d9078ff9889b64ed5ca5869af268b1e2e2f41e'],
      ['maven', 'net.minecraftforge:forge-transformers:26.3-66.1.8', 14572, '385372d8c40a03164dc0cb67bcecee8be97f0d13', '2ee13a924d23f1fa5d6e29d01848d16c1d516699926ce092254f2501e18613c7'],
      ['maven', 'net.minecraftforge:bootstrap:2.1.8', 11124, '7ce55508387cf35eeb0eb4895bd84bec854ead93', '6b0641339bc8872c4eb6978e302935d74fcc93871e3ea2b1b81f03fb3b16e708'],
      ['bundled', 'com.google.guava:failureaccess:1.0.3', 10763, 'aeaffd00d57023a2c947393ed251f0354f0985fc', 'cbfc3906b19b8f55dd7cfd6dfe0aa4532e834250d7f080bd8d211a3e246b59cb'],
      ['maven', 'net.minecraftforge:unsafe:0.9.2', 7768, '33bad02861cabd77c54a8c9d1205e8638bbbbb4f', 'f5035ab2dd1c02aa354f948a28daf2ff4215956194a98634f076ad71610fe3a4'],
      ['maven', 'net.minecraftforge:lowcodelanguage:26.3-66.1.8', 7173, 'baf5f3aa38c96f83331421b8c85bf2b7f81c0909', 'bac14dbcd84b197c9e091ab47d5c8d9057ff2bed43cc9b1535274d3d03f84ef6'],
      ['maven', 'net.minecraftforge:mclanguage:26.3-66.1.8', 4826, 'cf536dd43bdeaea656b6aeb12281a7b73537671f', 'e3df8af839466eb2218cf7a946b1c277c0996b27f350958792593c65d6959eed'],
      ['maven', 'org.jspecify:jspecify:1.0.1', 3064, '3d60fd98eb8ade73004f4195c37b6317e02cf3d7', '070d75f261fe4c5b8202508366715f7f2d4660f88c8ef7e6d3575e48c9683b66'],
      ['maven', 'net.minecraftforge:mergetool-api:1.0', 2624, '589fac8080d2eb657bb37f464151abcd25524d64', '100f0c4d658b9dd73600ce4bb9c75657e0651f0f0f5e0b2f977f85d8f495350b'],
      ['maven', 'net.minecraftforge:bootstrap-api:2.1.8', 2059, 'f77d6527282dfc12e2460a3155467f40f9a2673b', 'b9b5b5b3b441a42920eeaf181395e858642874f09f64cd7f9e4a0cd7a34b8938'],
    ],
  },
  'neoforge@26.3': {
    build: '26.3.0.109', installerSha256: '9bb6677b68ee500f48a636dc4b354bb672eec87446f26ef68814ad39df0a45bb',
    rows: [
      ['maven', 'net.neoforged:neoforge:26.3.0.109:universal', 7181613, 'aa48a2a5215dac3bf26b2f7808d0f301ebc1323a', 'f686cc384737aa29df9441fe79d18eb2df31ac2381f022221ee2d7b4f8aab7e3'],
      ['maven', 'net.fabricmc:sponge-mixin:0.17.4+mixin.0.8.7', 1539080, '5f66cc9f59b8efaa942155a3d5a30599bf6640dd', '1f0ae44db7295f8626f33b1dc0ad7f043d8954a8d6847247875fcc5dfcecc934'],
      ['minecraft', 'org.lwjgl:lwjgl-sdl:3.4.3', 989769, 'c02146735d6ff70d070c73532b435e5c893a346b', 'dcb33abcbd946553176bb668be80d7adc60cb9d919ab5c71fb01fc51cacc4c8f'],
      ['maven', 'net.neoforged.installertools:installertools:4.0.17:fatjar', 814132, 'd0e22dfef7eb7eeffa20fee4c393b3f7cad0323b', '412c5f5bd74717d62441a3d5914945122f7f44f063c90284545bb0b9ba8751b9'],
      ['maven', 'net.neoforged.fancymodloader:loader:12.0.12', 664069, 'f097a25d6289aa0b289e7cdb6de83a5c8c72f77e', '24e64f915da20669431445ffab5f567552c3e01fd3c5c2cf000e5ceb75424a27'],
      ['maven', 'net.neoforged.fancymodloader:earlydisplay:12.0.12', 393248, '08437387fd35033b1ea0d3fac7cc28ced4efdc6b', '290befe35178d17caa553fb2f42501b3e195aa1d15e8ed6a08935db82922e6f6'],
      ['maven', 'com.electronwill.night-config:core:3.9.0', 381299, '29bba7ced5c9768adda06384c61fff2c33dc5e05', 'cd890520bd3c680cf82e79f16071de9c8f367206a2f841c777d944289f343ebc'],
      ['maven', 'org.codehaus.plexus:plexus-utils:3.6.2', 272101, 'c8e32e2f08fb3a0e6caf34f1448cc69f077f4282', '7c2cdf8b4a02a2ee3f0514b8d74ad5eb6e2365eeb073a5cabd6f2d61d8f871df'],
      ['maven', 'org.jline:jline-terminal:3.20.0', 228481, 'd0ddcc708ddf527a3454c941b7b9225cc83a15ff', '12125170e795519ba6dc8010c070b53c76aae92b485c1e37530e54ab5dd08d43'],
      ['maven', 'org.jline:jline-reader:3.20.0', 171052, '8f15415b022a25b473e8e16c28ae913186ffb9c4', 'acd1c94d1e228aa7b7962f69b21ed3a9fd828eb3a63e4baf9086954e626af1f0'],
      ['maven', 'org.ow2.asm:asm:9.11', 131056, '2a2c870691d2220eb93492c88fdcd3711ab0fadb', '5fe3b469b8646e5bc53a897840952d63b712d4923d2a7a26aebc585f1fec7676'],
      ['maven', 'org.ow2.asm:asm-util:9.11', 98078, '1d4e8839681014f2530b85a1969eb5b0d8af3dd7', 'd5a23a677f31b8a7d2419895906e1fcbd9ac995beffb20944c8610c1bc377609'],
      ['maven', 'org.ow2.asm:asm-commons:9.11', 77917, '07ddfa7d6cee28f627af0bd246ef046e24e1b02a', 'fcff37e6a0227a9f5ee81a7c07f51249307fa15889b56a359ae6f773c164c22b'],
      ['maven', 'net.neoforged:srgutils:1.0.10', 72018, 'abb471237b33b19f040ada00bfbad1ec45b949b6', 'e4cbc878bc44627196b0507291d09a445fcc8ba8407601944a06d1baa03adc5c'],
      ['maven', 'org.apache.maven:maven-artifact:3.10.0', 58901, '27e1f01911be3be075ea108d4fe8fd59ae717c5c', '5f97d58b507cd49887ce5f50e41832573ea204e9cf6705c9187a51b8ade9b543'],
      ['maven', 'org.ow2.asm:asm-tree:9.11', 51954, '2e0298e7c0986f94e161de26d108c78d20547935', 'da8ad24d0bf7efb0674a906f59a7d441692b641718371f3bce6762b191a169fd'],
      ['maven', 'com.electronwill.night-config:toml:3.9.0', 43254, '8548891033db17e8f219b453cac38fb865ee4224', '475e6fa3315619294d5ab74f2eb80f0705129d43e652d3ccd5337c77d0a29a6b'],
      ['maven', 'org.ow2.asm:asm-analysis:9.11', 39663, 'f35f7706e93e0de19c256b3e7e7f43e792a8d571', 'a1421c20978ca0a330f241b17923a751a23fb1c9423fda1aba7591bb086b01d8'],
      ['maven', 'net.neoforged:bus:8.0.5', 30340, '5b2d33285ab5d1554e9798ad98c40d6ea3868bd5', '705e24f37752809499a5cd0c7dd31eaabf3d933c5d3b2060168e94e9ef62593a'],
      ['maven', 'net.neoforged:accesstransformers:11.0.2', 20292, '25dcb69c78b16669935f0ab91dff830ce192379d', 'e5f175eca04f3ab68dab45742323f5c38d1b61cf9a098b5ad85bd1d19621cdba'],
      ['minecraft', 'com.google.errorprone:error_prone_annotations:2.48.0', 20255, 'bbe30942a31d1778c74cb272321267eca82dc708', 'b49c5c958316ed67a09c699dda9aa749caf434d51d863dea599ef36a49b9c855'],
      ['maven', 'net.neoforged.accesstransformers:at-parser:11.0.2', 19331, '64aae57d6d26d69543c5275181fe6971707a4e16', '546bf36537c606b4d14cb1a313873f41fba13837d067987a32170c4a3199f08a'],
      ['maven', 'net.jodah:typetools:0.6.3', 18281, 'a01aaa6ddaea9ec07ec4f209487b7a46a526283a', '408300867804be05d1083cc0287dd3a21295a9e76090e288013ba5a4182dc96d'],
      ['maven', 'net.neoforged:JarJarSelector:0.5.3', 17083, '6b845aab8d5c8e721b4e3cd30f97722b7f8044b1', 'cd6eab297fa269bb239b7f7ecad59c831fe3f37bf02de8bddc6a9d6334c6ea10'],
      ['maven', 'net.minecrell:terminalconsoleappender:1.3.0', 16949, 'b562e9bb61235c9520e26282cdee71f8f802d1fc', '1afea1bca095068f7f4483f061feed94753be34233ddb0df9ec380fc14d5a985'],
      ['minecraft', 'com.google.j2objc:j2objc-annotations:3.1', 16762, 'a892ca9507839bbdb900d64310ac98256cab992f', '84d3a150518485f8140ea99b8a985656749629f6433c92b80c75b36aba3b099b'],
      ['maven', 'net.neoforged:JarJarMetadata:0.5.3', 15648, 'ff40c1cd721d07615d825c5bbf27705b2e3258ed', 'b3f1e2b68b9eb6cc73ee023c63fcd875db92055c2b7b69c833e8a581193a6cd1'],
      ['maven', 'org.jspecify:jspecify:1.0.1', 3064, '3d60fd98eb8ade73004f4195c37b6317e02cf3d7', '070d75f261fe4c5b8202508366715f7f2d4660f88c8ef7e6d3575e48c9683b66'],
      ['maven', 'net.neoforged:mergetool:2.0.7:api', 2550, '793b18456e92c4a7f66d9b5d8bf7a9c1c7a20b20', 'e78f586e085206e3b5699bf0a8de3ee94c59dd34d8cd5b4033e8c58e5ac9c2ec'],
      ['minecraft', 'com.google.guava:listenablefuture:9999.0-empty-to-avoid-conflict-with-guava', 2199, 'b421526c5f297295adef1c886e5246c39d4ac629', 'b372a037d4230aa57fbeffdef30fd6123f9c0c2db85d0aced00c91b974f33f99'],
    ],
  },
};

function check(valid) {
  if (!valid) throw Object.assign(new Error('依赖清单与已核验的官方构建不一致'), { code: 'HASH_MISMATCH' });
}

function releaseFor(spec) {
  check((spec?.source === 'forge' || spec?.source === 'neoforge') &&
    typeof spec.gameVersion === 'string' && /^\d+\.\d+(?:\.\d+)?$/.test(spec.gameVersion));
  const key = spec.source + '@' + spec.gameVersion;
  const release = Object.hasOwn(releases, key) && releases[key];
  check(release && spec.build === release.build && spec.installerSha256 === release.installerSha256);
  return release;
}

export function serverMappings(spec) {
  const mappings = releaseFor(spec).mappings;
  return mappings ? { ...mappings } : null;
}

export function loaderLibraries(spec, rows) {
  const release = releaseFor(spec);
  const maven = spec.source === 'forge' ? 'https://maven.minecraftforge.net/' : 'https://maven.neoforged.net/releases/';
  const paths = new Set();
  return (rows ?? release.rows).map(([repo, name, size, sha1, sha256]) => {
    check(typeof name === 'string');
    const zip = name.endsWith('@zip');
    const [group, artifact, version, ...classifier] = (zip ? name.slice(0, -4) : name).split(':');
    check(group && artifact && version && (!zip || (release.mappings && repo === 'maven' && !classifier.length)));
    if (zip) {
      const config = spec.source === 'forge' ? 'de.oceanlabs.mcp:mcp_config' : 'net.neoforged:neoform';
      check(group + ':' + artifact === config && version.startsWith(spec.gameVersion + '-'));
    }
    const parts = [...group.split('.'), artifact, version, ...classifier];
    check(classifier.length <= 1 && parts.every(part => part && /^[a-z0-9_][a-z0-9_.+-]*$/i.test(part)));
    const embedded = repo === 'installer';
    check(!embedded || (release.mappings && spec.source === 'forge' && group === 'net.minecraftforge'));
    check(['bundled', 'installer', 'minecraft', 'maven'].includes(repo) && Number.isSafeInteger(size) && size > 0 &&
      /^[a-f0-9]{40}$/.test(sha1) && /^[a-f0-9]{64}$/.test(sha256));
    const file = [artifact, version, ...classifier].join('-') + (zip ? '.zip' : '.jar');
    const path = [group.replaceAll('.', '/'), artifact, version, file].join('/');
    check(!paths.has(path.toLowerCase()));
    paths.add(path.toLowerCase());
    const bundled = repo === 'bundled' || embedded;
    const url = bundled ? null : (repo === 'minecraft' ? 'https://libraries.minecraft.net/' : maven) + path;
    return { path: 'libraries/' + path, url, bundled, ...(embedded && { fromInstaller: true }), size, sha1, sha256 };
  });
}
