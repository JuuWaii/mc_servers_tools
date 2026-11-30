#!/usr/bin/env node
// R10/R11 acceptance preflight (read-only). It validates artifacts/plan only:
// it NEVER starts Minecraft, never writes eula.txt, never grants legal permission.
// Launch requires an external explicit approval supplied separately and is not
// implied by this preflight.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FORBIDDEN_PORT = 25565;
const CORES = new Set(['vanilla', 'paper', 'purpur', 'fabric', 'forge', 'neoforge', 'folia']);
const VERSION_RE = /^\d+\.\d+(\.\d+)?$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const LOOPBACK = '127.0.0.1';

function resolveRealLoose(p) {
  const abs = path.resolve(p);
  let probe = abs;
  const tail = [];
  while (!fs.existsSync(probe)) {
    tail.unshift(path.basename(probe));
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  try {
    return path.join(fs.realpathSync(probe), ...tail);
  } catch {
    return abs;
  }
}
const SECRET_KEY_RE = /(pass(word)?|secret|token|api[-_]?key|credential|private[-_]?key)/i;
const MAX_STRING = 200;
const TOP_KEYS = new Set(['eula', 'instances', 'listenHost', 'dataDirRoot']);
const EULA_KEYS = new Set(['accepted', 'basis']);
const INSTANCE_KEYS = new Set(['id', 'core', 'coreVersion', 'gameVersion', 'jarPath', 'expectedSha256', 'expectedSha1', 'java', 'port']);
const JAVA_KEYS = new Set(['id', 'path', 'runtimeId', 'requiredMajor']);

function defaultJarHashes(file) {
  const buf = fs.readFileSync(file);
  return {
    sha256: createHash('sha256').update(buf).digest('hex'),
    sha1: createHash('sha1').update(buf).digest('hex'),
  };
}

function defaultProbe(javaPath, { env = {} } = {}) {
  const result = spawnSync(javaPath, ['-XshowSettings:properties', '-version'], {
    encoding: 'utf8',
    timeout: 10000,
    maxBuffer: 1024 * 1024,
    env: { PATH: '/usr/bin:/bin', LANG: 'C', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error || result.status !== 0) return null;
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const props = {};
  for (const line of output.split(/\r?\n/)) {
    const m = line.match(/^\s{2,}([\w.-]+)\s*=\s*(.+?)\s*$/);
    if (m) props[m[1]] = m[2];
  }
  return {
    version: props['java.version'] ?? null,
    vendor: props['java.vendor'] ?? null,
    arch: props['os.arch'] ?? null,
  };
}

function containsSecretKey(value, prefix = '') {
  const hits = [];
  if (!value || typeof value !== 'object') return hits;
  for (const [key, v] of Object.entries(value)) {
    const p = prefix ? `${prefix}.${key}` : key;
    if (SECRET_KEY_RE.test(key)) hits.push(p);
    else if (v && typeof v === 'object') hits.push(...containsSecretKey(v, p));
  }
  return hits;
}

function schemaError(errors, field, code = 'SCHEMA_INVALID') {
  errors.push({ code, field });
}

function checkKeys(errors, obj, allowed, field) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    schemaError(errors, field, 'SCHEMA_TYPE');
    return false;
  }
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) schemaError(errors, `${field}.${key}`, 'SCHEMA_UNKNOWN_FIELD');
  }
  return true;
}

function checkString(errors, value, field, { regex = null } = {}) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_STRING) {
    schemaError(errors, field, 'SCHEMA_STRING');
    return false;
  }
  if (regex && !regex.test(value)) {
    schemaError(errors, field, 'SCHEMA_FORMAT');
    return false;
  }
  return true;
}

/**
 * Validate a JDK executable against an externally pinned trusted registry.
 * Returns null on ANY failure so callers never probe a rejected path.
 */
