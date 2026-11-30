// Round30 prep-only reusable harness for a later real isolated Minecraft/Fabric
// start. It reads the sources pin/plan, materializes an exact verified temp
// layout, writes a fresh test-scope eula.txt (explicit user authorization),
// and builds/validates the loopback-only sandbox profile. It never starts Java,
// never touches the manager DB/default EULA, and never uses the sources runner.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import os from 'node:os';

const ROOT = path.resolve(new URL('../../../', import.meta.url).pathname);
export const PINS = path.join(ROOT, 'tests/sources/fixtures/core-cache-pins-v1.json');
export const PLAN_V6 = path.join(ROOT, 'tests/sources/e2e/evidence/fabric-r5-real-run-plan-v6.json');
export const SOURCE_SANDBOX_PROFILE = path.join(ROOT, 'tests/sources/fixtures/fabric-r5-loopback-network.sb');
export const CANDIDATE_DIR = path.join(ROOT, '.local/r5-static-candidate-v3');
export const CANDIDATE_MANIFEST = path.join(CANDIDATE_DIR, 'candidate-manifest.json');
export const TOP_LAUNCHER = path.join(ROOT, '.local/quarantine/fabric-1.21.4-r5/launcher/fabric-server-mc.1.21.4-loader.0.20.1-launcher.1.1.2.jar');
export const MANAGED_JDK21 = path.join(ROOT, '.local/managed-jdks/temurin-21/Contents/Home/bin/java');
export const MANAGED_JDK17 = path.join(ROOT, '.local/managed-jdks/temurin-17/Contents/Home/bin/java');
export const HIGH_LOOPBACK_PORT = 36543;
const SHA_RE = /^[0-9a-f]{64}$/;
const MAX_BYTES = 256 * 1024 * 1024;

export function sha256File(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size <= 0 || st.size > MAX_BYTES) throw new Error('ROUND30_FILE_UNSAFE');
    const h = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(1 << 20);
    let pos = 0;
    while (pos < st.size) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, st.size - pos), pos);
      if (n <= 0) throw new Error('ROUND30_SHORT_READ');
      h.update(buf.subarray(0, n)); pos += n;
    }
    const post = fs.fstatSync(fd);
    if (post.dev !== st.dev || post.ino !== st.ino || post.size !== st.size) throw new Error('ROUND30_FILE_CHANGED');
    return { sha256: h.digest('hex'), size: st.size };
  } finally { fs.closeSync(fd); }
}

export function assertSafeRelative(rel) {
  if (typeof rel !== 'string' || rel.length === 0 || rel.includes('\\') || rel.includes('\0')) throw new Error('ROUND30_PATH_INVALID');
  if (path.isAbsolute(rel) || rel.split('/').some((p) => p === '..' || p === '' || p === '.')) throw new Error('ROUND30_PATH_ESCAPE');
  return rel;
}
function assertAncestorsNoSymlink(root, target) {
  const rel = path.relative(root, target);
  let cur = root;
  for (const part of rel.split(path.sep).slice(0, -1)) {
    cur = path.join(cur, part);
    const st = fs.lstatSync(cur);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('ROUND30_ANCESTOR_UNSAFE');
  }
}
function ensureDirNoSymlink(root, dir) {
  const rel = path.relative(root, dir);
  let cur = root;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    try { const st = fs.lstatSync(cur); if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('ROUND30_DEST_UNSAFE'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; fs.mkdirSync(cur, { mode: 0o700 }); }
  }
}
export function copyVerified(src, dest, { sha256, size }) {
  const got = sha256File(src);
  if (!SHA_RE.test(sha256) || got.sha256 !== sha256 || got.size !== size) throw new Error('ROUND30_PIN_MISMATCH');
  if (fs.existsSync(dest)) throw new Error('ROUND30_DEST_EXISTS');
  const srcSt = fs.lstatSync(src);
  if (!srcSt.isFile() || srcSt.isSymbolicLink()) throw new Error('ROUND30_SYMLINK');
  fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(dest, 0o644);
  const after = sha256File(dest);
  if (after.sha256 !== sha256 || after.size !== size) throw new Error('ROUND30_COPY_MISMATCH');
  return { sha256, size };
}

