import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { preflight, parseConsent, FORBIDDEN_PORT } from './r10-r11-preflight.mjs';
import { createHash } from 'node:crypto';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-accept-'));
const jarA = path.join(dir, 'paper.jar');
const jarB = path.join(dir, 'fabric.jar');
fs.writeFileSync(jarA, 'paper-jar');
fs.writeFileSync(jarB, 'fabric-jar');
const J17 = path.join(dir, 'jdk17', 'bin', 'java');
const J21 = path.join(dir, 'jdk21', 'bin', 'java');
fs.mkdirSync(path.dirname(J17), { recursive: true });
fs.mkdirSync(path.dirname(J21), { recursive: true });
fs.writeFileSync(J17, 'java17');
fs.writeFileSync(J21, 'java21');
fs.chmodSync(J17, 0o755);
fs.chmodSync(J21, 0o755);
const ROOTS = [dir];
const TRUSTED = {
  [fs.realpathSync(J17)]: createHash('sha256').update(fs.readFileSync(J17)).digest('hex'),
  [fs.realpathSync(J21)]: createHash('sha256').update(fs.readFileSync(J21)).digest('hex'),
};
const DATA = path.join(dir, 'data-new');
const SHA256 = (f) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');

const consent = 'I CONSENT to isolated acceptance runs requested by the project owner.';

function makeConfig(overrides = {}) {
  return {
    eula: { accepted: true, basis: 'user-explicit' },
    listenHost: '127.0.0.1',
    dataDirRoot: DATA,
    instances: [
      { id: 'A', core: 'vanilla', coreVersion: '1.20.4', gameVersion: '1.20.4', jarPath: jarA, expectedSha256: SHA256(jarA), java: { id: 'jdk17', path: J17, runtimeId: 'rt17', requiredMajor: 17 }, port: 41001 },
      { id: 'B', core: 'paper', coreVersion: '1.21.4-232', gameVersion: '1.21.4', jarPath: jarB, expectedSha256: SHA256(jarB), java: { id: 'jdk21', path: J21, runtimeId: 'rt21', requiredMajor: 21 }, port: 41002 },
    ],
    ...overrides,
  };
}

function fakeProbe(javaPath) {
  if (javaPath === fs.realpathSync(J17)) return { version: '17.0.21', vendor: 'Eclipse Adoptium', arch: 'arm64' };
  if (javaPath === fs.realpathSync(J21)) return { version: '21.0.13', vendor: 'Eclipse Adoptium', arch: 'arm64' };
  return null;
}

const opts = (extra = {}) => ({ probeJava: fakeProbe, allowedJavaRoots: ROOTS, allowedJarRoots: ROOTS, trustedJava: TRUSTED, ...extra });

test('artifact preflight is independent of launch authorization and never grants launch', () => {
  const calls = [];
  const result = preflight(makeConfig(), { consentText: '', probeJava: (p) => { calls.push(p); return fakeProbe(p); }, allowedJavaRoots: ROOTS, allowedJarRoots: ROOTS, trustedJava: TRUSTED });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.authorizationStatus, 'absent');
  assert.equal(result.launchAuthorized, false);
  assert.equal(result.willSpawnMc, false);
  assert.equal(result.willWriteEula, false);
  assert.equal(calls.length, 2, 'JDK probes are artifact validation, independent of EULA');
});

test('consent parsing: anchored positive only; negations/self-minted text rejected', () => {
  assert.equal(parseConsent('I CONSENT to the EULA'), 'explicit-external');
  assert.equal(parseConsent('I do not CONSENT to the EULA'), 'negated');
  assert.equal(parseConsent("I don't consent"), 'negated');
  assert.equal(parseConsent('The user says I CONSENTED yesterday'), 'absent');
  assert.equal(parseConsent(''), 'absent');
  const r = preflight(makeConfig(), opts({ consentText: 'I do not CONSENT' }));
  assert.equal(r.authorizationStatus, 'negated');
  assert.equal(r.launchAuthorized, false);
});

test('strict schema: unknown fields, string ports, duplicate numeric ports rejected', () => {
  let cfg = makeConfig();
  cfg.extra = 'nope';
  let r = preflight(cfg, opts());
  assert.ok(r.errors.some((e) => e.code === 'SCHEMA_UNKNOWN_FIELD' && e.field === 'config.extra'));

  cfg = makeConfig();
  cfg.instances[0].port = '30001';
  r = preflight(cfg, opts());
  assert.ok(r.errors.some((e) => e.code === 'PORT_OUT_OF_RANGE' && e.field === 'config.instances[0].port'));

  cfg = makeConfig();
  cfg.instances[1].port = 41001;
  r = preflight(cfg, opts());
  assert.ok(r.errors.some((e) => e.code === 'PORT_DUPLICATE'));
});

test('R10/R11: forbidden 25565, non-loopback, same core or version, wrong JDK majors rejected', () => {
  let cfg = makeConfig();
  cfg.instances[0].port = FORBIDDEN_PORT;
  cfg.instances[1].port = FORBIDDEN_PORT;
  let r = preflight(cfg, opts());
  assert.ok(r.errors.some((e) => e.code === 'PORT_FORBIDDEN_25565'));

  cfg = makeConfig({ listenHost: '0.0.0.0' });
  r = preflight(cfg, opts());
  assert.ok(r.errors.some((e) => e.code === 'LISTEN_HOST_NOT_LOOPBACK'));

  cfg = makeConfig();
  cfg.instances[1].core = cfg.instances[0].core;
  cfg.instances[1].gameVersion = cfg.instances[0].gameVersion;
  r = preflight(cfg, opts());
  assert.ok(r.errors.some((e) => e.code === 'R11_CORE_NOT_DISTINCT'));
  assert.ok(r.errors.some((e) => e.code === 'R11_VERSION_NOT_DISTINCT'));

  cfg = makeConfig();
  cfg = makeConfig();
  cfg.instances[1].java.path = cfg.instances[0].java.path;
  r = preflight(cfg, opts());
  assert.ok(r.errors.some((e) => e.code === 'JAVA_MAJOR_MISMATCH'));

  cfg = makeConfig();
  cfg.instances[1].java.requiredMajor = 17;
  r = preflight(cfg, opts());
  assert.ok(r.errors.some((e) => e.code === 'JAVA_MAJOR_MISMATCH'));
});

