// Build the macOS app: fixed Node + LICENSE + hash, whitelisted backend runtime + production dep tree,
// Web dist, frontend/backend dependency licenses, NOTICE. Validates paths/types; refuses symlink escape.
import fs from "node:fs";
import { bundleVersion } from "./bundle-version.mjs";
import { nativeComponents } from "./native-components.mjs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

const [repoArg, appArg, ...flags] = process.argv.slice(2);
const archFlagIdx = flags.indexOf("--arch");
const targetArch = archFlagIdx >= 0 ? flags[archFlagIdx + 1] : (process.env.MC001_SHELL_ARCH ?? "arm64");
const releaseMode = flags.includes("--release") || process.env.MC001_RELEASE === "1";
const adHoc = flags.includes("--adhoc");
const sourceIdentityMode = flags.includes("--source-identity");
const verifyManifestIdx = flags.indexOf("--verify-release-manifest");
if (!repoArg) { console.error("usage: package.mjs <repo> <app> [--arch arm64|x86_64] [--release] [--adhoc] | --source-identity | --verify-release-manifest <path>"); process.exit(2); }
if (!["arm64", "x86_64"].includes(targetArch)) { console.error(`refuse: unsupported --arch ${targetArch}`); process.exit(2); }
const repo = fs.realpathSync(path.resolve(repoArg));
const sha40 = /^[0-9a-f]{40}$/;
const SOURCE_IDENTITY_SCHEMA = "mc001.source-identity/v1";
class ReleaseSourceError extends Error {}
function gitOut(args) {
  try {
    return execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0" },
    }).trim();
  } catch (error) {
    throw new ReleaseSourceError(`git ${args.join(" ")} failed: ${String(error.stderr ?? error.message).trim()}`);
  }
}
function readSourceIdentity({ requireClean = false } = {}) {
  const top = fs.realpathSync(gitOut(["rev-parse", "--show-toplevel"]));
  if (top !== repo) throw new ReleaseSourceError(`repo is not Git top-level: ${repo} != ${top}`);
  const commit = gitOut(["rev-parse", "HEAD"]);
  const commitTree = gitOut(["rev-parse", "HEAD^{tree}"]);
  if (!sha40.test(commit) || !sha40.test(commitTree)) throw new ReleaseSourceError("git commit/tree must be full 40-hex");
  const status = gitOut(["status", "--porcelain=v1", "--untracked-files=normal"]);
  const dirty = status.length > 0;
  if (requireClean && dirty) throw new ReleaseSourceError("release refuses dirty worktree (git status is not empty)");
  return { schema: SOURCE_IDENTITY_SCHEMA, commit, commitTree, dirty };
}
function validateSourceIdentity(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ReleaseSourceError("sourceIdentity must be an object");
  const keys = Object.keys(value).sort();
  if (keys.join(",") !== "commit,commitTree,dirty,schema") throw new ReleaseSourceError("sourceIdentity schema keys mismatch");
  if (value.schema !== SOURCE_IDENTITY_SCHEMA) throw new ReleaseSourceError("sourceIdentity schema mismatch");
  if (!sha40.test(value.commit) || !sha40.test(value.commitTree)) throw new ReleaseSourceError("sourceIdentity commit/tree must be 40-hex");
  if (value.dirty !== false) throw new ReleaseSourceError("release sourceIdentity must have dirty=false");
  return value;
}
function readReleaseManifest(file) {
  let data;
  try { data = JSON.parse(fs.readFileSync(path.resolve(file), "utf8")); } catch (e) { throw new ReleaseSourceError(`release manifest unreadable: ${e.message}`); }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new ReleaseSourceError("release manifest must be an object");
  if (data.schema !== "mc001.release-manifest/v1" || data.release !== true) throw new ReleaseSourceError("release manifest schema/release mismatch");
  if (data.verificationScope !== "source-identity+schema; artifact hashes declared-not-verified unless --artifact-dir") throw new ReleaseSourceError("release manifest verificationScope missing/mismatch");
  validateSourceIdentity(data.sourceIdentity);
  if (!data.sourceVerification || typeof data.sourceVerification !== "object" || !Number.isSafeInteger(data.sourceVerification.backendTrackedFilesVerified) || data.sourceVerification.backendTrackedFilesVerified < 0 || typeof data.sourceVerification.method !== "string") throw new ReleaseSourceError("release manifest sourceVerification missing/mismatch");
  if (typeof data.artifactVerificationScope !== "string" || !data.artifactVerificationScope.includes("declared")) throw new ReleaseSourceError("release manifest artifactVerificationScope missing/mismatch");
  if (!data.artifact || typeof data.artifact !== "object" || Array.isArray(data.artifact)) throw new ReleaseSourceError("release manifest artifact missing");
  for (const key of ["treeHash", "shellSha256", "manifestSha256"]) if (typeof data.artifact[key] !== "string" || !/^[0-9a-f]{64}$/.test(data.artifact[key])) throw new ReleaseSourceError(`release manifest artifact.${key} must be sha256`);
  return data;
}
function headBackendTree() {
  const raw = execFileSync("git", ["-C", repo, "ls-tree", "-r", "-z", "HEAD", "--", "backend"], { encoding: "buffer", env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0" } });
  const map = new Map();
  for (const entry of raw.toString("utf8").split("\0").filter(Boolean)) {
    const [meta, p] = entry.split("\t");
    const [mode, type, blob] = meta.split(" ");
    if (type === "blob" && (mode === "100644" || mode === "100755")) map.set(p, blob);
  }
  return map;
}
function gitBlob(blob) {
  return execFileSync("git", ["-C", repo, "cat-file", "blob", blob], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0" } });
}
function verifyPackagedBackend(root) {
  const tracked = headBackendTree();
  const base = path.join(root, "Contents/Resources/backend");
  if (!fs.existsSync(base)) throw new ReleaseSourceError("packaged backend directory missing");
  let verified = 0; const extras = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) throw new ReleaseSourceError(`packaged backend symlink refused: ${path.relative(root, full)}`);
      if (st.isDirectory()) { if (path.relative(base, full).split(path.sep)[0] === "node_modules") continue; walk(full); continue; }
      const rel = `backend/${path.relative(base, full).split(path.sep).join("/")}`;
      const blob = tracked.get(rel);
      if (!blob) { extras.push(rel); continue; }
      const expected = gitBlob(blob);
      const actual = fs.readFileSync(full);
      if (!actual.equals(expected)) throw new ReleaseSourceError(`packaged backend bytes differ from HEAD blob: ${rel}`);
      verified += 1;
    }
  };
  walk(base);
  if (extras.length) throw new ReleaseSourceError(`packaged backend contains untracked files: ${extras.slice(0, 5).join(", ")}`);
  return { verified, trackedBackendFiles: tracked.size, extra: 0 };
}
function treeHashOf(root, exclude = new Set()) {
  const rows = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name); const rel = path.relative(root, full);
      if (exclude.has(rel)) continue;
      const st = fs.lstatSync(full);
      if (st.isDirectory()) walk(full);
      else if (!st.isSymbolicLink()) rows.push(`${rel} ${createHash("sha256").update(fs.readFileSync(full)).digest("hex")}`);
    }
  };
  walk(root);
  return createHash("sha256").update(rows.join("\n")).digest("hex");
}
function verifySeal(bundle) {
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--all-architectures", bundle], { timeout: 60000 });
}
function seal(target) {
  // A local ad-hoc seal provides integrity only. It has no signing identity
  // and does not imply that Apple notarized the application.
  execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", "--timestamp=none", target], { timeout: 60000 });
}
function verifyArtifactDir(manifest, artifactDir) {
  const app = fs.realpathSync(path.resolve(artifactDir));
  const shell = path.join(app, "Contents/MacOS/mc001-shell");
  const manifestFile = `${app}.manifest.json`;
  if (!fs.existsSync(shell) || !fs.existsSync(manifestFile)) throw new ReleaseSourceError("artifact-dir missing shell/manifest");
  const appManifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  validateSourceIdentity(appManifest.sourceIdentity);
  if (appManifest.sourceIdentity.commit !== manifest.sourceIdentity.commit || appManifest.sourceIdentity.commitTree !== manifest.sourceIdentity.commitTree) throw new ReleaseSourceError("artifact manifest sourceIdentity mismatch");
  const shellSha = createHash("sha256").update(fs.readFileSync(shell)).digest("hex");
  const manifestSha = createHash("sha256").update(fs.readFileSync(manifestFile)).digest("hex");
  const treeHash = treeHashOf(app, new Set(["Contents/Resources/BUILD_MANIFEST.json"]));
  if (shellSha !== manifest.artifact.shellSha256 || manifestSha !== manifest.artifact.manifestSha256 || treeHash !== manifest.artifact.treeHash) throw new ReleaseSourceError("artifact bundle hash mismatch");
  if (appManifest.signature === "ad-hoc") {
    const embedded = path.join(app, "Contents/Resources/BUILD_MANIFEST.json");
    if (!fs.readFileSync(embedded).equals(fs.readFileSync(manifestFile))) {
      throw new ReleaseSourceError("embedded build manifest differs from the external copy");
    }
    const payload = treeHashOf(app, new Set(["Contents/Resources/BUILD_MANIFEST.json", "Contents/MacOS/mc001-shell", "Contents/_CodeSignature"]));
    if (payload !== appManifest.payloadTreeHash) throw new ReleaseSourceError("sealed payload hash mismatch");
    verifySeal(app);
  }
  if (appManifest.nativeComponents !== undefined) {
    const actual = nativeComponents(app, manifest.artifact.arch);
    if (appManifest.arch !== manifest.artifact.arch || JSON.stringify(actual) !== JSON.stringify(appManifest.nativeComponents)) {
      throw new ReleaseSourceError("Native components do not match the declared architecture");
    }
  }
  return { artifactVerified: true, shellSha256: shellSha, manifestSha256: manifestSha, treeHash };
}
if (sourceIdentityMode) {
  try { const identity = readSourceIdentity({ requireClean: releaseMode }); console.log(JSON.stringify(identity, null, 2)); process.exit(0); }
  catch (error) { console.error(`refuse: ${error.message}`); process.exit(3); }
}
if (flags.includes("--verify-packaged-backend")) {
  const target = flags[flags.indexOf("--verify-packaged-backend") + 1];
  if (!target) { console.error("refuse: --verify-packaged-backend requires an app path"); process.exit(2); }
  try { console.log(JSON.stringify({ ok: true, ...verifyPackagedBackend(path.resolve(target)) }, null, 2)); process.exit(0); }
  catch (error) { console.error(`refuse: ${error.message}`); process.exit(3); }
}
if (verifyManifestIdx >= 0) {
  const file = flags[verifyManifestIdx + 1];
  const artifactIdx = flags.indexOf("--artifact-dir");
  if (!file) { console.error("refuse: --verify-release-manifest requires a path"); process.exit(2); }
  try {
    const manifest = readReleaseManifest(file);
    const current = readSourceIdentity({ requireClean: false });
    if (current.commit !== manifest.sourceIdentity.commit || current.commitTree !== manifest.sourceIdentity.commitTree) throw new ReleaseSourceError("release manifest source identity does not match current Git HEAD");
    const artifact = artifactIdx >= 0 ? (() => { const p = flags[artifactIdx + 1]; if (!p) throw new ReleaseSourceError("--artifact-dir requires a path"); return verifyArtifactDir(manifest, p); })() : { artifactVerified: false };
    console.log(JSON.stringify({ ok: true, manifest: path.resolve(file), sourceIdentity: manifest.sourceIdentity, ...artifact, note: artifact.artifactVerified ? "source identity + actual bundle hashes recomputed" : "schema + source identity only; artifact hashes are declared, not recomputed (use --artifact-dir)" }, null, 2));
    process.exit(0);
  } catch (error) { console.error(`refuse: ${error.message}`); process.exit(3); }
}
if (!appArg) { console.error("usage: package.mjs <repo> <app> [--arch arm64|x86_64] [--release] [--adhoc]"); process.exit(2); }
// Release source check happens before touching app/build files: dirty source can never package.
let releaseSource = null;
if (releaseMode) {
  try { releaseSource = readSourceIdentity({ requireClean: true }); }
  catch (error) { console.error(`refuse: ${error.message}`); process.exit(3); }
}
const finalApp = path.resolve(appArg);
const buildRoot = fs.realpathSync(path.join(repo, "desktop/shell/.build"));
const appParent = fs.realpathSync(path.dirname(finalApp));
const expectedAppName = targetArch === "arm64" ? "BlockIsle.app" : "BlockIsle-Intel.app";
if (appParent !== buildRoot || path.basename(finalApp) !== expectedAppName) { console.error(`refuse: app target must be .build/${expectedAppName}`); process.exit(2); }
// Release builds never write the final app path until an exclusive staged tree is complete.
const stagingRoot = releaseMode ? fs.mkdtempSync(path.join(buildRoot, ".release-stage-")) : null;
let stagePublished = false;
if (stagingRoot) process.on("exit", () => { if (!stagePublished) { try { fs.rmSync(stagingRoot, { recursive: true, force: true }); } catch {} } });
const app = stagingRoot ? path.join(stagingRoot, expectedAppName) : finalApp;
const need = (rel) => { const p = path.join(repo, rel); if (!fs.existsSync(p)) { console.error(`missing ${rel}`); process.exit(2); } return p; };
need("backend/server/main.js"); need("frontend/dist/index.html");
need("frontend/dist/LICENSES.txt");
const backendVersion = JSON.parse(fs.readFileSync(path.join(repo, "backend/package.json"), "utf8")).version;
const buildVersion = bundleVersion(backendVersion);
if (!process.env.MC001_BACKEND_CANONICAL) { console.error("refuse: MC001_BACKEND_CANONICAL missing; run through build_and_smoke.sh with explicit canonical file"); process.exit(2); }
const pinned = JSON.parse(fs.readFileSync(path.join(repo, "desktop/shell/node-versions.json"), "utf8"));
const shellArch = (bin) => {
  try { return execFileSync("/usr/bin/lipo", ["-archs", bin], { encoding: "utf8" }).trim().split(/\s+/).filter(Boolean); }
  catch (error) { console.error(`refuse: cannot read architecture of ${bin}: ${error.message}`); process.exit(2); }
};

