import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifyNewInstanceExportSource } from '../runtime/new-instance-export-source.js';
import { stageVerifiedCandidateCopy } from '../runtime/new-instance-export-stage.js';
import { buildNewInstanceExportPlan } from '../runtime/new-instance-export-plan.js';
import { assessNewInstanceExportReadiness } from '../runtime/new-instance-export-readiness.js';

const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (ch) => ch.repeat(64);
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r61-src-')));
  fs.mkdirSync(path.join(root, 'server')); fs.mkdirSync(path.join(root, 'world'));
  fs.writeFileSync(path.join(root, 'server/server.jar'), 'SYNTHETIC-JAR');
  fs.writeFileSync(path.join(root, 'world/level.dat'), 'SYNTHETIC-WORLD');
  fs.writeFileSync(path.join(root, 'world/empty.bin'), Buffer.alloc(0));
  for (const d of ['server', 'world']) fs.chmodSync(path.join(root, d), 0o555);
  for (const f of ['server/server.jar', 'world/level.dat', 'world/empty.bin']) fs.chmodSync(path.join(root, f), 0o444);
  fs.chmodSync(root, 0o555); return root;
}
function writable(dir) {
  try { fs.chmodSync(dir, 0o755); } catch { /* ignore */ }
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name); if (e.isDirectory()) writable(p); else { try { fs.chmodSync(p, 0o644); } catch { /* ignore */ } }
  }
}
function cleanup(root) { if (!root) return; try { writable(root); } catch { /* ignore */ } fs.rmSync(root, { recursive: true, force: true }); }
function parent() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r61-dst-'))); }
function planFor(facts) {
  const world = { worldId: U(11), relPath: 'world', levelFingerprint: 'fp', dataVersion: 3700, versionName: '1.20.4', manifestHash: SHA('b') };
  return buildNewInstanceExportPlan({
    schemaVersion: 1,
    source: { instanceId: U(1), state: 'stopped', rootRealpath: facts.rootRealpath, mcVersion: '1.20.4', core: 'vanilla', port: 25565, receiptId: 'r-old', process: null, listeners: [], manifestDigest: facts.manifestDigest, worlds: [world] },
    candidate: { generationId: U(3), rootRealpath: facts.rootRealpath, mcVersion: '1.20.4', core: 'paper', manifestDigest: facts.manifestDigest, artifactSha256: SHA('d'), artifactSize: 1, worlds: [{ ...world, worldId: U(12) }] },
    target: { newInstanceId: U(2), name: 'exported', port: 25566, worlds: [] },
    existing: { instanceIds: [U(1)], ports: [25565] },
    policy: { copyDirs: ['world', 'config'], allowVersionOrCoreChange: true, allowWorldContentChange: false },
    worldMapping: [{ sourceWorldId: U(11), candidateWorldId: U(12), targetRelPath: 'worlds/world' }],
  });
}
function reservation(overrides = {}) {
  return { newInstanceId: U(2), port: 25566, sourcePort: 25565, rootAbsent: true, receiptAbsent: true, processAbsent: true, worldInventoryEmpty: true, existingInstanceIds: [U(1)], existingPorts: [25565], ...overrides };
}

test('Round61 readiness accepts verified staged candidate + reserved target; read-only', async () => {
  const src = fixture(); const dst = parent(); let stage = null;
  try {
    const facts = await verifyNewInstanceExportSource({ sourceRoot: src });
    const plan = planFor(facts);
    stage = await stageVerifiedCandidateCopy({ sourceRoot: src, verifiedManifest: facts, stagingParent: dst });
    const before = { srcMtime: fs.lstatSync(path.join(src, 'world/level.dat')).mtimeMs, stageMtime: fs.lstatSync(stage.stageRoot).mtimeMs };
    const out = await assessNewInstanceExportReadiness({ plan, stage, targetReservation: reservation() });
    assert.equal(out.status, 'preflight_verified');
    assert.equal(out.publicationAuthorized, false);
    assert.equal(out.noWrites, true); assert.equal(out.noDb, true); assert.equal(out.noHttp, true); assert.equal(out.noLaunch, true);
    assert.equal(out.r11.stableIdSwitch, false); assert.equal(out.r11.promote, false);
    assert.equal(out.stage.manifestDigest, facts.manifestDigest);
    assert.equal(out.stage.fileCount, facts.files.length);
    assert.deepEqual(out.checks, ['plan_schema', 'stage_provenance', 'stage_tree', 'forbidden_files', 'target_reservation', 'no_publication_authorization']);
    assert.equal(fs.lstatSync(path.join(src, 'world/level.dat')).mtimeMs, before.srcMtime);
    assert.equal(fs.lstatSync(stage.stageRoot).mtimeMs, before.stageMtime);
    console.log('ROUND61-READINESS ' + JSON.stringify({ status: out.status, files: out.stage.fileCount, noWrites: true }));
  } finally { cleanup(stage?.stageRoot); cleanup(src); cleanup(dst); }
});