test('secrets are rejected before probe and never echoed; java outside allowed roots rejected', () => {
  const calls = [];
  const cfg = makeConfig();
  cfg.rconPassword = 'super-secret-value';
  const r = preflight(cfg, { probeJava: (p) => { calls.push(p); return fakeProbe(p); }, allowedJavaRoots: ROOTS, allowedJarRoots: ROOTS, trustedJava: TRUSTED });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === 'SECRET_FIELD_PRESENT'));
  assert.equal(calls.length, 0, 'no probe when secrets present');
  assert.equal(JSON.stringify(r).includes('super-secret-value'), false, 'no secret echo');

  const outside = path.join(os.tmpdir(), 'mc001-other-java', 'bin', 'java');
  fs.mkdirSync(path.dirname(outside), { recursive: true });
  fs.writeFileSync(outside, 'x');
  fs.chmodSync(outside, 0o755);
  const r2 = preflight(makeConfig(), { probeJava: fakeProbe, allowedJavaRoots: [path.join(dir, 'jdk17')], allowedJarRoots: ROOTS, trustedJava: TRUSTED });
  assert.ok(r2.errors.some((e) => e.code === 'JAVA_ROOT_NOT_ALLOWED'));
});


test('no probe when java path rejected (root/executable/untrusted); spy count remains 0', () => {
  const outside = path.join(os.tmpdir(), 'mc001-untrusted-java', 'bin', 'java');
  fs.mkdirSync(path.dirname(outside), { recursive: true });
  fs.writeFileSync(outside, 'x');
  fs.chmodSync(outside, 0o755);
  let calls = 0;
  let cfg = makeConfig();
  cfg.instances[0].java.path = outside;
  let r = preflight(cfg, { probeJava: () => { calls += 1; return fakeProbe(J17); }, allowedJavaRoots: ROOTS, allowedJarRoots: ROOTS, trustedJava: TRUSTED });
  assert.ok(r.errors.some((e) => e.code === 'JAVA_ROOT_NOT_ALLOWED'));
  assert.equal(calls, 0, 'no probe for root-rejected java');

  calls = 0;
  cfg = makeConfig();
  cfg.instances[0].java.path = J17;
  fs.chmodSync(J17, 0o644);
  r = preflight(cfg, { probeJava: () => { calls += 1; return fakeProbe(J17); }, allowedJavaRoots: ROOTS, allowedJarRoots: ROOTS, trustedJava: TRUSTED });
  assert.ok(r.errors.some((e) => e.code === 'JAVA_NOT_EXECUTABLE'));
  assert.equal(calls, 0, 'no probe for non-executable java');
  fs.chmodSync(J17, 0o755);

  calls = 0;
  r = preflight(makeConfig(), { probeJava: () => { calls += 1; return fakeProbe(J17); }, allowedJavaRoots: ROOTS, trustedJava: { [fs.realpathSync(J17)]: '0'.repeat(64), [fs.realpathSync(J21)]: '0'.repeat(64) } });
  assert.ok(r.errors.some((e) => e.code === 'JAVA_HASH_MISMATCH'));
  assert.equal(calls, 0, 'no probe for untrusted java');
});

test('jars outside allowed roots are not hashed; safe isolated dataDir required', () => {
  const outsideJar = path.join(os.tmpdir(), `mc001-outside-${Date.now()}.jar`);
  fs.writeFileSync(outsideJar, 'x');
  let cfg = makeConfig();
  cfg.instances[0].jarPath = outsideJar;
  let r = preflight(cfg, opts({ allowedJarRoots: [path.join(dir, 'fixtures')] }));
  assert.ok(r.errors.some((e) => e.code === 'JAR_OUTSIDE_ALLOWED_ROOT'));
  fs.rmSync(outsideJar, { force: true });

  cfg = makeConfig({ dataDirRoot: '/Users/some-user/not-isolated' });
  r = preflight(cfg, opts());
  assert.ok(r.errors.some((e) => e.code === 'DATA_DIR_NOT_ISOLATED_ROOT'));
});


test('per-instance Java major and pinned artifact hashes are compared', () => {
  let cfg = makeConfig();
  cfg.instances[0].expectedSha256 = '0'.repeat(64);
  let r = preflight(cfg, opts());
  assert.ok(r.errors.some((e) => e.code === 'ARTIFACT_HASH_MISMATCH' && e.field === 'config.instances[0].expectedSha256'));

  cfg = makeConfig();
  delete cfg.instances[1].expectedSha256;
  r = preflight(cfg, opts());
  assert.ok(r.errors.some((e) => e.code === 'ARTIFACT_HASH_MISSING'));

  cfg = makeConfig();
  cfg.instances[0].java.requiredMajor = 21; // A is JDK17
  r = preflight(cfg, opts());
  assert.ok(r.errors.some((e) => e.code === 'JAVA_MAJOR_MISMATCH' && e.field === 'config.instances[0].java.requiredMajor'));
});