const nodePin = pinned[targetArch === "x86_64" ? "darwin-x64" : "darwin-arm64"];
let archiveHash = null;
let nodeVersion;
let nodeArch;
let nodeBin;
let nodeHash;
let nodeLicense = null;
let x64ShellSource;
if (targetArch === "arm64") {
  // Default arm64 path stays strict: exact version + arch + bundled process.execPath + sha.
  nodeVersion = process.versions.node;
  nodeArch = process.arch;
  if (nodeVersion !== pinned.node) { console.error(`refuse: Node version ${nodeVersion} != ${pinned.node}`); process.exit(2); }
  if (nodeArch !== "arm64") { console.error(`refuse: Node arch ${nodeArch} != arm64`); process.exit(2); }
  nodeBin = fs.realpathSync(process.execPath);
  const nodeDir = path.dirname(path.dirname(nodeBin));
  nodeLicense = path.join(nodeDir, "LICENSE");
  if (!fs.existsSync(nodeLicense)) { console.error("refuse: Node LICENSE missing (NOTICE would be false)"); process.exit(2); }
  nodeHash = createHash("sha256").update(fs.readFileSync(nodeBin)).digest("hex");
  if (process.env.MC001_NODE_ARM64_TAR !== undefined) {
    archiveHash = createHash("sha256").update(fs.readFileSync(process.env.MC001_NODE_ARM64_TAR)).digest("hex");
    const licenseHash = createHash("sha256").update(fs.readFileSync(nodeLicense)).digest("hex");
    if (archiveHash !== nodePin.tarSha256 || nodeHash !== nodePin.binSha256 || licenseHash !== pinned.license.sha256) {
      console.error("refuse: arm64 Node archive, binary or LICENSE differs from the pin");
      process.exit(2);
    }
  }
} else {
  // Only the pinned Intel archive is accepted. Inspect the binary statically
  // so even cross-packaging never invokes Rosetta on an Apple silicon host.
  // Requires an actual x86_64 Swift shell binary (not the arm64 default) and its own Node LICENSE from same tar.
  const tarPath = process.env.MC001_NODE_X64_TAR;
  const x64Shell = process.env.MC001_SHELL_X64_BIN;
  const x64 = pinned["darwin-x64"];
  if (!tarPath || !x64Shell) { console.error("refuse: x86_64 requires MC001_NODE_X64_TAR + MC001_SHELL_X64_BIN"); process.exit(2); }
  const tarAbs = fs.realpathSync(path.resolve(tarPath));
  const tarHash = createHash("sha256").update(fs.readFileSync(tarAbs)).digest("hex");
  if (tarHash !== x64.tarSha256) { console.error(`refuse: x64 tar sha mismatch (${tarHash} != pinned ${x64.tarSha256})`); process.exit(2); }
  archiveHash = tarHash;
  const shellAbs = fs.realpathSync(path.resolve(x64Shell));
  const archs = shellArch(shellAbs);
  if (!archs.includes("x86_64") || archs.includes("arm64")) { console.error(`refuse: x64 shell binary architecture must be x86_64 only, got ${archs.join(",")}`); process.exit(2); }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mc001-x64-pkg-"));
  process.once("exit", () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
  try {
    execFileSync("/usr/bin/tar", ["-xf", tarAbs, "-C", tmp, `${path.basename(x64.tar).replace(/\.tar\.xz$/, "")}/bin/node`, `${path.basename(x64.tar).replace(/\.tar\.xz$/, "")}/LICENSE`]);
    const root = path.join(tmp, path.basename(x64.tar).replace(/\.tar\.xz$/, ""));
    nodeBin = path.join(root, "bin/node");
    nodeLicense = path.join(root, "LICENSE");
    nodeHash = createHash("sha256").update(fs.readFileSync(nodeBin)).digest("hex");
    if (nodeHash !== x64.binSha256) { console.error(`refuse: x64 node bin sha mismatch`); process.exit(2); }
    const licenseHash = createHash("sha256").update(fs.readFileSync(nodeLicense)).digest("hex");
    if (licenseHash !== pinned.license.sha256) { console.error("refuse: x64 Node LICENSE sha mismatch"); process.exit(2); }
    if (shellArch(nodeBin).join(",") !== "x86_64" || x64.tar !== "node-v" + pinned.node + "-darwin-x64.tar.xz") {
      console.error("refuse: x64 Node version or architecture does not match pin");
      process.exit(2);
    }
    nodeVersion = pinned.node;
    nodeArch = "x86_64";
    fs.copyFileSync(nodeBin, path.join(tmp, "node"));
    fs.copyFileSync(nodeLicense, path.join(tmp, "LICENSE"));
    nodeBin = path.join(tmp, "node");
    nodeLicense = path.join(tmp, "LICENSE");
    fs.rmSync(root, { recursive: true, force: true });
    x64ShellSource = shellAbs;
  } catch (error) {
    console.error(`refuse: x64 package preparation failed: ${error.message}`);
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(2);
  }
}

const copyFileSafe = (src, dst) => { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); };
const copyTreeSafe = (src, dst, { exclude = () => false } = {}) => {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) {
    const real = fs.realpathSync(src);
    if (!real.startsWith(repo + path.sep)) throw new Error(`symlink escapes repo: ${src} -> ${real}`);
    const rst = fs.statSync(real);
    if (rst.isDirectory()) { fs.mkdirSync(dst, { recursive: true }); for (const n of fs.readdirSync(real)) { if (exclude(n, path.join(real, n))) continue; copyTreeSafe(path.join(real, n), path.join(dst, n), { exclude }); } }
    else copyFileSafe(real, dst);
    return;
  }
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const n of fs.readdirSync(src)) { if (exclude(n, path.join(src, n))) continue; copyTreeSafe(path.join(src, n), path.join(dst, n), { exclude }); }
  } else copyFileSafe(src, dst);
};
const licenseFiles = (pkgDir) => fs.readdirSync(pkgDir).filter((n) => /^(LICENSE|COPYING|NOTICE)/i.test(n) && fs.lstatSync(path.join(pkgDir, n)).isFile());
const collectClosure = (pkgJsonPath, modulesRoot) => {
  const root = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
  const queue = Object.keys(root.dependencies || {});
  const seen = new Set();
  while (queue.length) {
    const name = queue.shift();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const pkgDir = path.join(modulesRoot, name);
    if (!fs.existsSync(pkgDir)) { console.error(`refuse: dependency ${name} missing in ${modulesRoot}`); process.exit(2); }
    const st = fs.lstatSync(pkgDir);
    if (st.isSymbolicLink()) { const real = fs.realpathSync(pkgDir); if (!real.startsWith(modulesRoot + path.sep)) { console.error(`refuse: dep symlink escapes: ${name}`); process.exit(2); } }
    const depPkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    for (const d of Object.keys(depPkg.dependencies || {})) queue.push(d);
  }
  return [...seen].sort();
};