test('Round61 readiness fail-closed: plan/stage/tree/forbidden/target reservations', async () => {
  const src = fixture(); const dst = parent(); let stage = null;
  try {
    const facts = await verifyNewInstanceExportSource({ sourceRoot: src });
    const plan = planFor(facts);
    stage = await stageVerifiedCandidateCopy({ sourceRoot: src, verifiedManifest: facts, stagingParent: dst });
    let badPlan = { ...plan, noWrites: true, r11: { ...plan.r11, stableIdSwitch: true } };
    await assert.rejects(() => assessNewInstanceExportReadiness({ plan: badPlan, stage, targetReservation: reservation() }), (e) => e.code === 'EXPORT_READINESS_PLAN_INVALID');
    const badStage = { ...stage, manifestDigest: SHA('f') };
    await assert.rejects(() => assessNewInstanceExportReadiness({ plan, stage: badStage, targetReservation: reservation() }), (e) => e.code === 'EXPORT_READINESS_STAGE_INVALID');
    const badSourceRoot = { ...stage, sourceRoot: '/wrong/source' };
    await assert.rejects(() => assessNewInstanceExportReadiness({ plan, stage: badSourceRoot, targetReservation: reservation() }), (e) => e.code === 'EXPORT_READINESS_STAGE_INVALID');
    const badTotal = { ...stage, totalBytes: stage.totalBytes + 1 };
    await assert.rejects(() => assessNewInstanceExportReadiness({ plan, stage: badTotal, targetReservation: reservation() }), (e) => e.code === 'EXPORT_READINESS_STAGE_TREE_MISMATCH');
    for (const over of [
      { newInstanceId: U(1) }, { port: 25565 }, { sourcePort: 25566 }, { rootAbsent: false }, { receiptAbsent: false }, { processAbsent: false }, { worldInventoryEmpty: false },
    ]) {
      await assert.rejects(() => assessNewInstanceExportReadiness({ plan, stage, targetReservation: reservation(over) }), (e) => ['EXPORT_READINESS_TARGET_NOT_RESERVED', 'EXPORT_READINESS_TARGET_OVERLAP', 'EXPORT_READINESS_TARGET_PORT_CONFLICT', 'EXPORT_READINESS_TARGET_WORLD_NOT_EMPTY'].includes(e.code), JSON.stringify(over));
    }
    await assert.rejects(() => assessNewInstanceExportReadiness({ plan, stage, targetReservation: reservation({sourcePort:25564,existingPorts:[]}) }), {code:'EXPORT_READINESS_TARGET_NOT_RESERVED'});
    const aliasedPortPlan = {...plan,target:{...plan.target,port:plan.source.port}};
    await assert.rejects(() => assessNewInstanceExportReadiness({ plan:aliasedPortPlan, stage, targetReservation: reservation({port:plan.source.port,existingPorts:[]}) }), {code:'EXPORT_READINESS_TARGET_PORT_CONFLICT'});
    fs.chmodSync(stage.stageRoot, 0o755);
    await assert.rejects(() => assessNewInstanceExportReadiness({ plan, stage, targetReservation: reservation() }), {code:'EXPORT_READINESS_STAGE_UNSAFE'});
    fs.chmodSync(stage.stageRoot, 0o555);
    // Exact dir mode 0555 is required.
    const worldDir = path.join(stage.stageRoot, 'world');
    fs.chmodSync(worldDir, 0o755);
    await assert.rejects(() => assessNewInstanceExportReadiness({ plan, stage, targetReservation: reservation() }), (e) => e.code === 'EXPORT_READINESS_STAGE_UNSAFE');
    fs.chmodSync(worldDir, 0o555);
    // Forbidden file in actual stage tree.
    fs.chmodSync(stage.stageRoot, 0o755);
    fs.writeFileSync(path.join(stage.stageRoot, 'eula.txt'), 'eula=true\n', { mode: 0o444 });
    fs.chmodSync(stage.stageRoot, 0o555);
    await assert.rejects(() => assessNewInstanceExportReadiness({ plan, stage, targetReservation: reservation() }), (e) => e.code === 'EXPORT_READINESS_FORBIDDEN');
    // Extra non-forbidden file changes tree digest.
    fs.chmodSync(stage.stageRoot, 0o755); fs.unlinkSync(path.join(stage.stageRoot, 'eula.txt'));
    fs.writeFileSync(path.join(stage.stageRoot, 'extra.bin'), 'x', { mode: 0o444 }); fs.chmodSync(stage.stageRoot, 0o555);
    await assert.rejects(() => assessNewInstanceExportReadiness({ plan, stage, targetReservation: reservation() }), (e) => e.code === 'EXPORT_READINESS_STAGE_TREE_MISMATCH');
  } finally { cleanup(stage?.stageRoot); cleanup(src); cleanup(dst); }
});
