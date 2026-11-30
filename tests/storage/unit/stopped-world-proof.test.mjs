// Round45 narrow tests for the test-only stopped fresh-world proof wrapper.
// No real instance/world: authenticated API is mocked; no game/FS writes except
// an explicit temp evidence path.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { testDir } from '../helpers.mjs';
import { captureStoppedWorldProof, STOPPED_WORLD_PROOF_SCHEMA } from '../acceptance/stopped-world-proof.mjs';

const INSTANCE = '01a1ec6b-d539-70e4-bff5-84f240601266';
const WORLD = '01a1ec6b-d539-70e4-bff5-84f240601267';
const SNAP = '01a1ec6b-d539-70e4-bff5-84f240601268';
const OP = '01a1ec6b-d539-70e4-bff5-84f240601269';
const HASH = 'a'.repeat(64);

function makeApi({ state = 'stopped', pid = null, verify = null, extraSnapshots = [], duplicateNew = false } = {}) {
  const calls = [];
  let created = false;
  const before = [{ id: '01a1ec6b-d539-70e4-bff5-84f240601260' }, ...extraSnapshots];
  const after = [...before];
  const api = {
    async request(urlPath, opts = {}) {
      calls.push({ urlPath, method: opts.method ?? 'GET', body: opts.body });
      if (urlPath === `/api/v1/instances/${INSTANCE}`) {
        return { status: 200, body: { instance: { id: INSTANCE, state, isolation: { pid } } } };
      }
      if (urlPath === `/api/v1/instances/${INSTANCE}/backups` && (opts.method ?? 'GET') === 'GET') {
        return { status: 200, body: { items: created ? after : before } };
      }
      if (urlPath === `/api/v1/instances/${INSTANCE}/backups` && opts.method === 'POST') {
        created = true;
        after.push({ id: SNAP });
        if (duplicateNew) after.push({ id: '01a1ec6b-d539-70e4-bff5-84f240601270' });
        return { status: 202, body: { operation: { id: OP } } };
      }
      if (urlPath === `/api/v1/operations/${OP}`) {
        return { status: 200, body: { operation: { id: OP, state: 'succeeded' } } };
      }
      if (urlPath === `/api/v1/instances/${INSTANCE}/backups/${SNAP}`) {
        return {
          status: 200,
          body: { snapshot: { id: SNAP, instanceId: INSTANCE, worldId: WORLD, state: 'ready', consistency: 'stopped', manifest: { totalBytes: 12345 } } },
        };
      }
      if (urlPath === `/api/v1/instances/${INSTANCE}/backups/${SNAP}/verify`) {
        return {
          status: 200,
          body: verify ?? { ok: true, checkedCount: 7, fileCount: 7, manifestShaMatch: true, manifestHashMatch: true, consistency: 'stopped', manifestHash: HASH },
        };
      }
      throw new Error(`unexpected ${opts.method ?? 'GET'} ${urlPath}`);
    },
  };
  return { api, calls };
}

test('success: clone:false/reuse:false, poll+full verify, minimal typed proof', async () => {
  const { api, calls } = makeApi();
  let callbackCalls = 0;
  const proof = await captureStoppedWorldProof({
    api,
    instanceId: INSTANCE,
    assertStoppedNoProcess: ({ instanceId, stage }) => { assert.equal(instanceId, INSTANCE); assert.ok(stage); callbackCalls += 1; },
    pollMs: 1,
  });
  assert.equal(proof.schema, STOPPED_WORLD_PROOF_SCHEMA);
  assert.equal(proof.status, 'verified');
  assert.equal(proof.instanceId, INSTANCE);
  assert.equal(proof.snapshotId, SNAP);
  assert.equal(proof.worldId, WORLD);
  assert.equal(proof.manifestHash, HASH);
  assert.equal(proof.fileCount, 7);
  assert.equal(proof.totalBytes, 12345);
  assert.equal(proof.consistency, 'stopped');
  assert.match(proof.digest, /^[0-9a-f]{64}$/);
  assert.equal(Object.isFrozen(proof), true);
  assert.equal(callbackCalls, 3);
  const create = calls.find((c) => c.urlPath.endsWith('/backups') && c.method === 'POST');
  assert.deepEqual(create.body, { kind: 'manual', clone: false, reusePreviousManifest: false });
  const verify = calls.find((c) => c.urlPath.endsWith('/verify'));
  assert.deepEqual(verify.body, { sample: null });
  // No absolute fields in the proof.
  assert.deepEqual(Object.keys(proof).sort(), [
    'consistency', 'digest', 'fileCount', 'instanceId', 'manifestHash', 'schema', 'snapshotId', 'status', 'totalBytes', 'verifiedAtMs', 'worldId',
  ]);
  assert.equal(JSON.stringify(proof).includes('/'), false);
});

test('running instance or live pid rejected before any POST snapshot', async () => {
  for (const opts of [{ state: 'running' }, { pid: 4242 }]) {
    const { api, calls } = makeApi(opts);
    await assert.rejects(
      captureStoppedWorldProof({ api, instanceId: INSTANCE, assertStoppedNoProcess: () => {}, pollMs: 1 }),
      (e) => e.code === 'STOPPED_WORLD_PROOF_NOT_STOPPED' || e.code === 'STOPPED_WORLD_PROOF_PROCESS_ALIVE',
    );
    assert.equal(calls.some((c) => c.method === 'POST' && c.urlPath.endsWith('/backups')), false);
  }
});

test('stopped/no-process callback rejection aborts before snapshot', async () => {
  const { api, calls } = makeApi();
  await assert.rejects(
    captureStoppedWorldProof({
      api, instanceId: INSTANCE, assertStoppedNoProcess: () => { throw new Error('test callback says process alive'); }, pollMs: 1,
    }),
    (e) => e.code === 'STOPPED_WORLD_PROOF_STOPPED_CALLBACK_FAILED',
  );
  assert.equal(calls.some((c) => c.method === 'POST' && c.urlPath.endsWith('/backups')), false);
});

test('full verify failure is typed and returns no proof', async () => {
  const { api } = makeApi({ verify: { ok: false, checkedCount: 6, fileCount: 7, manifestShaMatch: true, manifestHashMatch: true, consistency: 'stopped', manifestHash: HASH } });
  await assert.rejects(
    captureStoppedWorldProof({ api, instanceId: INSTANCE, assertStoppedNoProcess: () => {}, pollMs: 1 }),
    (e) => e.code === 'STOPPED_WORLD_PROOF_VERIFY_FAILED' && e.details?.checkedCount === 6 && e.details?.fileCount === 7,
  );
});

test('ambiguous new snapshot count is rejected', async () => {
  const { api } = makeApi({ duplicateNew: true });
  await assert.rejects(
    captureStoppedWorldProof({ api, instanceId: INSTANCE, assertStoppedNoProcess: () => {}, pollMs: 1 }),
    (e) => e.code === 'STOPPED_WORLD_PROOF_SNAPSHOT_AMBIGUOUS',
  );
});

test('explicit temp evidence contains only the minimal proof', async () => {
  const { api } = makeApi();
  const dir = testDir('round45-stopped-proof');
  const out = path.join(dir, 'proof.json');
  const proof = await captureStoppedWorldProof({
    api, instanceId: INSTANCE, assertStoppedNoProcess: () => {}, evidencePath: out, pollMs: 1,
  });
  const saved = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.deepEqual(saved, proof);
  assert.equal(JSON.stringify(saved).includes('/'), false);
  assert.equal(fs.readdirSync(dir).length, 1);
});