export function inspectPinsAndPlan() {
  const pins = JSON.parse(fs.readFileSync(PINS, 'utf8'));
  const plan = JSON.parse(fs.readFileSync(PLAN_V6, 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(CANDIDATE_MANIFEST, 'utf8'));
  if (pins.schemaVersion !== 1 || !Array.isArray(pins.pins) || pins.pins.length === 0) throw new Error('ROUND30_PINS_INVALID');
  if (plan.readOnly !== true || plan.executed !== false || plan.started !== false) throw new Error('ROUND30_PLAN_NOT_READONLY');
  if (plan.servicesPlan.jdk.expectedMajor !== 21 || !/temurin-21/.test(plan.servicesPlan.jdk.label)) throw new Error('ROUND30_JDK_PLAN_INVALID');
  if (plan.networkPolicy.bind !== 'localhost:' + HIGH_LOOPBACK_PORT || plan.networkPolicy.outbound !== 'localhost:' + HIGH_LOOPBACK_PORT
    || plan.networkPolicy.inbound !== 'localhost:' + HIGH_LOOPBACK_PORT
    || plan.networkPolicy.profileAllowsWildcard !== false || plan.networkPolicy.wildcardBindDenied !== false
    || plan.networkPolicy.loopbackOnlyProven !== false || plan.networkPolicy.denyExternal !== true
    || plan.networkPolicy.profilePath !== 'tests/sources/fixtures/fabric-r5-loopback-network.sb') throw new Error('ROUND30_NETWORK_PLAN_INVALID');
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) throw new Error('ROUND30_MANIFEST_INVALID');
  const top = sha256File(TOP_LAUNCHER);
  if (top.sha256 !== plan.inputs.topLauncher.sha256 || top.size !== plan.inputs.topLauncher.size) throw new Error('ROUND30_TOP_LAUNCHER_PIN_MISMATCH');
  for (const f of manifest.files) {
    assertSafeRelative(f.path);
    const got = sha256File(path.join(CANDIDATE_DIR, f.path));
    if (got.sha256 !== f.sha256 || got.size !== f.size) throw new Error('ROUND30_CANDIDATE_PIN_MISMATCH');
  }
  if (!fs.existsSync(MANAGED_JDK21)) throw new Error('ROUND30_JDK21_MISSING');
  return { pins, plan, manifest, topLauncher: top, jdk21: fs.realpathSync(MANAGED_JDK21) };
}

export function prepareIsolatedRoot({ destRoot, token = crypto.randomBytes(16).toString('hex'), port = HIGH_LOOPBACK_PORT, writeEula = false } = {}) {
  if (typeof destRoot !== 'string' || !path.isAbsolute(destRoot)) throw new Error('ROUND30_DEST_ROOT_INVALID');
  if (fs.existsSync(destRoot)) throw new Error('ROUND30_DEST_ROOT_EXISTS');
  const inspected = inspectPinsAndPlan();
  fs.mkdirSync(destRoot, { recursive: false, mode: 0o700 });
  fs.writeFileSync(path.join(destRoot, '.round30-owner'), JSON.stringify({ token, sourcePlan: PLAN_V6, port }, null, 2) + '\n', { mode: 0o600 });
  const files = [];
  for (const f of inspected.manifest.files) {
    const src = path.join(CANDIDATE_DIR, f.path);
    const dst = path.join(destRoot, f.path);
    assertAncestorsNoSymlink(CANDIDATE_DIR, src);
    ensureDirNoSymlink(destRoot, path.dirname(dst));
    assertAncestorsNoSymlink(destRoot, dst);
    copyVerified(src, dst, { sha256: f.sha256, size: f.size });
    files.push({ path: f.path, sha256: f.sha256, size: f.size });
  }
  // Manager reads server/server.jar as the launch artifact; this is the R5 top
  // launcher (TOFU pin), not the candidate's internal server jar.
  ensureDirNoSymlink(destRoot, path.join(destRoot, 'server'));
  copyVerified(TOP_LAUNCHER, path.join(destRoot, 'server/server.jar'), { sha256: inspected.plan.inputs.topLauncher.sha256, size: inspected.plan.inputs.topLauncher.size });
  files.push({ path: 'server/server.jar', sha256: inspected.plan.inputs.topLauncher.sha256, size: inspected.plan.inputs.topLauncher.size });
  fs.writeFileSync(path.join(destRoot, 'server.properties'), `server-ip=127.0.0.1\nserver-port=${port}\nonline-mode=false\nenable-rcon=false\nenable-query=false\n`, { mode: 0o600 });
  // EULA is NOT automatic: only an explicit test invocation scope may write a
  // fresh FILE in this temp root, under the user's current authorization. No
  // product/default EULA and no user data path are touched.
  const eulaPath = path.join(destRoot, 'eula.txt');
  if (writeEula === true) fs.writeFileSync(eulaPath, '# Round30 isolated test fixture: explicit user authorization for isolated test starts\neula=true\n', { mode: 0o600 });
  return { destRoot, token, port, files, eulaWritten: writeEula === true, eulaPath: writeEula === true ? eulaPath : null, manifestSha256: inspected.manifest.manifestSha256 ?? null, managerReceiptInput: managerReceiptInput(inspected) };
}

