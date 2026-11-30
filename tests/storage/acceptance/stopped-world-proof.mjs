// Round45 test-only stopped fresh-world snapshot proof wrapper.
//
// It never starts/stops an instance and never reads an old world directly. It
// drives only the authenticated manager API:
//   GET instance -> assert stopped/no process callback
//   POST backups {kind:'manual', clone:false, reusePreviousManifest:false}
//   poll operation -> full verify {sample:null}
// It returns a minimal typed proof with no paths/tokens/absolute fields.
// This proof is NOT a migration-trial-attestation authority and cannot replace
// the live mc-ready observer contract.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const STOPPED_WORLD_PROOF_SCHEMA = 'mc001.stopped-world-proof.v1';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
const sleepDefault = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fail(code, message, details = {}) {
  return Object.assign(new Error(message), { code, details });
}
function bodyOf(result) {
  if (result && typeof result === 'object' && 'status' in result && 'body' in result) {
    if (Number(result.status) >= 400) throw fail('STOPPED_WORLD_PROOF_HTTP_ERROR', `HTTP ${result.status}`, { status: result.status });
    return result.body;
  }
  return result;
}
function canonicalDigest(proof) {
  const fields = ['schema', 'status', 'instanceId', 'snapshotId', 'worldId', 'manifestHash', 'fileCount', 'totalBytes', 'consistency', 'verifiedAtMs'];
  const canonical = Object.fromEntries(fields.map((key) => [key, proof[key]]));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * @param {{
 *   api: { request: (urlPath:string, opts?:{method?:string, body?:unknown}) => Promise<any> },
 *   instanceId: string,
 *   assertStoppedNoProcess: (ctx:{instanceId:string, instance:object, stage:string}) => Promise<void>|void,
 *   evidencePath?: string|null,
 *   persistEvidence?: boolean,
 *   timeoutMs?: number,
 *   pollMs?: number,
 *   sleep?: (ms:number)=>Promise<void>,
 *   now?: ()=>number,
 * }} opts
 */
export async function captureStoppedWorldProof({
  api, instanceId, assertStoppedNoProcess,
  evidencePath = null, persistEvidence = false,
  timeoutMs = 120000, pollMs = 100, sleep = sleepDefault, now = Date.now,
} = {}) {
  if (!api || typeof api.request !== 'function') throw fail('STOPPED_WORLD_PROOF_API_REQUIRED', '需要 authenticated API { request(urlPath,{method,body}) }');
  if (typeof instanceId !== 'string' || !UUID_RE.test(instanceId)) throw fail('STOPPED_WORLD_PROOF_INSTANCE_ID_INVALID', 'instanceId 必须是精确 UUID');
  if (typeof assertStoppedNoProcess !== 'function') throw fail('STOPPED_WORLD_PROOF_STOPPED_CALLBACK_REQUIRED', '需要 stopped/no-process 断言 callback');
  const base = `/api/v1/instances/${encodeURIComponent(instanceId)}`;
  const request = (urlPath, opts) => api.request(urlPath, opts);

  const loadStoppedInstance = async (stage) => {
    const body = bodyOf(await request(base, { method: 'GET' }));
    const instance = body?.instance ?? body;
    if (!instance || instance.id !== instanceId) throw fail('STOPPED_WORLD_PROOF_INSTANCE_MISMATCH', 'GET instance 返回了其他实例');
    if (instance.state !== 'stopped') throw fail('STOPPED_WORLD_PROOF_NOT_STOPPED', `实例状态为 ${instance.state}`);
    if (instance.isolation?.pid != null) throw fail('STOPPED_WORLD_PROOF_PROCESS_ALIVE', '实例仍绑定 live pid');
    try {
      await assertStoppedNoProcess({ instanceId, instance, stage });
    } catch (error) {
      if (error?.code && String(error.code).startsWith('STOPPED_WORLD_PROOF_')) throw error;
      throw fail('STOPPED_WORLD_PROOF_STOPPED_CALLBACK_FAILED', 'stopped/no-process callback 拒绝', { cause: String(error?.message ?? error) });
    }
    return instance;
  };

  await loadStoppedInstance('before-snapshot');
  const beforeBody = bodyOf(await request(`${base}/backups`, { method: 'GET' }));
  const beforeIds = new Set((beforeBody?.items ?? []).map((item) => item.id));
  const created = bodyOf(await request(`${base}/backups`, {
    method: 'POST',
    body: { kind: 'manual', clone: false, reusePreviousManifest: false },
  }));
  const operationId = created?.operation?.id;
  if (!operationId) throw fail('STOPPED_WORLD_PROOF_OPERATION_MISSING', 'create backup 未返回 operation id');

  let operation = null;
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    operation = bodyOf(await request(`/api/v1/operations/${encodeURIComponent(operationId)}`, { method: 'GET' }))?.operation;
    if (TERMINAL.has(operation?.state)) break;
    await sleep(pollMs);
  }
  if (!operation || !TERMINAL.has(operation.state)) throw fail('STOPPED_WORLD_PROOF_OPERATION_TIMEOUT', 'snapshot operation 超时');
  if (operation.state !== 'succeeded') {
    throw fail('STOPPED_WORLD_PROOF_OPERATION_FAILED', `snapshot operation ${operation.state}`, { operationCode: operation.error?.code ?? null });
  }

  const afterBody = bodyOf(await request(`${base}/backups`, { method: 'GET' }));
  const fresh = (afterBody?.items ?? []).filter((item) => !beforeIds.has(item.id));
  if (fresh.length !== 1) throw fail('STOPPED_WORLD_PROOF_SNAPSHOT_AMBIGUOUS', `期望恰好 1 个新 snapshot，实际 ${fresh.length}`);
  const snapshotId = fresh[0].id;
  const detail = bodyOf(await request(`${base}/backups/${encodeURIComponent(snapshotId)}`, { method: 'GET' }))?.snapshot;
  if (!detail || detail.id !== snapshotId || detail.instanceId !== instanceId) throw fail('STOPPED_WORLD_PROOF_SNAPSHOT_MISMATCH', 'snapshot detail 不匹配');
  if (detail.consistency !== 'stopped' || detail.state !== 'ready') throw fail('STOPPED_WORLD_PROOF_CONSISTENCY_INVALID', 'snapshot 不是 stopped/ready');
  if (typeof detail.worldId !== 'string' || !UUID_RE.test(detail.worldId)) throw fail('STOPPED_WORLD_PROOF_WORLD_ID_INVALID', 'snapshot worldId 不合法');

  await loadStoppedInstance('before-verify');
  const verify = bodyOf(await request(`${base}/backups/${encodeURIComponent(snapshotId)}/verify`, { method: 'POST', body: { sample: null } }));
  if (!verify || verify.ok !== true || verify.checkedCount !== verify.fileCount
    || verify.manifestShaMatch !== true || verify.manifestHashMatch !== true || verify.consistency !== 'stopped') {
    throw fail('STOPPED_WORLD_PROOF_VERIFY_FAILED', 'full verify 未通过', {
      ok: Boolean(verify?.ok), checkedCount: Number.isInteger(verify?.checkedCount) ? verify.checkedCount : null,
      fileCount: Number.isInteger(verify?.fileCount) ? verify.fileCount : null,
      manifestShaMatch: Boolean(verify?.manifestShaMatch), manifestHashMatch: Boolean(verify?.manifestHashMatch),
      consistency: verify?.consistency ?? null,
    });
  }
  if (!SHA_RE.test(String(verify.manifestHash ?? ''))) throw fail('STOPPED_WORLD_PROOF_MANIFEST_INVALID', 'manifestHash 不合法');
  if (!Number.isSafeInteger(verify.fileCount) || verify.fileCount < 0
    || !Number.isSafeInteger(verify.checkedCount) || verify.checkedCount !== verify.fileCount) {
    throw fail('STOPPED_WORLD_PROOF_COUNTS_INVALID', 'fileCount/checkedCount 不合法');
  }
  const totalBytes = Number.isSafeInteger(detail.manifest?.totalBytes) ? detail.manifest.totalBytes : null;
  if (totalBytes === null || totalBytes < 0) throw fail('STOPPED_WORLD_PROOF_BYTES_INVALID', 'snapshot totalBytes 不合法');

  await loadStoppedInstance('after-verify');
  const proof = {
    schema: STOPPED_WORLD_PROOF_SCHEMA,
    status: 'verified',
    instanceId,
    snapshotId,
    worldId: detail.worldId,
    manifestHash: verify.manifestHash,
    fileCount: verify.fileCount,
    totalBytes,
    consistency: 'stopped',
    verifiedAtMs: now(),
  };
  proof.digest = canonicalDigest(proof);
  Object.freeze(proof);

  const shouldPersist = persistEvidence === true || Boolean(evidencePath);
  if (shouldPersist) {
    const dir = evidencePath ? path.dirname(evidencePath) : os.tmpdir();
    await mkdir(dir, { recursive: true });
    const out = evidencePath ?? path.join(dir, `stopped-world-proof-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}.json`);
    await writeFile(out, JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' });
  }
  return proof;
}
