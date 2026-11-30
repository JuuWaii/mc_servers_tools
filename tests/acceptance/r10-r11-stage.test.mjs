import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  buildStagePlan, stageOffline, buildEvidenceProjection,
  checkLoopbackPort, PROJECTION_VERSION,
} from './r10-r11-stage.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-stage-'));
const artifacts = path.join(root, 'artifacts');
const data = path.join(root, 'data');
fs.mkdirSync(artifacts, { recursive: true });
const jarA = path.join(artifacts, 'vanilla.jar');
const jarB = path.join(artifacts, 'paper.jar');
fs.writeFileSync(jarA, 'vanilla-jar');
fs.writeFileSync(jarB, 'paper-jar');
const J17 = path.join(root, 'jdk17', 'bin', 'java');
const J21 = path.join(root, 'jdk21', 'bin', 'java');
fs.mkdirSync(path.dirname(J17), { recursive: true });
fs.mkdirSync(path.dirname(J21), { recursive: true });
fs.writeFileSync(J17, 'jdk17');
fs.writeFileSync(J21, 'jdk21');
fs.chmodSync(J17, 0o755);
fs.chmodSync(J21, 0o755);
const H = (f) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const TRUSTED = { [fs.realpathSync(J17)]: H(J17), [fs.realpathSync(J21)]: H(J21) };
const probe = (p) => p === fs.realpathSync(J17)
  ? { version: '17.0.21', vendor: 'Temurin', arch: 'arm64' }
  : { version: '21.0.13', vendor: 'Temurin', arch: 'arm64' };

async function freePort() {
  for (;;) {
    const p = await new Promise((resolve) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); });
    });
    if (p >= 30000) return p;
  }
}

async function makeConfig() {
  const [pA, pB] = [await freePort(), await freePort()];
  return {
    eula: { accepted: false, basis: 'not-supplied' },
    listenHost: '127.0.0.1',
    dataDirRoot: data,
    instances: [
      { id: 'A', core: 'vanilla', coreVersion: '1.20.4', gameVersion: '1.20.4', jarPath: jarA, expectedSha256: H(jarA), java: { id: 'jdk17', path: J17, runtimeId: 'rt17', requiredMajor: 17 }, port: pA },
      { id: 'B', core: 'paper', coreVersion: '1.21.4-232', gameVersion: '1.21.4', jarPath: jarB, expectedSha256: H(jarB), java: { id: 'jdk21', path: J21, runtimeId: 'rt21', requiredMajor: 21 }, port: pB },
    ],
  };
}

test('offline stage plan verifies pins and builds independent loopback launch plans', async () => {
  const cfg = await makeConfig();
  const plan = await buildStagePlan(cfg, { trustedJava: TRUSTED, allowedJavaRoots: [root], jarRoots: [artifacts], probeJava: probe });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.projectionVersion, PROJECTION_VERSION);
  assert.equal(plan.instances.length, 2);
  const [a, b] = plan.instances;
  assert.notEqual(a.launchPlan.cwd, b.launchPlan.cwd);
  assert.equal(a.launchPlan.loopback.host, '127.0.0.1');
  assert.equal(a.launchPlan.loopback.boundWide, false);
  assert.equal(b.launchPlan.loopback.boundWide, false);
  assert.equal(a.launchPlan.willLaunch, false);
  assert.equal(a.launchPlan.java.requiredMajor, 17);
  assert.equal(b.launchPlan.java.requiredMajor, 21);
  assert.equal(a.launchPlan.artifact.sha256, H(jarA));
  assert.equal(b.launchPlan.artifact.sha256, H(jarB));
});