function validateJavaPath(javaPath, allowedRoots, trustedJava, errors, field) {
  let real;
  try {
    real = fs.realpathSync(javaPath);
  } catch {
    schemaError(errors, field, 'JAVA_MISSING');
    return null;
  }
  if (path.basename(real).toLowerCase() !== 'java') {
    schemaError(errors, field, 'JAVA_NOT_BINARY');
    return null;
  }
  const roots = allowedRoots.map((r) => {
    try { return fs.realpathSync(r); } catch { return path.resolve(r); }
  });
  const inside = roots.some((root) => real === root || real.startsWith(`${root}${path.sep}`));
  if (!inside) {
    schemaError(errors, field, 'JAVA_ROOT_NOT_ALLOWED');
    return null;
  }
  try {
    fs.accessSync(real, fs.constants.X_OK);
  } catch {
    schemaError(errors, field, 'JAVA_NOT_EXECUTABLE');
    return null;
  }
  const pinned = trustedJava && (trustedJava[real] ?? trustedJava[path.resolve(javaPath)]);
  if (typeof pinned !== 'string' || !/^[0-9a-f]{64}$/i.test(pinned)) {
    schemaError(errors, field, 'JAVA_NOT_TRUSTED');
    return null;
  }
  const actual = createHash('sha256').update(fs.readFileSync(real)).digest('hex');
  if (actual !== pinned.toLowerCase()) {
    schemaError(errors, field, 'JAVA_HASH_MISMATCH');
    return null;
  }
  return real;
}

/**
 * @param {object} config bounded schema
 * @param {{consentText?: string, probeJava?: Function, hashFile?: Function,
 *          env?: object, allowedJavaRoots?: string[],
 *          requiredJavaMajors?: number[]}} options
 */
