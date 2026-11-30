// Round74 test-only read-only plan validator. No filesystem, copy, install,
// download, execution, public route, or caller-supplied root/path authority.
// Fixed plan objects are the only supported shape; deviations fail closed.

const SHAS = {
  generatedLauncher: "283d2675e78f9e5670330e2ed048331c533ee2d32f3746f9d56d527a74074e6c",
  mojang: "1066970b09e9c671844572291c4a871cc1ac2b85838bf7004fa0e778e10f1358",
  mojangSha1: "4707d00eb834b446575d89a61a11b5d548d8c001",
  launchJar: "ba9f7c13faa0d06582df761fba7baf5774713846acc6fa1700f97855d0d7c7be",
  asm: "8cadd43ac5eb6d09de05faecca38b917a040bb9139c7edeb4cc81c740b713281",
  asmSha1: "f0ed132a49244b042cd0e15702ab9f2ce3cc8436",
  asmAnalysis: "85b29371884ba31bb76edf22323c2c24e172c3267a67152eba3d1ccc2e041ef2",
  asmAnalysisSha1: "f97a3b319f0ed6a8cd944dc79060d3912a28985f",
  asmCommons: "9a579b54d292ad9be171d4313fd4739c635592c2b5ac3a459bbd1049cddec6a0",
  asmCommonsSha1: "406c6a2225cfe1819f102a161e54cc16a5c24f75",
  asmTree: "9929881f59eb6b840e86d54570c77b59ce721d104e6dfd7a40978991c2d3b41f",
  asmTreeSha1: "3a53139787663b139de76b627fca0084ab60d32c",
  asmUtil: "f885be71b5c90556f5f1ad1c4f9276b29b96057c497d46666fe4ddbec3cb43c6",
  asmUtilSha1: "9e23359b598ec6b74b23e53110dd5c577adf2243",
  mixin: "4631f67da980ae2ac9e6e285a7df4680645e2f37a6a14acc775f97982162c2a2",
  mixinSha1: "6a12aacc794f1078458433116e9ed42c1cc98096",
  intermediary: "6aea9971d72e14f03f2c167ee2c24edd5eb0a59fc3eaedcbdf5c2ad0f0c36786",
  intermediarySha1: "de610a8c6216662541bf345ba07ab8d099e1ec25",
  loader: "23557a7d6da3db971a6f9620cb62e7b6e6d1509f5138ebb87529877d2400e568",
  loaderSha1: "dbd932c2a3641d2c41cf9abfe47e140a5753fa86",
};
const LIBRARY_PATHS = Object.freeze({
  asm: "libraries/org/ow2/asm/asm/9.7.1/asm-9.7.1.jar",
  asmAnalysis: "libraries/org/ow2/asm/asm-analysis/9.7.1/asm-analysis-9.7.1.jar",
  asmCommons: "libraries/org/ow2/asm/asm-commons/9.7.1/asm-commons-9.7.1.jar",
  asmTree: "libraries/org/ow2/asm/asm-tree/9.7.1/asm-tree-9.7.1.jar",
  asmUtil: "libraries/org/ow2/asm/asm-util/9.7.1/asm-util-9.7.1.jar",
  mixin: "libraries/net/fabricmc/sponge-mixin/0.15.4+mixin.0.8.7/sponge-mixin-0.15.4+mixin.0.8.7.jar",
  intermediary: "libraries/net/fabricmc/intermediary/1.21.4/intermediary-1.21.4.jar",
  loader: "libraries/net/fabricmc/fabric-loader/0.16.10/fabric-loader-0.16.10.jar",
});
const LIBRARY_ORDER = Object.freeze(["asm", "asmAnalysis", "asmCommons", "asmTree", "asmUtil", "mixin", "intermediary", "loader"]);
const CACHE = Object.freeze({
  "generated-launcher": { role: "generated-launcher", size: 168438, sha256: SHAS.generatedLauncher, provenance: "official-mutable-no-published-hash-local-pin", officialHash: false, signed: false, upstreamVerified: false },
  "mojang-server": { role: "mojang-server", size: 56880250, sha1: SHAS.mojangSha1, sha256: SHAS.mojang, provenance: "official-published-hash", officialHash: true },
  "derived-launch": { role: "derived-launch", size: 986, sha256: SHAS.launchJar, provenance: "derived-local", officialHash: false },
  asm: { role: "library", size: 126093, sha1: SHAS.asmSha1, sha256: SHAS.asm, provenance: "official-published-hash", officialHash: true },
  asmAnalysis: { role: "library", size: 35126, sha1: SHAS.asmAnalysisSha1, sha256: SHAS.asmAnalysis, provenance: "official-published-hash", officialHash: true },
  asmCommons: { role: "library", size: 73459, sha1: SHAS.asmCommonsSha1, sha256: SHAS.asmCommons, provenance: "official-published-hash", officialHash: true },
  asmTree: { role: "library", size: 51939, sha1: SHAS.asmTreeSha1, sha256: SHAS.asmTree, provenance: "official-published-hash", officialHash: true },
  asmUtil: { role: "library", size: 94519, sha1: SHAS.asmUtilSha1, sha256: SHAS.asmUtil, provenance: "official-published-hash", officialHash: true },
  mixin: { role: "library", size: 1494834, sha1: SHAS.mixinSha1, sha256: SHAS.mixin, provenance: "official-published-hash", officialHash: true },
  intermediary: { role: "library", size: 701826, sha1: SHAS.intermediarySha1, sha256: SHAS.intermediary, provenance: "official-published-hash", officialHash: true },
  loader: { role: "library", size: 1387408, sha1: SHAS.loaderSha1, sha256: SHAS.loader, provenance: "official-published-hash", officialHash: true },
});
export const FIXED_PLAN = deepFreeze({
  schema: "mc001.offline-fabric-plan/v1",
  manifest: {
    game: { minecraft: "1.21.4" },
    loader: { kind: "fabric-loader", version: "0.16.10" },
    installer: { version: "1.0.1" },
  },
  loader: {
    version: "0.16.10",
    installer: "1.0.1",
    libraryOrder: [...LIBRARY_ORDER],
    libraryPaths: { ...LIBRARY_PATHS },
  },
  core: {
    topLauncher: { cacheKey: "generated-launcher" },
    game: { cacheKey: "mojang-server", minecraft: "1.21.4" },
    launchJar: { cacheKey: "derived-launch", mainClass: "net.fabricmc.loader.impl.launch.server.FabricServerLauncher",
      launchMainClass: "net.fabricmc.loader.impl.launch.knot.KnotServer", classPath: LIBRARY_ORDER.map((k) => LIBRARY_PATHS[k]) },
  },
  cache: CACHE,
});
function deepFreeze(value) {
  if (value && typeof value === "object") { for (const v of Object.values(value)) deepFreeze(v); Object.freeze(value); }
  return value;
}
export class OfflinePlanError extends Error {
  constructor(code, message) { super(`${code}: ${message}`); this.name = "OfflinePlanError"; this.code = code; }
}
function fail(code, message) { throw new OfflinePlanError(code, message); }
const FORBIDDEN_KEYS = new Set(["root", "rootDir", "path", "absPath", "localPath", "filesystemPath", "command", "executable", "start", "install", "copy", "receipt", "eula", "world"]);
function rejectAuthority(value, where = "plan") {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) { value.forEach((v, i) => rejectAuthority(v, `${where}[${i}]`)); return; }
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(k)) fail("CALLER_PATH_AUTHORITY_REJECTED", `${where}.${k} is not allowed`);
    rejectAuthority(v, `${where}.${k}`);
  }
}
function exactObject(value, expected, code, where) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(code, `${where} must be an object`);
  const actual = Object.keys(value).sort(); const want = Object.keys(expected).sort();
  if (JSON.stringify(actual) !== JSON.stringify(want)) fail(code, `${where} keys ${actual} != ${want}`);
  for (const [k, v] of Object.entries(expected)) {
    if (v && typeof v === "object" && !Array.isArray(v)) exactObject(value[k], v, code, `${where}.${k}`);
    else if (JSON.stringify(value[k]) !== JSON.stringify(v)) fail(code, `${where}.${k} mismatch`);
  }
}
export function validateOfflineFabricPlan(plan = FIXED_PLAN) {
  rejectAuthority(plan);
  if (!plan || plan.schema !== "mc001.offline-fabric-plan/v1" || Object.keys(plan).sort().join(',') !== 'cache,core,loader,manifest,schema') fail("PLAN_SCHEMA_INVALID", "schema mismatch");
  exactObject(plan.manifest, FIXED_PLAN.manifest, "MANIFEST_MISMATCH", "manifest");
  exactObject(plan.loader, FIXED_PLAN.loader, "LOADER_MISMATCH", "loader");
  exactObject(plan.cache, FIXED_PLAN.cache, "CACHE_RELATION_MISMATCH", "cache");
  exactObject(plan.core, FIXED_PLAN.core, "CORE_RELATION_MISMATCH", "core");
  for (const [key, artifact] of Object.entries(plan.cache)) {
    if (artifact.provenance === "official-published-hash") {
      if (artifact.officialHash !== true || !artifact.sha1 || !artifact.sha256) fail("PROVENANCE_MISMATCH", `${key} official hash missing`);
    } else if (artifact.provenance === "official-mutable-no-published-hash-local-pin" || artifact.provenance === "derived-local") {
      if (artifact.officialHash !== false) fail("PROVENANCE_MISMATCH", `${key} must not claim official hash`);
      if (artifact.signed === true || artifact.upstreamVerified === true) fail("PROVENANCE_MISMATCH", `${key} must not claim signed/verified`);
    } else fail("PROVENANCE_UNKNOWN", `${key} has unknown provenance`);
  }
  if (plan.cache["generated-launcher"].provenance !== "official-mutable-no-published-hash-local-pin") fail("PROVENANCE_MISMATCH", "generated launcher must be local-pinned only");
  if (plan.cache["derived-launch"].provenance !== "derived-local") fail("PROVENANCE_MISMATCH", "launch jar must be derived-local");
  if (plan.manifest.game.minecraft !== plan.core.game.minecraft) fail("GAME_RELATION_MISMATCH", "manifest/core game differs");
  if (plan.manifest.loader.version !== plan.loader.version) fail("LOADER_RELATION_MISMATCH", "manifest/loader version differs");
  if (plan.manifest.installer.version !== plan.loader.installer) fail("INSTALLER_RELATION_MISMATCH", "manifest/installer differs");
  const expectedCp = plan.loader.libraryOrder.map((k) => plan.loader.libraryPaths[k]);
  if (JSON.stringify(expectedCp) !== JSON.stringify(plan.core.launchJar.classPath)) fail("CLASSPATH_RELATION_MISMATCH", "launch classpath order differs");
  if (new Set(plan.loader.libraryOrder).size !== plan.loader.libraryOrder.length) fail("LIBRARY_DUPLICATE", "library order duplicates");
  return { ok: true, status: "prepared-not-installed", blockers: ["CORE_RECEIPT_REQUIRED", "EULA_REQUIRED", "NO_RUNTIME_PROOF"],
    relations: { game: plan.manifest.game.minecraft, loader: plan.manifest.loader.version, installer: plan.manifest.installer.version,
      classPathCount: expectedCp.length, generatedLauncher: plan.cache["generated-launcher"].sha256, derivedLaunch: plan.cache["derived-launch"].sha256 } };
}