test('staging creates fresh dirs, launch plans and no eula; evidence projection written', async () => {
  const cfg = await makeConfig();
  const plan = await buildStagePlan(cfg, { trustedJava: TRUSTED, allowedJavaRoots: [root], jarRoots: [artifacts], probeJava: probe });
  const staged = await stageOffline(plan);
  assert.equal(staged.ok, true);
  for (const item of plan.instances) {
    const dir = item.launchPlan.cwd;
    assert.ok(fs.existsSync(path.join(dir, 'launch-plan.json')));
    assert.ok(fs.existsSync(path.join(dir, 'server', 'server.jar')));
    assert.equal(fs.existsSync(path.join(dir, 'eula.txt')), false, 'must never write eula');
    assert.match(fs.readFileSync(path.join(dir, '.mc-core.json'), 'utf8'), /EULA not signed/);
  }
  const ev = JSON.parse(fs.readFileSync(path.join(data, 'staging-evidence.json'), 'utf8'));
  assert.equal(ev.projectionVersion, PROJECTION_VERSION);
  assert.equal(ev.willSpawnMc, false);
  assert.equal(ev.willWriteEula, false);
  assert.ok(ev.projection.protected.some((e) => e.path.endsWith('server/server.jar')));
});

test('projection separates mutable world state from protected data (versioned)', () => {
  const p = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-proj-'));
  fs.mkdirSync(path.join(p, 'world', 'region'), { recursive: true });
  fs.writeFileSync(path.join(p, 'world', 'region', 'r.0.0.mca'), 'region-data');
  fs.writeFileSync(path.join(p, 'world', 'level.dat'), 'level-data');
  fs.writeFileSync(path.join(p, 'world', 'session.lock'), 'lock-1');
  fs.mkdirSync(path.join(p, 'logs'));
  fs.writeFileSync(path.join(p, 'logs', 'latest.log'), 'log-1');

  const before = buildEvidenceProjection(p, { label: 'B' });
  assert.equal(before.projectionVersion, PROJECTION_VERSION);
  assert.ok(before.protected.some((e) => e.path === 'world/region/r.0.0.mca'));
  assert.ok(before.protected.some((e) => e.path === 'world/level.dat'));
  assert.ok(before.mutable.some((e) => e.path === 'world/session.lock'));
  assert.ok(before.mutable.some((e) => e.path === 'logs/latest.log'));
  assert.equal(before.fileCount, 4);

  fs.writeFileSync(path.join(p, 'world', 'session.lock'), 'lock-2');
  fs.writeFileSync(path.join(p, 'logs', 'latest.log'), 'log-2');
  const afterMutable = buildEvidenceProjection(p, { label: 'B' });
  assert.equal(afterMutable.protectedDigest, before.protectedDigest, 'mutable changes must not alter protected digest');
  assert.notEqual(afterMutable.mutableDigest, before.mutableDigest);

  fs.writeFileSync(path.join(p, 'world', 'region', 'r.0.0.mca'), 'region-data-2');
  const afterProtected = buildEvidenceProjection(p, { label: 'B' });
  assert.notEqual(afterProtected.protectedDigest, before.protectedDigest);
});

test('rejects non-fresh dataDir, mismatched pins and forbidden port 25565', async () => {
  const cfg = await makeConfig();
  const junkDir = path.join(root, 'junk-data');
  fs.mkdirSync(junkDir, { recursive: true });
  fs.writeFileSync(path.join(junkDir, 'junk'), 'x');
  cfg.dataDirRoot = junkDir;
  await assert.rejects(() => buildStagePlan(cfg, { trustedJava: TRUSTED, allowedJavaRoots: [root], jarRoots: [artifacts], probeJava: probe }), (e) => e.code === 'DATA_DIR_NOT_FRESH');

  const cfg2 = await makeConfig();
  cfg2.dataDirRoot = path.join(root, `data-mismatch-${Date.now()}`);
  cfg2.instances[0].expectedSha256 = '0'.repeat(64);
  const plan2 = await buildStagePlan(cfg2, { trustedJava: TRUSTED, allowedJavaRoots: [root], jarRoots: [artifacts], probeJava: probe });
  assert.equal(plan2.ok, false);
  assert.ok(plan2.errors.some((e) => e.code === 'ARTIFACT_HASH_MISMATCH'));

  assert.equal(await checkLoopbackPort(25565), false);
});