export function preflight(config, {
  consentText = '',
  probeJava = defaultProbe,
  jarHashes = defaultJarHashes,
  env = process.env,
  allowedJavaRoots = [path.resolve('.local/managed-jdks'), '/Library/Java/JavaVirtualMachines'],
  allowedJarRoots = [path.resolve('tests/acceptance/fixtures')],
  trustedJava = null,
} = {}) {
  const errors = [];
  const missing = [];
  const plan = { instances: [], listenHost: null, dataDirRoot: null };
  const evidence = { jars: [], java: [], ports: [], env: {} };
  const add = (arr, code, field) => arr.push({ code, field });
  const secrets = containsSecretKey(config);
  const authorizationStatus = parseConsent(consentText);

  if (secrets.length > 0) {
    // Do not probe or echo values when credentials are present in the config.
    return {
      ok: false,
      authorizationStatus,
      launchAuthorized: false,
      missing,
      errors: [{ code: 'SECRET_FIELD_PRESENT', field: secrets.join(',') }],
      willSpawnMc: false,
      willWriteEula: false,
      plan,
      evidence,
    };
  }

  if (!checkKeys(errors, config, TOP_KEYS, 'config')) {
    return finish();
  }
  if (!checkKeys(errors, config.eula, EULA_KEYS, 'config.eula')) { /* recorded */ }
  if (!checkString(errors, config.listenHost, 'config.listenHost')) { /* recorded */ }
  else if (config.listenHost !== LOOPBACK) schemaError(errors, 'config.listenHost', 'LISTEN_HOST_NOT_LOOPBACK');
  if (!checkString(errors, config.dataDirRoot, 'config.dataDirRoot')) { /* recorded */ }
  else if (!path.isAbsolute(config.dataDirRoot)) schemaError(errors, 'config.dataDirRoot', 'DATA_DIR_NOT_ABSOLUTE');

  // Safe new isolated dataDir: only temp/workspace acceptance roots, empty or absent.
  if (typeof config.dataDirRoot === 'string' && path.isAbsolute(config.dataDirRoot)) {
    const dataReal = resolveRealLoose(config.dataDirRoot);
    const allowedRoots = [os.tmpdir(), '/tmp', '/private/tmp', path.resolve('.local/acceptance')].map((r) => resolveRealLoose(r));
    const inside = allowedRoots.some((root) => dataReal === root || dataReal.startsWith(`${root}${path.sep}`));
    if (!inside) schemaError(errors, 'config.dataDirRoot', 'DATA_DIR_NOT_ISOLATED_ROOT');
    else if (fs.existsSync(dataReal) && fs.statSync(dataReal).isDirectory() && fs.readdirSync(dataReal).length > 0) {
      schemaError(errors, 'config.dataDirRoot', 'DATA_DIR_NOT_EMPTY');
    }
  }

  const list = Array.isArray(config.instances) ? config.instances : [];
  if (list.length !== 2) add(errors, 'INSTANCE_COUNT', 'config.instances');
  const ids = new Set();
  const ports = [];
  const jarRootsReal = [...allowedJarRoots, config.dataDirRoot].filter(Boolean).map((r) => {
    try { return fs.realpathSync(r); } catch { return path.resolve(r); }
  });
  for (let i = 0; i < list.length; i++) {
    const inst = list[i];
    const f = `config.instances[${i}]`;
    if (!checkKeys(errors, inst, INSTANCE_KEYS, f)) continue;
    if (!checkString(errors, inst.id, `${f}.id`, { regex: ID_RE })) { /* recorded */ }
    else if (ids.has(inst.id)) schemaError(errors, `${f}.id`, 'INSTANCE_ID_DUPLICATE');
    else ids.add(inst.id);
    if (!checkString(errors, inst.core, `${f}.core`)) { /* recorded */ }
    else if (!CORES.has(inst.core)) schemaError(errors, `${f}.core`, 'CORE_INVALID');
    if (!checkString(errors, inst.coreVersion, `${f}.coreVersion`)) { /* recorded */ }
    if (!checkString(errors, inst.gameVersion, `${f}.gameVersion`, { regex: VERSION_RE })) { /* recorded */ }
    if (typeof inst.port !== 'number' || !Number.isInteger(inst.port)) {
      schemaError(errors, `${f}.port`, 'PORT_OUT_OF_RANGE');
    } else if (inst.port === FORBIDDEN_PORT) {
      ports.push(inst.port);
      schemaError(errors, `${f}.port`, 'PORT_FORBIDDEN_25565');
    } else if (inst.port < 30000 || inst.port > 65535) {
      ports.push(inst.port);
      schemaError(errors, `${f}.port`, 'PORT_OUT_OF_RANGE');
    } else {
      ports.push(inst.port);
    }
    if (!checkString(errors, inst.jarPath, `${f}.jarPath`)) { /* recorded */ }
    else if (!path.isAbsolute(inst.jarPath)) schemaError(errors, `${f}.jarPath`, 'JAR_NOT_ABSOLUTE');
    else {
      let jarReal = null;
      try { jarReal = fs.realpathSync(inst.jarPath); } catch { /* missing */ }
      if (!jarReal) schemaError(errors, `${f}.jarPath`, 'JAR_MISSING');
      else if (!fs.statSync(jarReal).isFile()) schemaError(errors, `${f}.jarPath`, 'JAR_NOT_FILE');
      else if (fs.statSync(jarReal).size > 2 * 1024 * 1024 * 1024) schemaError(errors, `${f}.jarPath`, 'JAR_TOO_LARGE');
      else if (!jarRootsReal.some((root) => jarReal === root || jarReal.startsWith(`${root}${path.sep}`))) {
        schemaError(errors, `${f}.jarPath`, 'JAR_OUTSIDE_ALLOWED_ROOT');
      } else {
        const expect256 = inst.expectedSha256;
        const expect1 = inst.expectedSha1;
        if (!expect256 && !expect1) schemaError(errors, `${f}.expectedSha256`, 'ARTIFACT_HASH_MISSING');
        else if (expect256 && !/^[0-9a-f]{64}$/i.test(expect256)) schemaError(errors, `${f}.expectedSha256`, 'ARTIFACT_HASH_FORMAT');
        else if (expect1 && !/^[0-9a-f]{40}$/i.test(expect1)) schemaError(errors, `${f}.expectedSha1`, 'ARTIFACT_HASH_FORMAT');
        if (expect256 || expect1) {
          const actual = jarHashes(jarReal);
          if (expect256 && String(actual.sha256).toLowerCase() !== expect256.toLowerCase()) {
            schemaError(errors, `${f}.expectedSha256`, 'ARTIFACT_HASH_MISMATCH');
          }
          if (expect1 && String(actual.sha1).toLowerCase() !== expect1.toLowerCase()) {
            schemaError(errors, `${f}.expectedSha1`, 'ARTIFACT_HASH_MISMATCH');
          }
          evidence.jars.push({ id: inst.id, sha256: actual.sha256, sha1: actual.sha1 });
        }
      }
    }

    if (!checkKeys(errors, inst.java, JAVA_KEYS, `${f}.java`)) continue;
    checkString(errors, inst.java.id, `${f}.java.id`, { regex: ID_RE });
    checkString(errors, inst.java.runtimeId, `${f}.java.runtimeId`);
    if (!Number.isInteger(inst.java.requiredMajor) || inst.java.requiredMajor < 8 || inst.java.requiredMajor > 99) {
      schemaError(errors, `${f}.java.requiredMajor`, 'JAVA_REQUIRED_MAJOR_INVALID');
    }
    if (!checkString(errors, inst.java.path, `${f}.java.path`)) { /* recorded */ }
    else {
      const real = validateJavaPath(inst.java.path, allowedJavaRoots, trustedJava, errors, `${f}.java.path`);
      if (real) evidence.java.push({ id: inst.id, runtimeId: inst.java.runtimeId, real, probed: null });
    }
    plan.instances.push({
      id: inst.id, core: inst.core, coreVersion: inst.coreVersion, gameVersion: inst.gameVersion,
      port: inst.port, jarPath: inst.jarPath, javaPath: inst.java.path,
    });
  }
  plan.listenHost = config.listenHost ?? null;
  plan.dataDirRoot = config.dataDirRoot ?? null;
  evidence.ports = ports.map((port) => ({ port }));

  // Phase 1 complete: no probes when any structural/check error exists.
  if (errors.length > 0) return finish();

  for (const entry of evidence.java) {
    if (!entry?.real) continue;
    const probed = probeJava(entry.real, { env });
    if (!probed) schemaError(errors, `config.instances.java(path=${path.basename(entry.real)})`, 'JAVA_PROBE_FAILED');
    entry.probed = probed;
    const instIndex = evidence.java.indexOf(entry);
    const required = list[instIndex]?.java?.requiredMajor;
    const actualMajor = Number(String(probed?.version ?? '').split('.')[0]);
    if (Number.isInteger(required) && actualMajor !== required) {
      schemaError(errors, `config.instances[${instIndex}].java.requiredMajor`, 'JAVA_MAJOR_MISMATCH');
    }
  }
  if (errors.length > 0) return finish();

  if (new Set(ports).size !== ports.length) schemaError(errors, 'config.instances.port', 'PORT_DUPLICATE');
  if (list.length === 2) {
    const coreSet = new Set(list.map((i) => i?.core));
    const versionSet = new Set(list.map((i) => i?.gameVersion));
    if (coreSet.size < 2) schemaError(errors, 'config.instances.core', 'R11_CORE_NOT_DISTINCT');
    if (versionSet.size < 2) schemaError(errors, 'config.instances.gameVersion', 'R11_VERSION_NOT_DISTINCT');
  }
  const majors = evidence.java.map((j) => Number(String(j.probed?.version ?? '').split('.')[0])).filter(Boolean);
  if (evidence.java.length === 2 && new Set(majors).size < 2) {
    schemaError(errors, 'config.instances.java', 'JAVA_MAJORS_NOT_DISTINCT');
  }

  evidence.env = Object.fromEntries(
    ['PATH', 'LANG', 'LC_ALL', 'TMPDIR'].filter((k) => typeof env[k] === 'string').map((k) => [k, env[k]]),
  );

  return finish();

  function finish() {
    return {
      ok: errors.length === 0,
      authorizationStatus,
      launchAuthorized: false, // preflight never grants launch; external approval required separately
      missing,
      errors,
      willSpawnMc: false,
      willWriteEula: false,
      plan,
      evidence,
    };
  }
}

