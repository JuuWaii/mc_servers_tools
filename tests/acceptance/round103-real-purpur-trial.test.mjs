import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { stageVanillaCache, round103Available, runRound103RealPurpurTrial } from './round103-real-purpur-trial.mjs';

test('R103 does not stage an absent or unverified base game', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r103-base-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'server.jar');
  assert.equal(stageVanillaCache(dir, file), false);
  fs.writeFileSync(file, 'wrong version');
  assert.throws(() => stageVanillaCache(dir, file), /SHA-256 mismatch/);
  assert.equal(fs.existsSync(path.join(dir, 'cache')), false);
});

test('R103 REAL Paper 1.21.4 -> Purpur 1.21.4 candidate trial via MigrationService; isolated loopback/no publish', { timeout: 180000 }, async (t) => {
  if (!round103Available()) { t.skip('missing .local real Paper/Purpur/Java21 cache'); return; }
  const ev = await runRound103RealPurpurTrial({attest:true});
  assert.equal(ev.realGame, true); assert.equal(ev.noProductPublish, true); assert.equal(ev.noConfirm, true);
  assert.equal(ev.result?.status, 'passed', `trial failed: ${JSON.stringify(ev.error ?? ev.result)}`);
  assert.equal(ev.result?.quality, 'mc-ready', 'must reach real Minecraft ready');
  assert.equal(ev.listenerClosed, true, 'trial loopback listener must be closed after stop');
  assert.ok(Number.isInteger(ev.result?.port) && ev.result.port >= 40000 && ev.result.port <= 40099, 'owned trial port');
  assert.equal(ev.migration?.state, 'prepared', 'no product publish/confirm');
  assert.equal(ev.attestation?.readyKind,'mc-ready');assert.equal(ev.attestation?.txnPhase,'trial_attested');
  assert.deepEqual(ev.negativeChecks,{before:true,replay:true,doubleCapture:true});
  const evidenceFile = fileURLToPath(new URL('./evidence/round104-real-purpur-attestation.json', import.meta.url));
  const text = fs.readFileSync(evidenceFile, 'utf8');
  assert.equal(/\/private|\/tmp|\.local|\/Users|pid/.test(text), false, 'sanitized evidence has no raw paths/pid');
  const persisted = JSON.parse(text); assert.equal(persisted.attestationCreated, true); assert.equal(persisted.nominalProofCreated, false);
  console.log('ROUND103-REAL-PURPUR ' + JSON.stringify({ status: ev.result.status, quality: ev.result.quality, port: ev.result.port, listenerClosed: ev.listenerClosed, noPublish: true }));
});