export function managerReceiptInput(inspected) {
  return {
    artifactPath: 'server/server.jar',
    artifactSha256: inspected.plan.inputs.topLauncher.sha256,
    artifactSize: inspected.plan.inputs.topLauncher.size,
    source: 'fabric',
    provider: 'fabric',
    gameVersion: '1.21.4',
    // Next round must create the receipt through the existing manager
    // writeCoreArtifact/receipt lifecycle; this object is metadata only.
    useExistingManagerReceiptLifecycle: true,
    bypass: false,
  };
}

export function sourceSandboxProfile() {
  const profile = fs.readFileSync(SOURCE_SANDBOX_PROFILE, 'utf8');
  const plan = JSON.parse(fs.readFileSync(PLAN_V6, 'utf8'));
  assertProfile(profile, plan.networkPolicy.port);
  return profile;
}
function assertProfile(profile, port) {
  if (!profile.includes('(deny network*)')) throw new Error('ROUND30_SANDBOX_NO_DENY');
  if ((profile.match(/allow network-bind/g) ?? []).length !== 1 || (profile.match(/allow network-inbound/g) ?? []).length !== 1 || (profile.match(/allow network-outbound/g) ?? []).length !== 1) throw new Error('ROUND30_SANDBOX_ALLOW_COUNT');
  if (!profile.includes(`local tcp "localhost:${port}"`) || !profile.includes(`remote tcp "localhost:${port}"`)) throw new Error('ROUND30_SANDBOX_LOOPBACK_INVALID');
  if (profile.includes('*:*')) throw new Error('ROUND30_SANDBOX_WILDCARD_ALLOW');
}
export function validateSandbox(port = HIGH_LOOPBACK_PORT, { executeProbe = true } = {}) {
  const profile = sourceSandboxProfile();
  assertProfile(profile, port);
  const sandboxExec = '/usr/bin/sandbox-exec';
  if (!fs.existsSync(sandboxExec)) throw new Error('ROUND30_SANDBOX_UNAVAILABLE');
  if (executeProbe) execFileSync(sandboxExec, ['-f', '/dev/stdin', '/usr/bin/true'], { input: profile, stdio: ['pipe', 'pipe', 'pipe'] });
  return { profile, sandboxExec, port, profileLoaded: executeProbe ? true : null, probeExecuted: executeProbe, externalNetworkProbed: false };
}

export function optionalVanillaPeerPlan() {
  const pins = JSON.parse(fs.readFileSync(PINS, 'utf8'));
  const pin = pins.pins.find((p) => p.source === 'mojang' && p.gameVersion === '1.20.4');
  if (!pin) return { available: false, reason: 'no vanilla pin' };
  return { available: true, java: MANAGED_JDK17, jdkMajor: 17, source: pin.source, gameVersion: pin.gameVersion, artifactSha256: pin.artifactSha256, artifactSha1: pin.artifactSha1, size: pin.size, executionAuthorized: false, note: 'optional distinct peer; prep metadata only' };
}

export function cleanupOwnedRoot(root, token) {
  const real = fs.realpathSync(root);
  const tmp = fs.realpathSync(os.tmpdir());
  if (!real.startsWith(tmp + path.sep) || !path.basename(real).startsWith('mc001-r30-')) throw new Error('ROUND30_CLEANUP_UNOWNED');
  const marker = JSON.parse(fs.readFileSync(path.join(real, '.round30-owner'), 'utf8'));
  if (marker.token !== token) throw new Error('ROUND30_CLEANUP_TOKEN_MISMATCH');
  fs.rmSync(real, { recursive: true, force: true });
}
