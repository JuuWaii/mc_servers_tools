#!/usr/bin/env node
// Offline staging support for R10/R11 acceptance. This NEVER starts Minecraft,
// NEVER writes eula.txt and NEVER grants EULA consent. It prepares an isolated
// dataDir, verifies exact artifacts/Java pins, writes per-instance launch plans
// and a versioned evidence projection that separates mutable world state from
// protected data. A human must later review and run the servers explicitly.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECTION_VERSION = 1;
export const MUTABLE_PATTERNS = [
  /(^|\/)session\.lock$/,
  /(^|\/)logs?\//,
  /(^|\/)crash-reports\//,
  /(^|\/)cache\//,
  /(^|\/)tmp\//,
  /(^|\/)usercache\.json$/,
  /(^|\/)banned-(ips|players)\.json$/,
  /(^|\/)ops\.json$/,
  /(^|\/)whitelist\.json$/,
];

const HASH_RE = /^[0-9a-f]{64}$/i;

function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function sha1File(file) {
  return createHash('sha1').update(fs.readFileSync(file)).digest('hex');
}

function defaultProbe(javaPath) {
  const result = spawnSync(javaPath, ['-XshowSettings:properties', '-version'], {
    encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024,
    env: { PATH: '/usr/bin:/bin', LANG: 'C' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error || result.status !== 0) return null;
  const props = {};
  for (const line of `${result.stdout ?? ''}\n${result.stderr ?? ''}`.split(/\r?\n/)) {
    const m = line.match(/^\s{2,}([\w.-]+)\s*=\s*(.+?)\s*$/);
    if (m) props[m[1]] = m[2];
  }
  return { version: props['java.version'] ?? null, vendor: props['java.vendor'] ?? null, arch: props['os.arch'] ?? null };
}

export function isMutable(relPath) {
  const rel = relPath.split(path.sep).join('/');
  return MUTABLE_PATTERNS.some((re) => re.test(rel));
}

/**
 * Versioned projection: `protected` entries matter for A/B isolation checks;
 * `mutable` entries are naturally changing (locks/logs/cache/tmp/session state)
 * and must not be used to claim an untouched instance.
 */
export function buildEvidenceProjection(rootDir, { label = 'instance' } = {}) {
  const protectedEntries = [];
  const mutableEntries = [];
  const walk = (dir, relBase = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = relBase ? path.join(relBase, entry.name) : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw Object.assign(new Error('symlink in projection'), { code: 'PROJECTION_SYMLINK' });
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) {
        const record = { path: rel.split(path.sep).join('/'), bytes: fs.statSync(full).size, sha256: sha256File(full) };
        if (isMutable(rel)) mutableEntries.push({ ...record, mutable: true });
        else protectedEntries.push(record);
      }
    }
  };
  walk(rootDir);
  protectedEntries.sort((a, b) => a.path.localeCompare(b.path));
  mutableEntries.sort((a, b) => a.path.localeCompare(b.path));
  const all = [...protectedEntries, ...mutableEntries];
  return {
    projectionVersion: PROJECTION_VERSION,
    label,
    algorithm: 'sha256 per file; protected excludes lock/log/cache/tmp/session-state patterns',
    protected: protectedEntries,
    mutable: mutableEntries,
    protectedDigest: createHash('sha256').update(protectedEntries.map((e) => `${e.sha256} ${e.path}`).join('\n')).digest('hex'),
    mutableDigest: createHash('sha256').update(mutableEntries.map((e) => `${e.sha256} ${e.path}`).join('\n')).digest('hex'),
    fileCount: all.length,
  };
}

