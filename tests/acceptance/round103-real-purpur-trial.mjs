// R103 optional REAL candidate trial harness: Paper 1.21.4 -> Purpur 1.21.4
// through actual MigrationService on an isolated temp instance, loopback-only
// trial port, Java21. It never confirms/publishes; temp root is removed. Binaries
// stay in .local (not copied to repo). Run only from acceptance tests.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {InstanceLocks} from '../../backend/runtime/instance-locks.js';
import {MigrationTrialAttestation} from '../../backend/runtime/migration-trial-attestation.js';
import {createMigrationTrialEvidenceBroker} from '../../backend/runtime/migration-trial-evidence-broker.js';
import {verifyExistingTrialAttestation} from '../../backend/runtime/migration-trial-attestation-verifier.js';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../../backend/db/database.js';
import { InstanceRepository, JavaBindingRepository, RuntimeRepository, AuditRepository } from '../../backend/db/repositories.js';
import {MigrationRuntimeBinding} from '../../backend/runtime/migration-runtime-binding.js';
import { EventBus } from '../../backend/server/events.js';
import { MigrationService } from '../../backend/runtime/migration-service.js';
import { isPortAvailable } from '../../backend/runtime/isolation.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MIGRATIONS = path.join(ROOT, 'backend/db/migrations');
const PAPER = path.join(ROOT, '.local/acceptance/artifacts/paper-1.21.4-232/server.jar');
const VANILLA = path.join(ROOT, '.local/acceptance/artifacts/vanilla-1.21.4/server.jar');
const VANILLA_SHA = '1066970b09e9c671844572291c4a871cc1ac2b85838bf7004fa0e778e10f1358';
const PURPUR = path.join(ROOT, '.local/r88-purpur-1.21.4/cache/5d5e7fbac52581f468768260a6ca3fa5879dcb7839ecf2bfbba342a1c639793d/blob');
const JAVA = path.join(ROOT, '.local/managed-jdks/temurin-21/Contents/Home/bin/java');
const EVIDENCE = path.join(ROOT, '.local/acceptance/round103-real-purpur-trial.json');
const SANITIZED_EVIDENCE = path.join(ROOT, 'tests/acceptance/evidence/round103-real-purpur-trial.json');
const ATTESTED_EVIDENCE=path.join(ROOT,'tests/acceptance/evidence/round104-real-purpur-attestation.json');
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => createHash('sha256').update(x).digest('hex');
function fileSha(p) { return SHA(fs.readFileSync(p)); }
// Paperclip must still patch and launch the real candidate. Missing caches
// keep its normal download path. Never use a supplied file with the wrong hash.
export function stageVanillaCache(candidateDir, source = VANILLA) {
  if (!fs.existsSync(source)) return false;
  const bytes = fs.readFileSync(source);
  if (SHA(bytes) !== VANILLA_SHA) throw new Error('R103 Vanilla 1.21.4 SHA-256 mismatch');
  const cache = path.join(candidateDir, 'cache');
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, 'mojang_1.21.4.jar'), bytes, { flag: 'wx' });
  return true;
}
function cleanupDir(dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
function writeProps(root) {
  const lines = ['server-ip=127.0.0.1', 'online-mode=false', 'level-name=world', 'level-type=flat', 'spawn-protection=0', 'max-players=1', 'view-distance=4', 'simulation-distance=4', 'enable-command-block=false', 'enable-rcon=false'];
  fs.writeFileSync(path.join(root, 'server.properties'), `${lines.join('\n')}\n`);
}
function parseTrial(m) {
  try { return JSON.parse(String(m.trialEvidence ?? '').split('\n---\n')[0]); } catch { return null; }
}
export function round103Available() { return fs.existsSync(PAPER) && fs.existsSync(PURPUR) && fs.existsSync(JAVA); }
export async function runRound103RealPurpurTrial({attest=false}={}) {
  if (!round103Available()) return { status: 'skipped', reason: 'missing .local Paper/Purpur/Java21 cache' };
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r103-purpur-')));
  const dataDir = path.join(base, 'data'); const instanceId = U(1); const midRoot = path.join(base, 'instances', instanceId);
  fs.mkdirSync(instanceId ? dataDir : dataDir, { recursive: true }); fs.mkdirSync(path.join(midRoot, 'server'), { recursive: true }); fs.mkdirSync(path.join(midRoot, 'world'), { recursive: true });
  fs.copyFileSync(PAPER, path.join(midRoot, 'server', 'server.jar')); fs.chmodSync(path.join(midRoot, 'server', 'server.jar'), 0o444);
  writeProps(midRoot); fs.writeFileSync(path.join(midRoot, 'eula.txt'), 'eula=true\n');
  const db = openDatabase(path.join(dataDir, 'mc001.sqlite'), MIGRATIONS);
  const instances = new InstanceRepository(db); const bindings = new JavaBindingRepository(db); const audit = new AuditRepository(db); const bus = new EventBus({ bufferSize: 200 });
  const now = Date.now(); const oldReceiptId = U(20); const bindingId = U(21); const runtimeId = U(22);
  db.prepare('INSERT INTO runtime_java (id,kind,vendor,version_text,major,arch,abs_path,real_path,sha256,state,pinned_by_user,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(runtimeId, 'managed', 'Eclipse Adoptium', '21.0.13', 21, 'arm64', JAVA, JAVA, SHA('java21'), 'active', 1, now, now);
  db.prepare(`INSERT INTO instance (id,name,mc_version,core,core_version,root_dir,state,java_binding_id,server_port,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(instanceId, 'r103-isolated', '1.21.4', 'paper', '1.21.4-232', midRoot, 'stopped', bindingId, 25580, now, now);
  bindings.insert({ id: bindingId, instanceId, runtimeId, resolvedAbsPath: JAVA, resolvedVendor: 'Eclipse Adoptium', resolvedVersion: '21.0.13', resolvedArch: 'arm64', resolvedAtMs: now, activatedAtMs: now, checksum: SHA('java21'), launchPlanJson: '[]' });
  db.prepare(`INSERT INTO instance_core_receipt (id,instance_id,receipt_version,provider,instance_core,game_version,artifact_sha256,artifact_size,artifact_path_relative,artifact_source_url,installer_version,status,migration_id,created_at_ms,superseded_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(oldReceiptId, instanceId, 1, 'paper', 'paper', '1.21.4', fileSha(PAPER), fs.statSync(PAPER).size, 'server/server.jar', 'https://fill-data.papermc.io/v1/objects/paper/server.jar', 'r103-fixture', 'active', null, now);
  const purpurSha = fileSha(PURPUR); const cacheDir = path.join(dataDir, 'cache', 'artifacts'); fs.mkdirSync(cacheDir, { recursive: true }); const cachePath = path.join(cacheDir, purpurSha); fs.copyFileSync(PURPUR, cachePath); fs.chmodSync(cachePath, 0o444);
  const locks=new InstanceLocks({db,leaseMs:180000});
  const svc = new MigrationService({ db, instances, bindings, audit, bus, dataDir,locks });
  let held=null,attestation=null,negativeChecks=null;
  const operationId=U(23);
  let migration = null; let result = null; let error = null; let port = null; let listenerClosed = null; let trial = null; const startedAt = Date.now();
  try {
    migration = svc.begin(instanceId, { targetMcVersion: '1.21.4', targetCore: 'purpur', targetCoreVersion: '1.21.4-2416', targetArtifactSha256: purpurSha, targetArtifactSource: 'purpur', artifactCachePath: cachePath }, { actor: 'r103-real-trial' });
    fs.writeFileSync(path.join(migration.candidateDir, 'eula.txt'), 'eula=true\n');
    stageVanillaCache(migration.candidateDir);
    const input={eulaAccepted:true,trustJar:true,holdMs:3000,readyTimeoutMs:120000};
    if(attest){
      held=await locks.acquire(instanceId,{purpose:'core-write',operationId});
      const javaSha=fileSha(JAVA);
      db.prepare('UPDATE runtime_java SET sha256=?,verified_at_ms=? WHERE id=?').run(javaSha,now,runtimeId);
      db.prepare('UPDATE instance_java_binding SET checksum=? WHERE id=?').run(javaSha,bindingId);
      const artifactSize=fs.statSync(PURPUR).size;
      db.prepare(`INSERT INTO instance_migration_txn (migration_id,phase,provider,target_core,target_version,artifact_sha256,artifact_size,artifact_source_url,candidate_jar_sha256,old_receipt_id,operation_id,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(migration.id,'candidate_ready','purpur','purpur','1.21.4',purpurSha,artifactSize,'https://api.purpurmc.org/v2/purpur/1.21.4/2416/download',purpurSha,oldReceiptId,operationId,now,now);
      new MigrationRuntimeBinding({db,instances,bindings,runtimes:new RuntimeRepository(db),locks}).bind({migrationId:migration.id,lockToken:held.ownerToken});
      const broker=createMigrationTrialEvidenceBroker({migrationService:svc});
      const rejects=async(fn)=>{try{await fn();return false;}catch{return true;}};
      const before=await rejects(()=>broker.captureTrialEvidence({migrationId:migration.id}));
      const done=await svc.trialWithEvidence({instanceId,migrationId:migration.id,lockToken:held.ownerToken,input});
      trial=done.migration;
      const handle=await broker.captureTrialEvidence({migrationId:migration.id});
      if(handle.evidenceId!==done.evidenceId)throw new Error('trial evidence invocation mismatch');
      const recorder=new MigrationTrialAttestation({db,locks,resolveTrialEvidence:broker.resolve});
      await recorder.record({migrationId:migration.id,evidenceId:handle.evidenceId,lockToken:held.ownerToken});
      const replay=await rejects(()=>recorder.record({migrationId:migration.id,evidenceId:handle.evidenceId,lockToken:held.ownerToken}));
      const doubleCapture=await rejects(()=>broker.captureTrialEvidence({migrationId:migration.id}));
      attestation=verifyExistingTrialAttestation({db,migrationId:migration.id,expected:{artifactSha256:purpurSha,artifactSize,instanceId,operationId,runtimeId}});
      negativeChecks={before,replay,doubleCapture};
    }else{
      trial=await svc.trial(instanceId,migration.id,input,{actor:'r103-real-trial'});
    }
    port = trial.trialPort ?? trial.port ?? null;
    const parsed = parseTrial(trial);
    listenerClosed = port === null ? null : await isPortAvailable(port);
    result = { status: trial.trialState, quality: trial.trialQuality, reason: parsed?.reason ?? null, pid: parsed?.pid ?? null, port, listenerClosed, javaMajor: 21 };
  } catch (e) {
    error = { code: e?.code ?? null, message: String(e?.message ?? e).slice(0, 500) };
  }
  const evidence = Object.freeze({
    schema: 'mc001.round103-real-purpur-trial/1', at: new Date().toISOString(), durationMs: Date.now() - startedAt,
    authorizedIsolated: true, noProductPublish: true, noConfirm: true, realGame: true, loopbackOnly: true, port: result?.port ?? port,
    paper: { path: '.local/acceptance/artifacts/paper-1.21.4-232/server.jar', sha256: fileSha(PAPER) },
    purpur: { path: '.local/r88-purpur-1.21.4/cache/5d5e7fbac52581f468768260a6ca3fa5879dcb7839ecf2bfbba342a1c639793d/blob', sha256: purpurSha },
    java: { path: '.local/managed-jdks/temurin-21/Contents/Home/bin/java', major: 21 },
    migration: migration ? { id: migration.id, from: { core: 'paper', version: '1.21.4' }, to: { core: 'purpur', version: '1.21.4' }, state: trial?.state ?? migration.state, trialState: trial?.trialState ?? null, trialQuality: trial?.trialQuality ?? null } : null,
    result, error, listenerClosed, tempCleanup: 'removed',attestation,negativeChecks,
  });
  const sanitized = Object.freeze({
    schema: evidence.schema, at: evidence.at, durationMs: evidence.durationMs, authorizedIsolated: true, noProductPublish: true, noConfirm: true, realGame: true, loopbackOnly: true, port: evidence.port,
    paper: { name: 'paper-1.21.4-232', sha256: evidence.paper.sha256 },
    purpur: { name: 'purpur-1.21.4-2416', sha256: evidence.purpur.sha256 },
    java: { vendor: 'Temurin', version: '21.0.13', major: 21 },
    migration: evidence.migration ? { from: evidence.migration.from, to: evidence.migration.to, state: evidence.migration.state, trialState: evidence.migration.trialState, trialQuality: evidence.migration.trialQuality } : null,
    result: evidence.result ? { status: evidence.result.status, quality: evidence.result.quality, reason: evidence.result.reason, port: evidence.result.port, listenerClosed: evidence.result.listenerClosed, javaMajor: evidence.result.javaMajor } : null,
    error: evidence.error ? {code:evidence.error.code} : null, listenerClosed: evidence.listenerClosed, tempCleanup: evidence.tempCleanup,
    attestationCreated: attestation!==null, nominalProofCreated: false,
    ...(attestation?{readinessEvidenceSha256:attestation.evidenceSha256,txnPhase:attestation.txnPhase,negativeChecks}:{}),
    note: attest?'R104 internal live observer and recorder; not a forward publication capability':'MigrationService.trial actual game trial only',
  });
  try { fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true }); fs.writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`); } catch { /* evidence best effort */ }
  if(!error&&result?.quality==='mc-ready'&&listenerClosed===true){
    const proofFile=attest?ATTESTED_EVIDENCE:SANITIZED_EVIDENCE;
    fs.mkdirSync(path.dirname(proofFile),{recursive:true});fs.writeFileSync(proofFile,`${JSON.stringify(sanitized,null,2)}\n`);
  }
  if(held)await held.release();
  try { db.close(); } catch { /* ignore */ }
  cleanupDir(base);
  return evidence;
}