// Keep the protection when this entry point is called directly as well.
const existingApp = fs.lstatSync(finalApp, { throwIfNoEntry: false });
if (existingApp) {
  if (releaseMode) { console.error("refuse: release requires a fresh app destination; existing output is never overwritten"); process.exit(3); }
  if (process.env.MC001_REPLACE_EXISTING_APP !== "1" || !existingApp.isDirectory() || existingApp.isSymbolicLink()) {
    console.error("refuse: app destination already exists; use a fresh worktree (replacement requires explicit MC001_REPLACE_EXISTING_APP=1)");
    process.exit(2);
  }
  if (fs.realpathSync(finalApp) !== path.join(buildRoot, expectedAppName)) {
    console.error("refuse: existing app does not resolve to the expected private build destination");
    process.exit(2);
  }
  fs.rmSync(finalApp, { recursive: true, force: true });
}
const contents = path.join(app, "Contents");
fs.mkdirSync(path.join(contents, "MacOS"), { recursive: true });
fs.mkdirSync(path.join(contents, "Resources"), { recursive: true });
const shellSource = targetArch === "x86_64" ? x64ShellSource : need("desktop/shell/.build/mc001-shell");
if (targetArch === "arm64") {
  const armArchs = shellArch(shellSource);
  if (!armArchs.includes("arm64") || armArchs.includes("x86_64")) { console.error(`refuse: arm64 shell binary architecture must be arm64 only, got ${armArchs.join(",")}`); process.exit(2); }
}
fs.copyFileSync(shellSource, path.join(contents, "MacOS/mc001-shell"));
fs.chmodSync(path.join(contents, "MacOS/mc001-shell"), 0o755);