/** externally supplied consent text; anchored positive phrase, negations rejected. */
export function parseConsent(text) {
  if (typeof text !== 'string' || text.length === 0 || text.length > 4096) return 'absent';
  if (/I\s+(do\s+not|don't|never)\s+consent/i.test(text)) return 'negated';
  if (/^\s*I\s+CONSENT\b/im.test(text)) return 'explicit-external';
  return 'absent';
}

function main() {
  const args = process.argv.slice(2);
  const idx = args.indexOf('--config');
  const consentIdx = args.indexOf('--eula-consent');
  if (idx < 0 || !args[idx + 1]) {
    console.error('usage: node tests/acceptance/r10-r11-preflight.mjs --config <json> [--eula-consent <file>] [--trusted-java <registry.json>] [--jar-root <dir>]...');
    process.exit(2);
  }
  const config = JSON.parse(fs.readFileSync(args[idx + 1], 'utf8'));
  const consentText = consentIdx >= 0 && args[consentIdx + 1] && fs.existsSync(args[consentIdx + 1])
    ? fs.readFileSync(args[consentIdx + 1], 'utf8')
    : '';
  const jarRoots = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--jar-root' && args[i + 1]) jarRoots.push(path.resolve(args[i + 1]));
  }
  const trustIdx = args.indexOf('--trusted-java');
  const trustedJava = trustIdx >= 0 && args[trustIdx + 1] && fs.existsSync(args[trustIdx + 1])
    ? JSON.parse(fs.readFileSync(args[trustIdx + 1], 'utf8'))
    : null;
  const result = preflight(config, { consentText, trustedJava, allowedJarRoots: jarRoots.length ? jarRoots : undefined });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
