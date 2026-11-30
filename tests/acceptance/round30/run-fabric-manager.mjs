#!/usr/bin/env node
// Test-only delivery runner. Default readiness only. Actual JVM/Minecraft start
// requires `--execute` and is intended for the Lead/QA after code review; this
// session must not execute it.
import { makeOwnedBase, cleanupOwned, prepareManagerDelivery, startManager, readiness, integratedStart, stopInstance, stopManager } from './manager-delivery.mjs';
import crypto from 'node:crypto';

const execute = process.argv.includes('--execute');
if (execute) {
  console.log(JSON.stringify({ mode: 'execute', blocked: true, code: 'ROUND30_EXECUTE_BLOCKED_SANDBOX_UNVERIFIED', reason: 'JVM is not safely sandboxed; wildcard bind cannot be denied by the shared profile. Keep execute held until a verified sandbox bootstrap exists.' }, null, 2));
  process.exit(2);
}
const token = crypto.randomBytes(32).toString('hex');
const nonce = crypto.randomUUID();
const { base, token: ownerToken } = makeOwnedBase();
let main = null;
try {
  const prep = await prepareManagerDelivery({ base });
  main = await startManager(prep.dataDir, token, nonce, prep.root);
  const ready = await readiness(main, prep.instanceId);
  const out = {
    mode: execute ? 'integrated-start' : 'readiness-only',
    instanceId: prep.instanceId,
    port: prep.port,
    receipt: { id: prep.receipt.id, provider: prep.receipt.provider, sha256: prep.receipt.artifact_sha256, installerVersion: prep.receipt.installer_version, operationId: prep.receipt.install_operation_id },
    eligibility: ready.eligibility.eligibility,
    checks: ready.eligibility.checks,
    started: false,
  };
  if (execute) {
    if (ready.eligibility.eligibility !== 'ready') throw new Error('ROUND30_ELIGIBILITY_BLOCKED');
    const started = await integratedStart(main, prep.instanceId, prep.receipt.id, { port: prep.port });
    out.started = true; out.pid = started.pid; out.listeners = started.listeners;
    await stopInstance(main, prep.instanceId, { timeoutMs: 30000 });
  }
  console.log(JSON.stringify(out, null, 2));
} finally {
  if (main) await stopManager(main);
  cleanupOwned(base, ownerToken);
}