const generationRenameSource = need("desktop/shell/native/generation-rename.c");
const generationRenameBin = path.join(contents, "MacOS/mc001-generation-rename");
execFileSync("/usr/bin/xcrun", ["--sdk", "macosx", "clang", "-std=c11", "-Wall", "-Wextra", "-Werror",
  "-arch", targetArch, "-mmacosx-version-min=13.0", "-o", generationRenameBin, generationRenameSource]);
fs.chmodSync(generationRenameBin, 0o755);

const iconTmp = fs.mkdtempSync(path.join(os.tmpdir(), "mc001-icon-"));
try {
  const iconset = path.join(iconTmp, "BlockIsle.iconset");
  execFileSync("/usr/bin/xcrun", ["--sdk", "macosx", "swift", need("desktop/shell/draw-icon.swift"), iconset]);
  execFileSync("/usr/bin/iconutil", ["-c", "icns", iconset, "-o", path.join(contents, "Resources/BlockIsle.icns")]);
} finally {
  fs.rmSync(iconTmp, { recursive: true, force: true });
}

fs.writeFileSync(path.join(contents, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>mc001-shell</string>
<key>CFBundleIconFile</key><string>BlockIsle.icns</string>
<key>CFBundleIdentifier</key><string>com.mc001.console.shell</string>
<key>CFBundleName</key><string>方屿 BlockIsle</string>
<key>CFBundleDisplayName</key><string>方屿 BlockIsle</string>
<key>CFBundleDevelopmentRegion</key><string>zh_CN</string>
<key>LSRequiresNativeExecution</key><true/>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>${backendVersion}</string>
<key>CFBundleVersion</key><string>${buildVersion}</string>
<key>LSMinimumSystemVersion</key><string>13.0</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
`);

const runtimeDir = path.join(contents, "Resources/runtime");
fs.mkdirSync(runtimeDir, { recursive: true });
copyFileSafe(nodeBin, path.join(runtimeDir, "node"));
fs.chmodSync(path.join(runtimeDir, "node"), 0o755);
fs.writeFileSync(path.join(runtimeDir, "node.sha256"), `${nodeHash}\n`);
if (nodeLicense) copyFileSafe(nodeLicense, path.join(runtimeDir, "LICENSE-node"));

// Backend: whitelist runtime dirs/files; exclude fixture-server/private/future data; include production dep closure.
const backendSrc = path.join(repo, "backend");
const backendDst = path.join(contents, "Resources/backend");
for (const dir of ["server", "core", "db", "auth", "runtime", "storage", "sources", "components", "imports", "ai"]) {
  const src = path.join(backendSrc, dir);
  if (fs.existsSync(src)) copyTreeSafe(src, path.join(backendDst, dir), { exclude: (n) => n.startsWith(".") || n === "fixture-server.mjs" || n.startsWith("fixture-server.") });
}
copyFileSafe(path.join(backendSrc, "package.json"), path.join(backendDst, "package.json"));
const backendDeps = collectClosure(path.join(backendSrc, "package.json"), path.join(backendSrc, "node_modules"));
const backendLicenseFiles = [];
const backendLicenseSummary = [];
for (const dep of backendDeps) {
  const pkgDir = path.join(backendSrc, "node_modules", dep);
  // tar-stream also supports the Bare runtime. Its native add-ons include
  // Intel, iOS and other non-host binaries that Node never loads. Retain
  // package metadata, JS and every licence; omit only Bare's prebuilds.
  const bareNative = ["bare-buffer", "bare-fs", "bare-path", "bare-url"].includes(dep);
  copyTreeSafe(pkgDir, path.join(backendDst, "node_modules", dep), {
    exclude: (name, file) => bareNative && name === "prebuilds" && path.dirname(file) === pkgDir,
  });
  const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
  const identifier = typeof manifest.license === "string" ? manifest.license : "包清单未列明";
  backendLicenseSummary.push(`${dep}@${manifest.version}（${identifier}）`);
  for (const file of licenseFiles(pkgDir).sort()) {
    const relative = `Resources/licenses/backend/${dep.replace("/", "_")}/${file}`;
    copyFileSafe(path.join(pkgDir, file), path.join(contents, relative));
    backendLicenseFiles.push(relative);
  }
}

// Frontend: production dep closure licenses (bundle includes React/ReactDOM code).
const frontDir = path.join(repo, "frontend");
fs.mkdirSync(path.join(contents, "Resources/licenses/frontend"), { recursive: true });
const frontDeps = collectClosure(path.join(frontDir, "package.json"), path.join(frontDir, "node_modules"));
for (const dep of frontDeps) {
  const pkgDir = path.join(frontDir, "node_modules", dep);
  for (const lic of licenseFiles(pkgDir)) copyFileSafe(path.join(pkgDir, lic), path.join(contents, `Resources/licenses/frontend/${dep.replace("/", "_")}/${lic}`));
}
copyTreeSafe(path.join(frontDir, "dist"), path.join(contents, "Resources/frontend/dist"));

let releaseBackendProof = null;
if (releaseMode) {
  try {
    // Every packaged backend source/package.json file must be a HEAD Git blob with exact bytes.
    releaseBackendProof = verifyPackagedBackend(app);
    const finalSource = readSourceIdentity({ requireClean: true });
    if (finalSource.commit !== releaseSource.commit || finalSource.commitTree !== releaseSource.commitTree) throw new ReleaseSourceError("source identity changed mid-build");
    releaseSource = finalSource;
  } catch (error) {
    // Release never had a prior destination (refused above); remove only this failed new app.
    try { fs.rmSync(app, { recursive: true, force: true }); } catch {}
    console.error(`refuse: release verification failed; new app removed: ${error.message}`);
    process.exit(3);
  }
}
const notice = [
  `方屿 BlockIsle ${backendVersion}。本包未使用 Developer ID 签名，未经 Apple 公证，构建目标为 macOS 13.0。验收范围见对应发行记录。`,
  `构建时 dev 部署状态为 ${process.env.MC001_DEV_DEPLOY_STATUS ?? `pending-deploy-${backendVersion}`}，dev 版本为 ${process.env.MC001_DEV_DEPLOYED_VERSION ?? "unknown"}。`,
  "此版本的方屿 BlockIsle 仓库没有单独的项目许可文件。以下许可信息适用于各自的第三方软件。",
  `Node.js ${nodeVersion} ${nodeArch} 及随附组件的许可见 Resources/runtime/LICENSE-node。Node 可执行文件 sha256=${nodeHash}`,
  `Node.js 官方发行文件：${pinned.sourceBase}${nodePin.tar}。`,
  archiveHash ? `打包使用已校验的 ${targetArch} 归档，归档 sha256=${archiveHash}。` : "打包使用本机安装的 arm64 Node.js。",
  `后端运行时依赖及其包清单中的许可：${backendLicenseSummary.join("、")}。许可原文见 Resources/licenses/backend/。`,
  `前端运行时依赖：${frontDeps.join("、")}。许可原文见 Resources/licenses/frontend/。`,
  "Web 界面可通过 /app/LICENSES.txt 阅读随包分发的许可和声明。",
  "不包含用户数据；运行数据写入 OS 应用数据目录或 MC001_DATA_DIR。",
].join("\n") + "\n";
fs.writeFileSync(path.join(contents, "Resources/NOTICE"), notice);
const webLicenseReport = path.join(contents, "Resources/frontend/dist/LICENSES.txt");
const extraLicenseFiles = [...(nodeLicense ? ["Resources/runtime/LICENSE-node"] : []), ...backendLicenseFiles];
const desktopLicenseText = extraLicenseFiles.map(relative =>
  `\n\n## ${relative}\n\n${fs.readFileSync(path.join(contents, relative), "utf8")}`,
);
fs.appendFileSync(webLicenseReport, `\n\n# BlockIsle desktop NOTICE\n\n${notice}${desktopLicenseText.join("")}`);

const backendTreeRows = (() => {
  const rows = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = path.relative(path.join(contents, "Resources/backend"), full);
      if (rel.startsWith("node_modules")) continue;
      const st = fs.lstatSync(full);
      if (st.isDirectory()) walk(full);
      else rows.push(`${rel} ${createHash("sha256").update(fs.readFileSync(full)).digest("hex")}`);
    }
  };
  walk(path.join(contents, "Resources/backend"));
  return rows;
})();
const backendTreeHash = createHash("sha256").update(backendTreeRows.join("\n")).digest("hex");
const treeFiles = (root, excludeRel = new Set()) => {
  const rows = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = path.relative(root, full);
      if (excludeRel.has(rel)) continue;
      const st = fs.lstatSync(full);
      if (st.isDirectory()) walk(full);
      else rows.push(`${rel} ${createHash("sha256").update(fs.readFileSync(full)).digest("hex")}`);
    }
  };
  walk(root);
  return rows;
};
const distRoot = path.join(contents, "Resources/frontend/dist");
const distRows = treeFiles(distRoot);
const frontendDistTreeHash = createHash("sha256").update(distRows.join("\n")).digest("hex");
// Seal the helper first. Keep the upstream Node executable byte-for-byte
// identical, including its original signature, and seal the outer app last.
if (adHoc) seal(path.join(contents, "MacOS/mc001-generation-rename"));
const embeddedName = "Contents/Resources/BUILD_MANIFEST.json";
const shellName = "Contents/MacOS/mc001-shell";
const shellInputSha = createHash("sha256").update(fs.readFileSync(shellSource)).digest("hex");
const manifest = {
  schemaVersion: adHoc ? 2 : 1,
  appVersion: backendVersion,
  productName: "方屿 BlockIsle",
  nativeComponents: nativeComponents(app, targetArch),
  bundleVersion: buildVersion,
  arch: targetArch,
  verifiedOnHardware: false,
  candidate: backendVersion,
  acceptance: "not-full-acceptance",
  backendVersion,
  devDeploy: process.env.MC001_DEV_DEPLOY_STATUS ?? `pending-deploy-${backendVersion}`,
  deployedDevVersion: process.env.MC001_DEV_DEPLOYED_VERSION ?? "unknown",
  qaHighRisk: process.env.MC001_QA_HIGH_RISK ?? "unknown",
  signed: adHoc,
  signature: adHoc ? "ad-hoc" : "none",
  developerIdSigned: false,
  builtAt: new Date().toISOString(),
  snapshotNote: "每次 build 重新计算；不得用旧 manifest 声称对应新源码",
  node: { version: nodeVersion, arch: nodeArch, sha256: nodeHash, licenseSha256: nodeLicense ? createHash("sha256").update(fs.readFileSync(nodeLicense)).digest("hex") : null },
  source: { official: pinned.sourceBase, tar: nodePin.tar, tarSha256: archiveHash },
  // The code signature covers this manifest and changes the main executable.
  // Only the external release manifest can hold hashes of the final sealed app.
  ...(adHoc ? {
    inputShellSha256: shellInputSha,
    payloadTreeHash: treeHashOf(app, new Set([embeddedName, shellName, "Contents/_CodeSignature"])),
  } : { shellSha256: shellInputSha, treeHash: treeHashOf(app, new Set([embeddedName])) }),
  backendDeps,
  backendCanonicalHash: process.env.MC001_BACKEND_CANONICAL,
  backendCanonicalFile: process.env.MC001_CANONICAL_FILE ?? null,
  backendCanonicalExpectedSha256: process.env.MC001_CANONICAL_EXPECTED_SHA ?? null,
  backendCanonicalFileSet: "backend regular files incl tests; exclude node_modules/*, *.log, .DS_Store; UTF-8 path byte sort; sha256hex + two spaces + backend/relpath + LF; sha256",
  backendTreeHash,
  frontDeps,
  frontendDistFiles: distRows.length,
  frontendDistTreeHash,
  unsigned: !adHoc,
  notarized: false,
  minOSDeclared: "13.0",
  minOSVerifiedOnThisMachine: false,
  x86_64Built: targetArch === "x86_64",
  ...(releaseSource ? {
    sourceIdentity: releaseSource,
    sourceVerification: {
      backendTrackedFilesVerified: releaseBackendProof.verified,
      method: "packaged backend files matched git HEAD tree membership + exact blob bytes",
      generatedInputs: "shell/frontend dist/backend dependency closures are declared build inputs, not verified built from HEAD",
    },
    artifactVerificationScope: "declared hashes; recompute actual bundle with --verify-release-manifest <file> --artifact-dir <app>",
  } : {}),
};
fs.mkdirSync(path.dirname(path.join(contents, "Resources/BUILD_MANIFEST.json")), { recursive: true });
fs.writeFileSync(path.join(app, embeddedName), JSON.stringify(manifest, null, 2) + "\n");
if (adHoc) {
  seal(app);
  verifySeal(app);
}
const treeRows = treeFiles(app, new Set([embeddedName]));
const treeHash = createHash("sha256").update(treeRows.join("\n")).digest("hex");
const shellSha256 = createHash("sha256").update(fs.readFileSync(path.join(app, shellName))).digest("hex");
const finalManifestPath = `${finalApp}.manifest.json`;
const finalReleaseManifestPath = `${finalApp}.manifest.release.json`;
const manifestPath = `${app}.manifest.json`;
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
let releaseManifestPath = null;
let stagedReleaseManifestPath = null;
if (releaseSource) {
  const manifestSha256 = createHash("sha256").update(fs.readFileSync(manifestPath)).digest("hex");
  const releaseManifest = {
    schema: "mc001.release-manifest/v1",
    release: true,
    verificationScope: "source-identity+schema; artifact hashes declared-not-verified unless --artifact-dir",
    sourceIdentity: releaseSource,
    sourceVerification: { backendTrackedFilesVerified: releaseBackendProof.verified, method: "git HEAD tree membership + exact blob bytes for packaged backend files", generatedInputs: "shell/frontend dist/deps declared, not verified built from HEAD" },
    artifactVerificationScope: "declared hashes; recompute actual bundle with --verify-release-manifest <file> --artifact-dir <app>",
    artifact: {
      appVersion: manifest.appVersion,
      arch: manifest.arch,
      files: treeRows.length,
      treeHash,
      shellSha256,
      manifestSha256,
    },
    backendCanonicalHash: manifest.backendCanonicalHash,
    frontendDistTreeHash: manifest.frontendDistTreeHash,
  };
  stagedReleaseManifestPath = `${app}.manifest.release.json`;
  fs.writeFileSync(stagedReleaseManifestPath, JSON.stringify(releaseManifest, null, 2) + "\n");
  releaseManifestPath = finalReleaseManifestPath;
}
// Publish staged release exclusively: same-process lock + exact rename + wx external files.
// Only artifacts created by this invocation and still matching their exact inode are removed on failure.
let releasePublishError = null;
const ownedFinal = { app: null, manifest: null, releaseManifest: null };
function lstatOrNull(p) { try { return fs.lstatSync(p); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }
function writeOwnedManifest(destination, source, name) {
  const bytes = fs.readFileSync(source);
  const fd = fs.openSync(destination, 'wx', 0o600);
  try {
    ownedFinal[name] = fs.fstatSync(fd);
    fs.writeFileSync(fd, bytes);
  } finally { fs.closeSync(fd); }
}
function removeOwned(p, owner) {
  if (!owner) return false;
  try {
    const st = lstatOrNull(p);
    if (!st || st.dev !== owner.dev || st.ino !== owner.ino || st.isSymbolicLink()) return false;
    fs.rmSync(p, { recursive: st.isDirectory(), force: true });
    return true;
  } catch { return false; }
}
if (releaseMode) {
  let lockFd = -1;
  let lockOwner = null;
  const lockPath = path.join(buildRoot, ".release-publish.lock");
  try {
    if (lstatOrNull(finalApp) || lstatOrNull(finalManifestPath) || lstatOrNull(finalReleaseManifestPath)) throw new ReleaseSourceError("final output already exists; refusing to overwrite raced output");
    const publishSource = readSourceIdentity({ requireClean: true });
    if (publishSource.commit !== releaseSource.commit || publishSource.commitTree !== releaseSource.commitTree) throw new ReleaseSourceError("source identity changed before publication");
    try {
      lockFd = fs.openSync(lockPath, 'wx', 0o600);
      lockOwner = fs.fstatSync(lockFd);
      fs.writeSync(lockFd, JSON.stringify({ pid: process.pid, commit: publishSource.commit }) + '\n');
    } catch (e) { throw new ReleaseSourceError(`publish lock exists/unavailable: ${e.message}`); }
    // Recheck immediately before rename; lock serializes this publisher. lstat catches broken symlinks too.
    if (lstatOrNull(finalApp) || lstatOrNull(finalManifestPath) || lstatOrNull(finalReleaseManifestPath)) throw new ReleaseSourceError("final output appeared under lock; refusing overwrite");
    const stagedAppStat = fs.lstatSync(app);
    fs.renameSync(app, finalApp);
    const publishedAppStat = fs.lstatSync(finalApp);
    if (publishedAppStat.dev !== stagedAppStat.dev || publishedAppStat.ino !== stagedAppStat.ino) throw new ReleaseSourceError("published app inode does not match this staged build");
    ownedFinal.app = { dev: publishedAppStat.dev, ino: publishedAppStat.ino };
    writeOwnedManifest(finalManifestPath, manifestPath, 'manifest');
    if (stagedReleaseManifestPath) writeOwnedManifest(finalReleaseManifestPath, stagedReleaseManifestPath, 'releaseManifest');
    stagePublished = true;
  } catch (error) {
    releasePublishError = error;
  } finally {
    if (releasePublishError) {
      // Roll back only this invocation's files while the publish lock is still held.
      removeOwned(finalReleaseManifestPath, ownedFinal.releaseManifest);
      removeOwned(finalManifestPath, ownedFinal.manifest);
      removeOwned(finalApp, ownedFinal.app);
    }
    if (lockFd >= 0) {
      removeOwned(lockPath, lockOwner);
      try { fs.closeSync(lockFd); } catch {}
    }
  }
  try { fs.rmSync(stagingRoot, { recursive: true, force: true }); } catch {}
  if (releasePublishError) {
    console.error(`refuse: release publish failed closed: ${releasePublishError.message}`);
    process.exitCode = 3;
  }
}
if (!releasePublishError) console.log(JSON.stringify({ ok: true, app: finalApp, manifestPath: finalManifestPath, releaseManifestPath: releaseMode ? finalReleaseManifestPath : null, release: Boolean(releaseSource), sourceCommit: releaseSource?.commit ?? null, sourceCommitTree: releaseSource?.commitTree ?? null, treeHash, frontendDistTreeHash, appVersion: manifest.appVersion, arch: targetArch, verifiedOnHardware: false, files: treeRows.length, minOS: "13.0", unsigned: !adHoc, signature: manifest.signature, developerIdSigned: false, notarized: false }));
