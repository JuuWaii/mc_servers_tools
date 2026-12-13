import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ERRORS } from '../core/errors.js';
import { classifyMigrationIntegrity } from './migration-integrity.js';
import { recordCleanStop } from './generation-clean-stop.js';
import { isPortAvailable } from './isolation.js';

export function generationLaunchCandidate(integrity) {
  return integrity.status === 'legacy_switched' && integrity.reason === 'switched_committed_untrusted_no_producer';
}

function hold(reason) {
  throw ERRORS.CONFLICT('迁移启动证据不足，需要恢复', { code: 'GENERATION_LAUNCH_UNPROVEN', reason });
}

function transaction(db, write) {
  db.exec('BEGIN IMMEDIATE');
  try {
    write();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function reserveGenerationLaunch({ db, dataDir, instanceId, gate, verified, binding, locks, lockToken, port, recheck }) {
  // Ordinary process reconciliation uses this module too. Load the migration
  // proof chain only on a managed launch, before any eligibility/claim checks.
  const [{ readFirstLaunchConfigEvidence }, { observeFirstLaunchConfig },
    { verifyManagedForwardTerminalDb }, { reserveFirstGenerationLaunch }] = await Promise.all([
    import('./first-launch-config-evidence-store.js'),
    import('./first-launch-config-cold-observation.js'),
    import('./generation-forward-terminal-db.js'),
    import('./start-attempt-ledger.js'),
  ]);
  const { migrationId, nonce } = gate;
  const eligible = () => {
    const integrity = classifyMigrationIntegrity(db, instanceId);
    return generationLaunchCandidate(integrity) && integrity.migrationId === migrationId;
  };
  if (gate.reason !== 'FINALIZED_UNPROVEN' || gate.phase !== 'db_committed' || !eligible()) hold('terminal');
  let evidence;
  try { evidence = readFirstLaunchConfigEvidence({ db, migrationId }); }
  catch { hold('config_evidence'); }
  const { record } = evidence;
  const java = db.prepare(`SELECT b.id AS bindingId,r.id AS runtimeId,r.major,r.version_text AS version,r.vendor,r.arch
    FROM instance_java_binding b JOIN runtime_java r ON r.id=b.runtime_id
    WHERE b.id=? AND b.instance_id=? AND b.resolved_abs_path=? AND b.retired_at_ms IS NULL`).get(binding.id, instanceId, binding.resolvedAbsPath);
  if (!java || record.instanceId !== instanceId || record.nonce !== nonce) hold('identity');
  const input = { dataDir, instanceId, nonce, migrationId, expectedPhaseTailSha256: record.journal.phaseTailSha256, java };
  const history = db.prepare(`SELECT g.*,a.state AS claim,a.config_evidence_sha256 AS evidence
    FROM instance_generation_launch g LEFT JOIN instance_start_attempt a ON a.id=g.attempt_id
      AND a.instance_id=g.instance_id AND a.migration_id=g.migration_id
    WHERE g.migration_id=?`).get(migrationId);
  const restart = history?.state === 'restartable';
  if (history && (history.instance_id !== instanceId || (!restart && history.state !== 'retryable')
    || history.stable !== Number(restart) || history.claim !== 'claimed' || history.evidence !== evidence.payloadSha256)) hold('run_state');

  let terminal;
  try { terminal = await verifyManagedForwardTerminalDb({ ...input, restartAfterExit: restart }); }
  catch (error) { hold(error.code ?? 'terminal_evidence'); }
  if (!terminal.terminal || !terminal.java.executableHashVerified || terminal.forwardEvidence.digest !== record.forwardEvidenceSha256
    || terminal.stableIds.newReceiptId !== verified.receipt.id || verified.jarSha256 !== 'sha256:' + terminal.target.artifactSha256
    || terminal.db.operationId !== record.originalOperationId) hold('terminal_identity');
  if (!restart) {
    const observed = await observeFirstLaunchConfig(input);
    if (!observed.matched) hold(observed.reason);
  }

  if (!(await isPortAvailable(port))) throw ERRORS.INSTANCE_PORT_BUSY(port);
  const active = path.join(dataDir, 'instances', instanceId);
  const root = fs.lstatSync(active);
  if (!root.isDirectory() || fs.realpathSync(active) !== active
    || root.dev !== record.root.dev || root.ino !== record.root.ino || root.mode !== record.root.mode) hold('root');
  try { fs.lstatSync(path.join(dataDir, 'generation-staging', instanceId, nonce)); hold('staging'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }

  if (!eligible() || readFirstLaunchConfigEvidence({ db, migrationId }).payloadSha256 !== evidence.payloadSha256) hold('evidence_drift');
  recheck();
  locks.assertOwned(instanceId, lockToken, { purpose: 'start' });
  const runId = randomUUID();
  if (!history) {
    reserveFirstGenerationLaunch({ db, instanceId, migrationId, configEvidenceSha256: evidence.payloadSha256, locks, lockToken }, runId);
  } else {
    const changed = db.prepare(`UPDATE instance_generation_launch SET run_id=?,state='reserved',owner_pid=?,pid=NULL,start_token=NULL,ready=0
      WHERE run_id=? AND state=? AND NOT EXISTS(SELECT 1 FROM instance_process WHERE instance_id=?)
      AND EXISTS(SELECT 1 FROM instance WHERE id=? AND deleted_at_ms IS NULL AND state IN ('stopped','crashed'))`)
      .run(runId, process.pid, history.run_id, history.state, instanceId, instanceId);
    if (changed.changes !== 1) hold('restart_race');
  }
  return runId;
}

export function beginGenerationSpawn(db, runId) {
  if (db.prepare("UPDATE instance_generation_launch SET state='spawning' WHERE run_id=? AND state='reserved'")
    .run(runId).changes !== 1) hold('spawn_reservation');
}

function clearUnspawnedRun(db, runId) {
  const change = db.prepare(`UPDATE instance_generation_launch SET state=CASE stable WHEN 1 THEN 'restartable' ELSE 'retryable' END
    WHERE run_id=? AND state IN ('reserved','spawning')`).run(runId);
  if (change.changes !== 1) hold('spawn_reservation');
}

export function cancelGenerationSpawn(db, instanceId, runId) {
  transaction(db, () => {
    clearUnspawnedRun(db, runId);
    db.prepare('DELETE FROM instance_lock WHERE instance_id=? AND owner_pid=?').run(instanceId, process.pid);
  });
}

export function recordGenerationSpawn(db, runId, identity, writeProcess) {
  transaction(db, () => {
    const { pid, startToken } = identity;
    const changed = db.prepare(`UPDATE instance_generation_launch SET state='running',pid=?,start_token=?
      WHERE run_id=? AND state='spawning'`).run(pid, startToken, runId);
    if (changed.changes !== 1) hold('spawn_identity');
    writeProcess();
  });
}

export function markGenerationReady(db, runId, pid, startToken) {
  db.prepare(`UPDATE instance_generation_launch AS launch SET ready=1,stable=1
    WHERE run_id=? AND pid=? AND start_token=? AND state='running'
    AND EXISTS(SELECT 1 FROM instance_process p WHERE p.instance_id=launch.instance_id AND p.pid=launch.pid
      AND p.start_token=launch.start_token AND p.proc_start_text IS NOT NULL)`).run(runId, pid, startToken);
}

export function recordGenerationExit(db, instanceId, { runId, pid, startToken }, writeState, cleanStop = null) {
  transaction(db, () => {
    const changed = db.prepare(`UPDATE instance_generation_launch SET state=CASE ready WHEN 1 THEN 'restartable' ELSE 'uncertain' END
      WHERE run_id=? AND instance_id=? AND pid=? AND start_token=? AND state='running' AND owner_pid=?
      AND EXISTS(SELECT 1 FROM instance_lock WHERE instance_id=? AND owner_pid=?)
      AND EXISTS(SELECT 1 FROM instance_process WHERE instance_id=? AND pid=? AND start_token=?)`)
      .run(runId, instanceId, pid, startToken, process.pid, instanceId, process.pid, instanceId, pid, startToken);
    if (changed.changes !== 1) hold('exit_identity');
    db.prepare('DELETE FROM instance_process WHERE instance_id=? AND pid=? AND start_token=?').run(instanceId, pid, startToken);
    db.prepare('DELETE FROM instance_lock WHERE instance_id=? AND owner_pid=?').run(instanceId, process.pid);
    writeState();
    if (cleanStop) recordCleanStop(db, instanceId, { runId, pid, startToken }, cleanStop);
  });
}

function definitelyGone(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
}

// A reservation precedes the durable spawning transition. After that transition
// only a matching process record and an absent owner and child permit cleanup.
export function hasUnresolvedGenerationLaunch(db, instanceId) {
  return Boolean(db.prepare(`SELECT 1 FROM instance_generation_launch
    WHERE instance_id=? AND state NOT IN ('retryable','restartable')`).get(instanceId));
}

export function recoverGenerationLaunch({ db, instanceId, locks, lockToken }) {
  locks.assertOwned(instanceId, lockToken, { purpose: 'start' });
  if (!hasUnresolvedGenerationLaunch(db, instanceId)) return;
  transaction(db, () => {
    const runs = db.prepare(`SELECT g.*, i.state AS instance_state, i.deleted_at_ms
      FROM instance_generation_launch g JOIN instance i ON i.id=g.instance_id
      WHERE g.instance_id=? AND g.state NOT IN ('retryable','restartable')`).all(instanceId);
    const [run] = runs;
    if (!run) return;
    const child = db.prepare('SELECT pid,start_token,proc_start_text FROM instance_process WHERE instance_id=?').get(instanceId);
    const lock = db.prepare('SELECT owner_pid FROM instance_lock WHERE instance_id=?').get(instanceId);
    if (runs.length !== 1 || run.deleted_at_ms !== null || lock?.owner_pid !== run.owner_pid
      || !definitelyGone(run.owner_pid)) hold('process_ownership');
    if (run.state === 'reserved' && !child && ['stopped', 'crashed'].includes(run.instance_state)) {
      clearUnspawnedRun(db, run.run_id);
    } else {
      if (run.state !== 'running' || !run.ready || !child?.proc_start_text
        || child.pid !== run.pid || child.start_token !== run.start_token || !definitelyGone(run.pid)
        || !['running', 'stopping'].includes(run.instance_state)) hold('process_ownership');
      db.prepare('DELETE FROM instance_process WHERE instance_id=?').run(instanceId);
      db.prepare("UPDATE instance SET state='crashed',state_reason=?,updated_at_ms=? WHERE id=?")
        .run('process exited while manager was unavailable', Date.now(), instanceId);
      db.prepare("UPDATE instance_generation_launch SET state='restartable' WHERE run_id=?").run(run.run_id);
    }
    db.prepare('DELETE FROM instance_lock WHERE instance_id=? AND owner_pid=?').run(instanceId, run.owner_pid);
    locks.assertOwned(instanceId, lockToken, { purpose: 'start' });
  });
}