/** Loopback-only port availability check (no server launch). */
export function checkLoopbackPort(port) {
  return new Promise((resolve) => {
    if (!Number.isInteger(port) || port < 30000 || port > 65535) return resolve(false);
    if (port === 25565) return resolve(false);
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

export async function buildStagePlan(config, {
  trustedJava = {},
  allowedJavaRoots = [path.resolve('.local/managed-jdks'), '/Library/Java/JavaVirtualMachines'],
  jarRoots = [],
  probeJava = defaultProbe,
} = {}) {
  const errors = [];
  const instances = [];
  if (!config || typeof config !== 'object') throw Object.assign(new Error('config required'), { code: 'CONFIG_INVALID' });
  if (!Array.isArray(config.instances) || config.instances.length !== 2) {
    throw Object.assign(new Error('exactly-two-instances'), { code: 'CONFIG_INVALID' });
  }
  const dataDir = path.resolve(config.dataDirRoot ?? '');
  const allowedDataRoots = [os.tmpdir(), '/tmp', '/private/tmp', path.resolve('.local/acceptance')].map((r) => {
    try { return fs.realpathSync(r); } catch { return path.resolve(r); }
  });
  const dataReal = (() => {
    let p = dataDir; const tail = [];
    while (!fs.existsSync(p)) { tail.unshift(path.basename(p)); const parent = path.dirname(p); if (parent === p) break; p = parent; }
    try { return path.join(fs.realpathSync(p), ...tail); } catch { return dataDir; }
  })();
  if (!allowedDataRoots.some((root) => dataReal === root || dataReal.startsWith(`${root}${path.sep}`))) {
    throw Object.assign(new Error('dataDir outside isolated roots'), { code: 'DATA_DIR_NOT_ISOLATED' });
  }
  if (fs.existsSync(dataReal) && fs.readdirSync(dataReal).length > 0) {
    throw Object.assign(new Error('dataDir must be fresh/empty'), { code: 'DATA_DIR_NOT_FRESH' });
  }
  const javaRootsReal = allowedJavaRoots.map((r) => { try { return fs.realpathSync(r); } catch { return path.resolve(r); } });
  const jarRootsReal = jarRoots.map((r) => { try { return fs.realpathSync(r); } catch { return path.resolve(r); } });

  for (const inst of config.instances) {
    const javaReal = fs.existsSync(inst.java?.path) ? fs.realpathSync(inst.java.path) : null;
    if (!javaReal || !javaRootsReal.some((root) => javaReal === root || javaReal.startsWith(`${root}${path.sep}`))) {
      errors.push({ code: 'JAVA_ROOT_NOT_ALLOWED', field: `instances[${inst.id}].java.path` }); continue;
    }
    const pinned = trustedJava[javaReal] ?? trustedJava[inst.java.path];
    const actualJava = sha256File(javaReal);
    if (!HASH_RE.test(String(pinned ?? '')) || actualJava !== pinned.toLowerCase()) {
      errors.push({ code: 'JAVA_HASH_MISMATCH', field: `instances[${inst.id}].java.path` }); continue;
    }
    const probed = probeJava(javaReal);
    if (!probed) { errors.push({ code: 'JAVA_PROBE_FAILED', field: `instances[${inst.id}].java.path` }); continue; }
    const actualMajor = Number(String(probed.version).split('.')[0]);
    if (actualMajor !== inst.java.requiredMajor) {
      errors.push({ code: 'JAVA_MAJOR_MISMATCH', field: `instances[${inst.id}].java.requiredMajor` }); continue;
    }
    const jarReal = fs.existsSync(inst.jarPath) ? fs.realpathSync(inst.jarPath) : null;
    if (!jarReal || !jarRootsReal.some((root) => jarReal === root || jarReal.startsWith(`${root}${path.sep}`))) {
      errors.push({ code: 'JAR_OUTSIDE_ALLOWED_ROOT', field: `instances[${inst.id}].jarPath` }); continue;
    }
    const actualJar256 = sha256File(jarReal);
    const actualJar1 = sha1File(jarReal);
    if (inst.expectedSha256 ? actualJar256 !== inst.expectedSha256.toLowerCase() : true) {
      if (inst.expectedSha256) { errors.push({ code: 'ARTIFACT_HASH_MISMATCH', field: `instances[${inst.id}].expectedSha256` }); continue; }
    }
    if (!inst.expectedSha256 && inst.expectedSha1 && actualJar1 !== inst.expectedSha1.toLowerCase()) {
      errors.push({ code: 'ARTIFACT_HASH_MISMATCH', field: `instances[${inst.id}].expectedSha1` }); continue;
    }
    if (!inst.expectedSha256 && !inst.expectedSha1) {
      errors.push({ code: 'ARTIFACT_HASH_MISSING', field: `instances[${inst.id}]` }); continue;
    }
    const portFree = await checkLoopbackPort(inst.port);
    if (!portFree) { errors.push({ code: 'PORT_NOT_AVAILABLE', field: `instances[${inst.id}].port` }); continue; }
    const instanceDir = path.join(dataReal, 'instances', inst.id);
    const launchPlan = {
      planVersion: 1,
      instanceId: inst.id,
      core: inst.core,
      coreVersion: inst.coreVersion,
      gameVersion: inst.gameVersion,
      artifact: { path: path.join(instanceDir, 'server', 'server.jar'), sha256: actualJar256, sha1: actualJar1 },
      java: { realPath: javaReal, vendor: probed.vendor, version: probed.version, arch: probed.arch, requiredMajor: inst.java.requiredMajor },
      loopback: { host: '127.0.0.1', port: inst.port, boundWide: false },
      cwd: instanceDir,
      envPolicy: { inherited: ['PATH', 'LANG'], stripped: ['JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS', '_JAVA_OPTIONS', 'CLASSPATH', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH'] },
      argvTemplate: ['<java>', '-jar', path.join(instanceDir, 'server', 'server.jar'), 'nogui'],
      paths: { tmp: path.join(instanceDir, 'tmp'), logs: path.join(instanceDir, 'logs'), crashDump: path.join(instanceDir, 'logs', 'hs_err_pid%p.log') },
      willLaunch: false,
    };
    instances.push({ id: inst.id, port: inst.port, jarPath: jarReal, jarSha256: actualJar256, javaReal, javaVersion: probed.version, javaMajor: actualMajor, launchPlan });
  }
  if (errors.length > 0) return { ok: false, errors, projectionVersion: PROJECTION_VERSION, instances: [] };
  return { ok: true, errors: [], projectionVersion: PROJECTION_VERSION, dataDir: dataReal, instances };
}

/** Offline staging: fresh dirs, verify-copy artifacts, launch plans, evidence. No MC/eula. */
export async function stageOffline(plan, { writeFile = fs.writeFileSync, copyFile = fs.copyFileSync, mkdir = fs.mkdirSync } = {}) {
  if (!plan?.ok) throw Object.assign(new Error('stage requires ok plan'), { code: 'PLAN_NOT_OK' });
  mkdir(plan.dataDir, { recursive: true, mode: 0o700 });
  for (const item of plan.instances) {
    const dir = item.launchPlan.cwd;
    for (const sub of ['server', 'world', 'config', 'logs', 'tmp', 'backups']) mkdir(path.join(dir, sub), { recursive: true, mode: 0o700 });
    const dest = item.launchPlan.artifact.path;
    copyFile(item.jarPath, dest, fs.constants.COPYFILE_EXCL);
    if (sha256File(dest) !== item.jarSha256) throw Object.assign(new Error('copy hash mismatch'), { code: 'ARTIFACT_COPY_MISMATCH' });
    writeFile(path.join(dir, 'launch-plan.json'), JSON.stringify(item.launchPlan, null, 2) + '\n', { mode: 0o600 });
    writeFile(path.join(dir, '.mc-core.json'), JSON.stringify({
      schemaVersion: 1,
      source: item.launchPlan.core,
      gameVersion: item.launchPlan.gameVersion,
      artifact: { sha256: item.jarSha256, sha1: item.launchPlan.artifact.sha1 },
      launchPlan: { jarRelative: 'server/server.jar', requiresEula: true },
      note: 'staged offline by acceptance tooling; not launched; EULA not signed',
    }, null, 2) + '\n', { mode: 0o600 });
  }
  const projection = buildEvidenceProjection(plan.dataDir, { label: 'staging' });
  writeFile(path.join(plan.dataDir, 'staging-evidence.json'), JSON.stringify({
    projectionVersion: PROJECTION_VERSION,
    createdAt: new Date().toISOString(),
    willSpawnMc: false,
    willWriteEula: false,
    instances: plan.instances.map((i) => ({ id: i.id, port: i.port, jarSha256: i.jarSha256, javaVersion: i.javaVersion, javaMajor: i.javaMajor })),
    projection,
  }, null, 2) + '\n', { mode: 0o600 });
  return { ok: true, dataDir: plan.dataDir, projection, willSpawnMc: false, willWriteEula: false };
}

async function main() {
  const args = process.argv.slice(2);
  const get = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
  const configPath = get('--config');
  if (!configPath) { console.error('usage: node tests/acceptance/r10-r11-stage.mjs --config <json> --trusted-java <json> --jar-root <dir> [--stage]'); process.exit(2); }
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const trustPath = get('--trusted-java');
  const trustedJava = trustPath ? JSON.parse(fs.readFileSync(trustPath, 'utf8')) : {};
  const jarRoots = [get('--jar-root')].filter(Boolean).map((p) => path.resolve(p));
  const javaRoots = [];
  for (let i = 0; i < args.length; i++) if (args[i] === '--java-root' && args[i + 1]) javaRoots.push(path.resolve(args[i + 1]));
  const plan = await buildStagePlan(config, { trustedJava, jarRoots, ...(javaRoots.length ? { allowedJavaRoots: javaRoots } : {}) });
  const staged = args.includes('--stage') ? await stageOffline(plan) : null;
  process.stdout.write(JSON.stringify({ plan, staged, willSpawnMc: false, willWriteEula: false }, null, 2) + '\n');
  process.exit(plan.ok ? 0 : 1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
