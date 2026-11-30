import fs from 'node:fs';
import path from 'node:path';

function rootFacts(st) {
  return { dev: st.dev, ino: st.ino, mode: st.mode, ctimeMs: st.ctimeMs };
}

export function captureGenerationCleanStop(rootDir, requestedAtMs) {
  const root = fs.lstatSync(rootDir);
  const logPath = path.join(rootDir, 'logs', 'console.log');
  const log = fs.lstatSync(logPath);
  const recordedAtMs = Date.now();
  if (!root.isDirectory() || fs.realpathSync(rootDir) !== rootDir || !log.isFile() || log.nlink !== 1
      || fs.realpathSync(logPath) !== logPath || log.dev !== root.dev || root.ctimeMs > log.ctimeMs
      || log.ctimeMs < requestedAtMs || log.ctimeMs >= recordedAtMs + 1) return null;
  return { rootJson: JSON.stringify(rootFacts(root)), cutoffMs: log.ctimeMs, recordedAtMs };
}

export function recordCleanStop(db, instanceId, { runId, pid, startToken }, proof) {
  db.prepare(`INSERT INTO instance_generation_clean_stop (instance_id,run_id,pid,start_token,root_json,cutoff_ms,recorded_at_ms)
    SELECT g.instance_id,g.run_id,g.pid,g.start_token,?,?,?
    FROM instance_generation_launch g JOIN instance i ON i.id=g.instance_id
    WHERE g.instance_id=? AND g.run_id=? AND g.pid=? AND g.start_token=? AND g.state='restartable'
      AND g.ready=1 AND g.stable=1 AND i.state='stopped'
    ON CONFLICT(instance_id) DO UPDATE SET run_id=excluded.run_id,pid=excluded.pid,start_token=excluded.start_token,
      root_json=excluded.root_json,cutoff_ms=excluded.cutoff_ms,recorded_at_ms=excluded.recorded_at_ms`)
    .run(proof.rootJson, proof.cutoffMs, proof.recordedAtMs, instanceId, runId, pid, startToken);
}

export function readGenerationCleanStop(db, instanceId, migrationId) {
  return db.prepare(`SELECT s.* FROM instance_generation_clean_stop s
    JOIN instance_generation_launch g ON g.instance_id=s.instance_id AND g.run_id=s.run_id
      AND g.pid=s.pid AND g.start_token=s.start_token
    JOIN instance_start_attempt a ON a.id=g.attempt_id AND a.instance_id=g.instance_id
      AND a.migration_id=g.migration_id AND a.state='claimed'
    JOIN instance_migration_first_launch_config_evidence e ON e.migration_id=g.migration_id AND e.instance_id=g.instance_id
      AND e.payload_sha256=a.config_evidence_sha256
    WHERE s.instance_id=? AND g.migration_id=? AND g.state='restartable' AND g.ready=1 AND g.stable=1`)
    .get(instanceId, migrationId);
}

export function matchesStoppedGenerationTree(proof, baseline) {
  const root = fs.lstatSync(baseline.rootRealpath);
  return root.isDirectory() && fs.realpathSync(baseline.rootRealpath) === baseline.rootRealpath
    && JSON.stringify(rootFacts(root)) === proof.root_json
    && Number.isFinite(proof.cutoff_ms) && proof.cutoff_ms < Date.now() + 1
    && baseline.entries.every(entry => entry.ctimeMs <= proof.cutoff_ms);
}
