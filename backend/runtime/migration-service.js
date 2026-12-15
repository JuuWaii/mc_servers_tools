// Candidate version/core migration transaction (R11): copy -> compatibility
// check -> explicit switch with a backup for rollback. Never touches a running
// instance; the original data is kept until the user rolls back or deletes it.
import { execFileSync, spawnSync } from 'node:child_process';
import { spawnOwnedTask } from './owned-task-processes.js';
import { stopTimeout } from './stop-attempt.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { uuidv7 } from '../core/ids.js';
import { ERRORS } from '../core/errors.js';
import { requiredJavaMajor } from './java-service.js';
import { assertNativeJavaBinding, buildJavaEnv } from './java.js';
import { isPortAvailable } from './isolation.js';
import { collectGenerationTreeBaseline } from './generation-tree-baseline.js';

const COPY_DIRS = ['world', 'config', 'plugins', 'mods', 'libraries'];
const SWAP_DIRS = ['server', 'world', 'config', 'plugins', 'mods', 'libraries'];
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
function hashStableFile(file, maxBytes = 32 * 1024 * 1024) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const pre = fs.fstatSync(fd);
    if (!pre.isFile() || pre.nlink !== 1 || pre.size <= 0 || pre.size > maxBytes) throw ERRORS.CONFLICT('candidate/Java 文件不安全', { code: 'TRIAL_FILE_UNSAFE' });
    const h = crypto.createHash('sha256'); const buf = Buffer.allocUnsafe(1 << 20); let pos = 0;
    while (pos < pre.size) { const n = fs.readSync(fd, buf, 0, Math.min(buf.length, pre.size - pos), pos); if (n <= 0) throw ERRORS.CONFLICT('file EOF', { code: 'TRIAL_FILE_CHANGED' }); h.update(buf.subarray(0, n)); pos += n; }
    const post = fs.fstatSync(fd);
    if (post.dev !== pre.dev || post.ino !== pre.ino || post.size !== pre.size || post.mtimeMs !== pre.mtimeMs) throw ERRORS.CONFLICT('file changed', { code: 'TRIAL_FILE_CHANGED' });
    return { sha256: h.digest('hex'), size: pre.size, dev: pre.dev, ino: pre.ino };
  } finally { fs.closeSync(fd); }
}

// Generate a clean scratch configuration rather than inheriting Java .properties
// escapes, continuation lines, or active management credentials. These settings
// apply to a cooperating server; this is not a network sandbox for its code.
export function classifyMigrationTrialStdout(window) {
  if(/(?:^|\n)(?:\u001b\[[0-9;]*m)*\[(?:(?:\d{2}:\d{2}:\d{2}) INFO|Server thread\/INFO)\]: Done \([0-9.]+s\)! For help, type "help"(?:\u001b\[[0-9;]*m)*\r?\n/.test(window)) return 'mc-ready';
  return /(?:^|\n)READY\r?\n/.test(window)?'process-ready':null;
}

export function buildMigrationTrialProperties(port) {
  if(!Number.isInteger(port)||port<40000||port>=40100)throw ERRORS.BAD_REQUEST('试运行端口不在隔离范围');
  return ['server-ip=127.0.0.1',`server-port=${port}`,'level-name=world','level-type=flat',
    'online-mode=false','enable-rcon=false','enable-query=false','enable-jmx-monitoring=false',
    'enable-command-block=false','max-players=1','view-distance=4','simulation-distance=4',''].join('\n');
}

export class MigrationService {
  #trialEvidence = new Map();
  #trialEvidenceByMigration = new Map();
  #trialEvidenceCaptureToken = null;

  constructor({ db, instances, bindings, audit, bus, dataDir, locks = null, legacyDirectoryConfirm = true }) {
    this.db = db;
    this.instances = instances;
    this.bindings = bindings;
    this.audit = audit;
    this.bus = bus;
    this.dataDir = dataDir;
    this.locks = locks;
    this.legacyDirectoryConfirm = legacyDirectoryConfirm;
  }

  list(instanceId) {
    return this.db
      .prepare('SELECT * FROM instance_migration WHERE instance_id = ? ORDER BY created_at_ms DESC')
      .all(instanceId)
      .map(mapRow);
  }

  begin(instanceId, input, { actor = 'local-shell', requestId = null } = {}) {
    if (!this.legacyDirectoryConfirm) {
      throw ERRORS.CONFLICT('请通过受管迁移发布入口选择官方目标构建', { code: 'MANAGED_GENERATION_PUBLICATION_REQUIRED' });
    }
    const instance = this.instances.get(instanceId);
    if (!instance) throw ERRORS.INSTANCE_NOT_FOUND();
    if (!['stopped', 'crashed'].includes(instance.state)) throw ERRORS.CONFLICT('实例必须停止后才能准备迁移候选');
    const targetMcVersion = String(input.targetMcVersion ?? '').trim();
    const targetCore = String(input.targetCore ?? instance.core).toLowerCase();
    if (!/^\d+\.\d+(\.\d+)?$/.test(targetMcVersion)) throw ERRORS.BAD_REQUEST('targetMcVersion 需形如 1.21.4');
    if (!['vanilla', 'paper', 'purpur', 'folia', 'fabric', 'forge', 'neoforge'].includes(targetCore)) {
      throw ERRORS.INSTANCE_CORE_UNSUPPORTED(targetCore);
    }
    if (targetMcVersion === instance.mcVersion && targetCore === instance.core) {
      throw ERRORS.CONFLICT('目标版本/核心与当前相同');
    }
    const artifactSha = String(input.targetArtifactSha256 ?? '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(artifactSha)) {
      throw ERRORS.CONFLICT('prepare 需要 targetArtifactSha256：候选必须绑定目标核心/版本 artifact，不能用同一 server.jar 冒充');
    }
    const binding = this.bindings.activeForInstance(instanceId);
    if (!binding) throw ERRORS.JAVA_BINDING_REQUIRED();
    const required = requiredJavaMajor(targetMcVersion);
    const compatibility = {
      requiredJavaMajor: required,
      boundJavaMajor: Number.parseInt(binding.resolvedVersion.split('.')[0], 10),
      ok: required === null ? null : Number.parseInt(binding.resolvedVersion.split('.')[0], 10) === required,
    };
    if (compatibility.ok === false) throw ERRORS.JAVA_VERSION_MAJOR_MISMATCH(required, compatibility.boundJavaMajor);

    const mid = uuidv7();
    const base = path.join(instance.rootDir, '.migration', mid);
    const candidateDir = path.join(base, 'candidate');
    fs.mkdirSync(candidateDir, { recursive: true, mode: 0o700 });
    // Cross-core migrations must not silently carry incompatible plugins/mods/
    // libraries into the candidate. Only the same core keeps them.
    const copyDirs = targetCore === instance.core
      ? COPY_DIRS
      : COPY_DIRS.filter((d) => !['plugins', 'mods', 'libraries'].includes(d));
    compatibility.skippedDirs = COPY_DIRS.filter((d) => !copyDirs.includes(d));
    // Copy the server directory without its old jar: the candidate jar MUST be
    // the declared target artifact, never a copy of the current server.jar.
    fs.mkdirSync(path.join(candidateDir, 'server'), { recursive: true, mode: 0o700 });
    const serverSrc = path.join(instance.rootDir, 'server');
    if (fs.existsSync(serverSrc)) {
      fs.cpSync(serverSrc, path.join(candidateDir, 'server'), {
        recursive: true,
        filter: (src) => path.basename(src) !== 'server.jar',
      });
    }
    let artifactInfo = { sha256: artifactSha, source: input.targetArtifactSource ?? null, jarPath: 'server/server.jar' };
    if (input.artifactCachePath) {
      const cacheRoot = path.join(this.dataDir, 'cache', 'artifacts');
      let realCacheRoot = path.resolve(cacheRoot);
      try {
        realCacheRoot = fs.realpathSync(cacheRoot);
      } catch {
        /* cache root may not exist yet */
      }
      const cachePath = fs.realpathSync(String(input.artifactCachePath));
      if (!(cachePath === realCacheRoot || cachePath.startsWith(`${realCacheRoot}${path.sep}`))) {
        throw ERRORS.PATH_ESCAPE({ reason: 'artifactCachePath 必须位于项目 artifacts 缓存' });
      }
      const actual = sha256Sync(cachePath);
      if (actual !== artifactSha) throw ERRORS.RUNTIME_SHA_MISMATCH(artifactSha, actual);
      fs.mkdirSync(path.join(candidateDir, 'server'), { recursive: true, mode: 0o700 });
      fs.copyFileSync(cachePath, path.join(candidateDir, 'server', 'server.jar'));
      fs.chmodSync(path.join(candidateDir, 'server', 'server.jar'), 0o444);
      artifactInfo.cachePath = cachePath;
      artifactInfo.size = fs.statSync(cachePath).size;
    }
    let fileCount = 0;
    for (const dir of copyDirs) {
      const src = path.join(instance.rootDir, dir);
      if (!fs.existsSync(src)) continue;
      fs.cpSync(src, path.join(candidateDir, dir), { recursive: true, errorOnExist: false });
      fileCount += countFiles(path.join(candidateDir, dir));
    }
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO instance_migration (id, instance_id, from_mc_version, from_core, from_core_version,
        to_mc_version, to_core, to_core_version, state, candidate_dir, backup_dir, compatibility_json,
        created_at_ms, updated_at_ms, artifact_json, trial_state) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `)
      .run(mid, instanceId, instance.mcVersion, instance.core, instance.coreVersion, targetMcVersion, targetCore,
        input.targetCoreVersion ?? null, 'prepared', candidateDir, null, JSON.stringify(compatibility), now, now,
        JSON.stringify(artifactInfo), 'pending');
    this.audit.append({ instanceId, actor, action: 'instance.migration.begin', detail: { migrationId: mid, targetMcVersion, targetCore, skippedDirs: compatibility.skippedDirs ?? [] }, requestId });
    this.bus.publish('migration.prepared', { instanceId, migrationId: mid, targetMcVersion, targetCore }, { instanceId });
    return this.get(mid);
  }

  get(mid) {
    const row = this.db.prepare('SELECT * FROM instance_migration WHERE id = ?').get(mid);
    if (!row) throw ERRORS.NOT_FOUND('迁移不存在');
    return mapRow(row);
  }

  /**
   * Trial-run the candidate. Requires explicit EULA consent + JAR trust; without
   * EULA the migration stays blocked (no fake success). EULA for a real MC jar
   * remains the user's decision.
   */
  async trial(instanceId, mid, input = {}, context = {}) {
    const migration = this.requirePrepared(instanceId, mid);
    const managedStaging = path.resolve(this.dataDir, 'generation-staging') + path.sep;
    if (path.resolve(migration.candidateDir).startsWith(managedStaging)) {
      throw ERRORS.CONFLICT('受管候选需要同租约试运行', { code: 'MANAGED_GENERATION_PUBLICATION_REQUIRED' });
    }
    if(this.#trialEvidenceCaptureToken?.migrationId===mid)throw ERRORS.CONFLICT('迁移已有受管候选试运行');
    return this.#runTrial(instanceId,mid,input,context);
  }

  async #runTrial(instanceId, mid, input = {}, { actor = 'local-shell', requestId = null } = {}, capture = null) {
    const { reserveTrialPort } = await import('./migration-trial-port.js');
    const migration = this.requirePrepared(instanceId, mid);
    const instance = this.instances.get(instanceId);
    if (!['stopped', 'crashed'].includes(instance.state)) throw ERRORS.CONFLICT('实例必须停止后才能试运行候选');
    if (input.eulaAccepted !== true) {
      this.#setTrial(mid, 'blocked', 'eula-not-accepted');
      throw ERRORS.EULA_REQUIRED();
    }
    if (input.trustJar !== true) {
      this.#setTrial(mid, 'blocked', 'jar-not-trusted');
      throw ERRORS.JAR_TRUST_REQUIRED();
    }
    const artifact = migration.artifact;
    const jar = path.join(migration.candidateDir, 'server', 'server.jar');
    if (!fs.existsSync(jar)) {
      this.#setTrial(mid, 'blocked', 'target-artifact-missing');
      throw ERRORS.JAR_NOT_FOUND({ expected: 'server/server.jar in candidate' });
    }
    const actual = sha256Sync(jar);
    if (actual !== artifact.sha256) {
      this.#setTrial(mid, 'failed', `artifact-sha-mismatch:${actual}`);
      throw ERRORS.RUNTIME_SHA_MISMATCH(artifact.sha256, actual);
    }
    const binding = this.bindings.activeForInstance(instanceId);
    if (!binding) throw ERRORS.JAVA_BINDING_REQUIRED();

    assertNativeJavaBinding(binding);
    const lease = await reserveTrialPort();
    try {
      return await this.#runReservedTrial({ instanceId, mid, input, actor, requestId, migration, binding, jar, lease, capture });
    } finally {
      await lease.release();
    }
  }

  async #runReservedTrial({ instanceId, mid, input, actor, requestId, migration, binding, jar, lease, capture }) {
    const { port } = lease;
    const candidateProps = path.join(migration.candidateDir, 'server.properties');
    const propsFd=fs.openSync(candidateProps,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK,0o600);
    try{
      const st=fs.fstatSync(propsFd);
      if(!st.isFile()||st.nlink!==1)throw ERRORS.CONFLICT('候选试运行配置不是独立普通文件');
      fs.fchmodSync(propsFd,0o600);fs.ftruncateSync(propsFd);fs.writeFileSync(propsFd,buildMigrationTrialProperties(port));
    }finally{fs.closeSync(propsFd);}

    const child = spawnOwnedTask('migration-trial', binding.resolvedAbsPath, ['-jar', jar, 'nogui'], {
      cwd: migration.candidateDir,
      env: buildJavaEnv(process.env, { instanceRoot: migration.candidateDir }),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: false,
    });
    lease.track(child);
    const pid = child.pid;
    const startText = readStartText(pid);
    const startedAt = Date.now();
    child.stdin.on('error',()=>{}); // process can exit between ready and the stop write
    this.db
      .prepare('UPDATE instance_migration SET trial_state=?, trial_quality=NULL, trial_pid=?, trial_port=?, trial_start_text=?, trial_started_at_ms=?, updated_at_ms=? WHERE id=?')
      .run('running', pid, port, startText, startedAt, startedAt, mid);

    const holdMs = Number(input.holdMs ?? input.timeoutMs) || 2000;
    const readyTimeoutMs = Number(input.readyTimeoutMs) || 30000;
    const outcome = await new Promise((resolve) => {
      let out = '';
      let readyAt = null;
      let readyKind = null;
      let mcReady = false;
      let settled = false;
      const finish = (ok, reason) => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        clearTimeout(holdTimer);
        resolve({ ok, reason, out, readyAt, readyKind });
      };
      const readyTimer = setTimeout(() => finish(false, 'ready-timeout'), readyTimeoutMs);
      let holdTimer = null;
      let stdoutWindow='';
      child.stdout.on('data',(chunk)=>{
        const text=chunk.toString('utf8');
        out=(out+text).slice(-8192);
        stdoutWindow=(stdoutWindow+text).slice(-8192);
        const kind=classifyMigrationTrialStdout(stdoutWindow);
        if (!readyAt && kind) {
          readyAt=Date.now();readyKind=kind;mcReady=kind==='mc-ready';
          clearTimeout(readyTimer);
          holdTimer=setTimeout(()=>finish(true,mcReady?'mc-ready+hold':'process-ready+hold'),holdMs);
        }
      });
      child.stderr.on('data',(chunk)=>{out=(out+chunk.toString('utf8')).slice(-8192);});
      child.once('error', () => finish(false, 'spawn-error'));
      child.once('exit', () => finish(false, readyAt === null ? 'exit-before-ready' : 'exit-during-hold'));
    });

    // Stop only our own child (identity check on the recorded start time).
    const stopAt = performance.now();
    let delivered = false;
    let forced = false;
    if (!child.killed && !hasExited(child)) {
      try { child.stdin.write('stop\n', error => { delivered = !error; }); } catch { /* not delivered */ }
      // A ready server may still need to save and convert the candidate world.
      // Give it the normal graceful stop window, without extending startup or
      // retrying a failed trial. Any escalation disqualifies even a zero exit.
      const gracefulMs = outcome.ok && outcome.readyKind === 'mc-ready' ? stopTimeout() : 3000;
      const exited = await waitExit(child, gracefulMs);
      if (!exited) {
        if (typeof startText !== 'string' || !startText) {
          this.#setTrial(mid, 'failed', 'trial-pid-identity-unavailable');
          throw ERRORS.CONFLICT('缺少 process start identity，拒绝按 pid kill', { code: 'TRIAL_PROCESS_IDENTITY_UNAVAILABLE' });
        }
        const current = readStartText(pid);
        if (current !== startText) {
          this.#setTrial(mid, 'failed', 'trial-pid-identity-mismatch');
          throw ERRORS.PROCESS_IDENTITY_MISMATCH({ expected: startText, actual: current });
        }
        forced = true;
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        if (!(await waitExit(child, 3000))) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          await waitExit(child, 3000);
        }
      }
    }
    if (!hasExited(child)) {
      this.#setTrial(mid, 'failed', 'trial-process-still-running');
      throw ERRORS.CONFLICT('试运行进程未被完全停止，拒绝标记通过');
    }

    // Don't leave a dead PID registered while hashing a potentially large world.
    this.db.prepare('UPDATE instance_migration SET trial_pid=NULL, updated_at_ms=? WHERE id=?').run(Date.now(), mid);
    const timing = { readyMs: outcome.readyAt === null ? null : outcome.readyAt - startedAt,
      stopMs: Math.round(performance.now() - stopAt), exitCode: child.exitCode, signal: child.signalCode };
    let failure = null;
    if (!outcome.ok) failure = outcome.reason;
    else if (forced || child.killed) failure = 'forced-stop';
    else if (child.signalCode !== null) failure = 'signal-exit';
    else if (child.exitCode !== 0) failure = 'nonzero-exit';
    else if (!delivered) failure = 'stop-not-delivered';
    else if (capture) {
      if (outcome.readyKind !== 'mc-ready' || !Number.isInteger(outcome.readyAt)) failure = 'not-mc-ready';
      else if (!startText) failure = 'missing-process-identity';
      else if (!(await isPortAvailable(port).catch(() => false))) failure = 'port-not-released';
      else {
        try {
          capture.pendingEvidence = await this.#captureTrialEvidence({ instanceId, migration, pid, startText, startedAt, port,
            readyAt: outcome.readyAt, readyKind: outcome.readyKind, generationNonce: capture.generationNonce });
          if (!capture.pendingEvidence) failure = 'capture-facts-invalid';
        } catch (error) {
          // Do not pass paths, candidate output or OS messages to the caller.
          failure = typeof error?.code === 'string' && error.code.startsWith('BASELINE_') ? 'generation-baseline-failed' : 'capture-failed';
        }
      }
    }
    if (capture && failure) capture.failure = { reason: failure, ...timing };
    const state = failure ? 'failed' : 'passed';
    const quality = failure ? null : outcome.readyKind;
    const reason = failure ?? outcome.reason;
    const evidence = JSON.stringify({ reason, quality, pid, port, holdMs, ...timing });
    this.#setTrial(mid, state, evidence, outcome.out.slice(-2000), quality);
    this.audit.append({ instanceId, actor, action: 'instance.migration.trial', detail: { migrationId: mid, state, reason, pid, port }, requestId });
    this.bus.publish('migration.trial', { instanceId, migrationId: mid, state, reason, pid, port }, { instanceId });
    return this.get(mid);
  }

  #trialLease(instanceId, lockToken, migrationId, operationId) {
    if (!this.locks || typeof this.locks.assertOwned !== 'function') throw ERRORS.CONFLICT('试运行证据需要 live lock provider', { code: 'TRIAL_LIVE_LEASE_REQUIRED' });
    const lock = this.db.prepare('SELECT instance_id,purpose,owner_token,operation_id FROM instance_operation_lock WHERE instance_id=?').get(instanceId);
    if (!lock || lock.owner_token !== lockToken || !['core-write', 'migration'].includes(lock.purpose)) throw ERRORS.CONFLICT('试运行 lease 不匹配', { code: 'TRIAL_LEASE_MISMATCH' });
    if (typeof operationId !== 'string' || lock.operation_id !== operationId) throw ERRORS.CONFLICT('lock operation 与 txn 不一致', { code: 'TRIAL_LOCK_OPERATION_MISMATCH' });
    const details = this.locks.assertOwned(instanceId, lockToken, { purpose: lock.purpose });
    if (!details || details.holderOperationId !== operationId || details.holderPurpose !== lock.purpose) throw ERRORS.CONFLICT('lock holder operation 与 txn 不一致', { code: 'TRIAL_LOCK_OPERATION_MISMATCH' });
    return lock;
  }
  #stableTrialFacts(instanceId, migrationId, generationNonce = null) {
    const migration = this.get(migrationId); const instance = this.instances.get(instanceId);
    if (!migration || migration.instanceId !== instanceId || !instance || instance.state!=='stopped'||instance.deletedAtMs!=null||this.db.prepare('SELECT 1 FROM instance_process WHERE instance_id=?').get(instanceId)) throw ERRORS.CONFLICT('migration/instance mismatch', { code: 'TRIAL_STATE_INVALID' });
    if (migration.state !== 'prepared') throw ERRORS.CONFLICT('migration not prepared', { code: 'TRIAL_STATE_INVALID' });
    const dataRoot = fs.realpathSync(this.dataDir);
    const beginLayout = path.join(fs.realpathSync(instance.rootDir), '.migration', migrationId, 'candidate');
    const preparedLayout = path.join(dataRoot, 'migration-staging', migrationId);
    const actualLayout = path.resolve(migration.candidateDir);
    let generation = null; let parentRoot;
    if (generationNonce !== null && generationNonce !== undefined) {
      if (typeof generationNonce !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(generationNonce)) throw ERRORS.BAD_REQUEST('generationNonce UUID 非法');
      const genLayout = path.join(dataRoot, 'generation-staging', instanceId, generationNonce);
      if (actualLayout !== genLayout) throw ERRORS.CONFLICT('candidate dir 不是 expected generation-staging tree', { code: 'TRIAL_CWD_NOT_OWNED' });
      generation = { nonce: generationNonce, path: actualLayout, layout: 'generation-staging' }; parentRoot = dataRoot;
    } else {
      if (actualLayout === path.join(dataRoot, 'generation-staging', instanceId, path.basename(actualLayout))) throw ERRORS.CONFLICT('generation-staging tree 需要 expected generationNonce', { code: 'TRIAL_GENERATION_NONCE_REQUIRED' });
      if (actualLayout !== beginLayout && actualLayout !== preparedLayout) throw ERRORS.CONFLICT('candidate dir not canonical manager layout', { code: 'TRIAL_CWD_NOT_OWNED' });
      parentRoot = actualLayout === beginLayout ? fs.realpathSync(instance.rootDir) : dataRoot;
    }
    if (!actualLayout.startsWith(`${parentRoot}${path.sep}`)) throw ERRORS.CONFLICT('candidate dir escaped', { code: 'TRIAL_CWD_NOT_OWNED' });
    const dirSt = fs.lstatSync(actualLayout); if (!dirSt.isDirectory() || dirSt.isSymbolicLink() || fs.realpathSync(actualLayout) !== actualLayout) throw ERRORS.CONFLICT('candidate dir unsafe', { code: 'TRIAL_CWD_NOT_OWNED' });
    const jar = hashStableFile(path.join(actualLayout, 'server', 'server.jar'),256*1024*1024);
    const txn = this.db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id=?').get(migrationId);
    if (!txn || txn.phase !== 'candidate_ready' || !txn.operation_id || !txn.java_runtime_id || !txn.java_snapshot_json) throw ERRORS.CONFLICT('trial txn not candidate_ready/runtime-bound', { code: 'TRIAL_STATE_INVALID' });
    const binding = this.bindings.activeForInstance(instanceId); if (!binding) throw ERRORS.CONFLICT('Java binding missing', { code: 'JAVA_BINDING_REQUIRED' });
    const java = hashStableFile(binding.resolvedAbsPath);
    let snapshot; try { snapshot = JSON.parse(txn.java_snapshot_json); } catch { throw ERRORS.CONFLICT('txn Java snapshot invalid', { code: 'TRIAL_STATE_INVALID' }); }
    if (!snapshot || typeof snapshot !== 'object' || snapshot.runtimeId !== txn.java_runtime_id || snapshot.bindingId !== binding.id
      || snapshot.absPath !== binding.resolvedAbsPath || snapshot.runtimeSha256 !== java.sha256
      || snapshot.version !== binding.resolvedVersion || snapshot.vendor !== binding.resolvedVendor || snapshot.arch !== binding.resolvedArch) {
      throw ERRORS.CONFLICT('binding/snapshot/executable facts not pinned', { code: 'TRIAL_BINDING_SNAPSHOT_MISMATCH' });
    }
    return { migration, layout: actualLayout, generation, txnBefore: { operation_id: txn.operation_id, java_runtime_id: txn.java_runtime_id, java_snapshot_json: txn.java_snapshot_json, candidate_jar_sha256: txn.candidate_jar_sha256, artifact_sha256: txn.artifact_sha256, artifact_size: txn.artifact_size }, dir: { dev: dirSt.dev, ino: dirSt.ino }, jar, java,
      binding: { id: binding.id, runtimeId: binding.runtimeId, resolvedAbsPath: binding.resolvedAbsPath, resolvedVendor: binding.resolvedVendor, resolvedVersion: binding.resolvedVersion, resolvedArch: binding.resolvedArch, checksum: binding.checksum } };
  }

  /** Private trusted invocation: holds original lease across trial; returns this invocation's evidenceId. */
  async trialWithEvidence({ instanceId, migrationId, lockToken, generationNonce = null, input = {} } = {}) {
    if (typeof instanceId !== 'string' || typeof migrationId !== 'string' || typeof lockToken !== 'string') throw ERRORS.BAD_REQUEST('instance/migration/lockToken 必填');
    if (this.#trialEvidenceCaptureToken !== null) throw ERRORS.CONFLICT('同一 service 已有 trial evidence invocation 进行中', { code: 'TRIAL_EVIDENCE_INVOCATION_BUSY' });
    const before = this.#stableTrialFacts(instanceId, migrationId, generationNonce);
    this.#trialLease(instanceId, lockToken, migrationId, before.txnBefore.operation_id);
    this.#trialEvidenceByMigration.delete(migrationId);
    const capture = { migrationId, generationNonce, pendingEvidence: null, failure: null };
    this.#trialEvidenceCaptureToken = capture;
    try {
      const migration = await this.#runTrial(instanceId, migrationId, input, { actor: 'r104-trial-evidence' }, capture);
      this.#trialLease(instanceId, lockToken, migrationId, before.txnBefore.operation_id);
      const after = this.#stableTrialFacts(instanceId, migrationId, generationNonce);
      if (JSON.stringify(before.txnBefore) !== JSON.stringify(after.txnBefore) || JSON.stringify(before.dir) !== JSON.stringify(after.dir)
        || before.jar.sha256 !== after.jar.sha256 || before.jar.size !== after.jar.size || before.java.sha256 !== after.java.sha256
        || JSON.stringify(before.binding) !== JSON.stringify(after.binding) || JSON.stringify(before.generation) !== JSON.stringify(after.generation)) throw ERRORS.CONFLICT('trial stable facts changed', { code: 'TRIAL_FACTS_CHANGED' });
      const evidence = capture.pendingEvidence;
      if (!evidence) {
        const details = { code: 'TRIAL_EVIDENCE_NOT_CAPTURED', ...capture.failure };
        const exit = details.signal ?? details.exitCode ?? '未知';
        throw ERRORS.CONFLICT('未取得试运行成功证据（' + details.reason + '，停服等待 ' + details.stopMs + ' ms，退出 ' + exit + '）', details);
      }
      // Commit evidence atomically only after all postchecks passed.
      this.#trialEvidence.set(evidence.evidenceId, evidence);
      this.#trialEvidenceByMigration.set(migrationId, evidence);
      while (this.#trialEvidence.size > 8) this.#trialEvidence.delete(this.#trialEvidence.keys().next().value);
      while (this.#trialEvidenceByMigration.size > 8) this.#trialEvidenceByMigration.delete(this.#trialEvidenceByMigration.keys().next().value);
      return { status: 'trial_evidence_captured', migration, evidenceId: evidence.evidenceId };
    } finally { this.#trialEvidenceCaptureToken = null; }
  }

  async #captureTrialEvidence({ instanceId, migration, pid, startText, startedAt, port, readyAt, readyKind, generationNonce }) {
    const { summarizeManagedGenerationTree } = await import('./generation-managed-baseline-envelope.js');
    const txn = this.db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id=?').get(migration.id);
    if (!txn || txn.phase !== 'candidate_ready' || !txn.operation_id || !txn.java_runtime_id || !txn.java_snapshot_json) return null;
    const instance = this.instances.get(instanceId);
    if (!instance || instance.id !== instanceId || migration.instanceId !== instanceId || migration.id !== txn.migration_id) return null;
    const candidateJar = path.join(migration.candidateDir, 'server', 'server.jar');
    const jarSha = sha256Sync(candidateJar); const jarSize = fs.statSync(candidateJar).size;
    if (jarSha !== migration.artifact?.sha256 || jarSha !== txn.candidate_jar_sha256 || jarSha !== txn.artifact_sha256 || jarSize !== txn.artifact_size) return null;
    const snapshot = JSON.parse(txn.java_snapshot_json);
    if (!snapshot || typeof snapshot !== 'object' || typeof txn.java_runtime_id !== 'string') return null;
    if (typeof startText !== 'string' || !startText || !Number.isInteger(pid) || !Number.isInteger(readyAt)) return null;
    if (!Number.isInteger(port) || port < 40000 || port >= 40100) return null;
    let generation = null;
    if (generationNonce !== null) {
      const baseline = await collectGenerationTreeBaseline({ root: migration.candidateDir, label: 'managed-trial-generation' });
      const summary = summarizeManagedGenerationTree({ baseline });
      generation = Object.freeze({ nonce: generationNonce, contentDigest: summary.contentDigest, identityDigest: summary.identityDigest });
    }
    const evidenceId = uuidv7(); const runId = uuidv7();
    const body = {
      evidenceId, migrationId: migration.id, instanceId, operationId: txn.operation_id,
      candidate: { sha256: jarSha, fileSha256: jarSha, size: jarSize, cwdId: migration.id },
      runtime: { runtimeId: txn.java_runtime_id, version: String(snapshot.version ?? snapshot.javaVersion ?? ''), snapshot },
      process: { runId, bootId: startText, pid, startText, startedAtMs: startedAt, cwdOwned: true, cwdId: migration.id },
      port: { id: `trial-port:${port}`, port, loopback: true },
      readiness: { observedAtMs: readyAt, kind: readyKind, source: 'server-stdout', levelReady: readyKind === 'mc-ready' },
      ...(generation ? { generation } : {}),
    };
    const canonical = JSON.stringify(body); const evidenceSha256 = crypto.createHash('sha256').update(canonical).digest('hex');
    const evidence = Object.freeze({ ...body, candidate: Object.freeze(body.candidate), runtime: Object.freeze(body.runtime), process: Object.freeze(body.process), port: Object.freeze(body.port), readiness: Object.freeze(body.readiness), evidenceSha256 });
    return evidence;
  }

  /** Only evidence captured by this service's actual trial is returned. No caller DTO/readiness accepted. */
  resolveTrialEvidence(evidenceId) {
    if (typeof evidenceId !== 'string' || !evidenceId) return null;
    return this.#trialEvidence.get(evidenceId) ?? null;
  }

  /** Same-process live observer for the storage broker; no caller evidence fields. */
  readSameProcessEvidence({ migrationId } = {}) {
    if (typeof migrationId !== 'string' || !migrationId) return null;
    return this.#trialEvidenceByMigration.get(migrationId) ?? null;
  }

  getTrialEvidenceObserver() {
    return Object.freeze({
      service: this,
      readSameProcessEvidence: (input) => this.readSameProcessEvidence(input),
    });
  }

  #setTrial(mid, state, evidence, output = null, quality = null) {
    const now = Date.now();
    this.db
      .prepare('UPDATE instance_migration SET trial_state = ?, trial_quality = ?, trial_evidence = ?, trial_at_ms = ?, updated_at_ms = ? WHERE id = ?')
      .run(state, quality, output ? `${evidence}\n---\n${output}` : evidence, now, now, mid);
  }

  confirm(instanceId, mid, { actor = 'local-shell', requestId = null } = {}) {
    const migration = this.requirePrepared(instanceId, mid);
    if (!this.legacyDirectoryConfirm) {
      throw ERRORS.CONFLICT('迁移需要同租约的受管发布流程', { code: 'MANAGED_GENERATION_PUBLICATION_REQUIRED' });
    }
    if (migration.trialState !== 'passed') {
      throw ERRORS.CONFLICT(`候选未通过试运行（trial_state=${migration.trialState}），不能 confirm`);
    }
    if (migration.trialPid !== null) throw ERRORS.CONFLICT('试运行进程仍登记为运行中，不能 confirm');
    if (migration.trialQuality !== 'mc-ready' && process.env.MC001_ALLOW_FIXTURE_MIGRATION !== '1') {
      throw ERRORS.CONFLICT('试运行未达到 Minecraft ready 证据（fixture 不能用于生产 confirm；需真实目标 core adapter/版本证据）');
    }
    const instance = this.instances.get(instanceId);
    if (!['stopped', 'crashed'].includes(instance.state)) throw ERRORS.CONFLICT('实例必须停止后才能切换候选');
    const base = path.dirname(migration.candidateDir);
    const backupDir = path.join(base, 'backup');
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const swapped = [];
    try {
      for (const dir of SWAP_DIRS) {
        const current = path.join(instance.rootDir, dir);
        const candidate = path.join(migration.candidateDir, dir);
        if (fs.existsSync(current)) fs.renameSync(current, path.join(backupDir, dir));
        if (fs.existsSync(candidate)) {
          fs.renameSync(candidate, current);
          swapped.push(dir);
        }
      }
    } catch (error) {
      // Best-effort restore of anything already moved.
      for (const dir of swapped.reverse()) {
        const current = path.join(instance.rootDir, dir);
        if (fs.existsSync(current)) fs.rmSync(current, { recursive: true, force: true });
        const backup = path.join(backupDir, dir);
        if (fs.existsSync(backup)) fs.renameSync(backup, current);
      }
      throw error;
    }
    const now = Date.now();
    this.db
      .prepare("UPDATE instance_migration SET state='switched', backup_dir=?, updated_at_ms=? WHERE id=?")
      .run(backupDir, now, mid);
    this.instances.updateVersion(
      instanceId,
      { mcVersion: migration.toMcVersion, core: migration.toCore, coreVersion: migration.toCoreVersion },
      now,
    );
    this.audit.append({ instanceId, actor, action: 'instance.migration.confirm', detail: { migrationId: mid, swapped }, requestId });
    this.bus.publish('migration.switched', { instanceId, migrationId: mid, toMcVersion: migration.toMcVersion }, { instanceId });
    return this.get(mid);
  }

  rollback(instanceId, mid, { actor = 'local-shell', requestId = null } = {}) {
    const migration = this.get(mid);
    if (migration.instanceId !== instanceId) throw ERRORS.NOT_FOUND('迁移不存在');
    if (migration.state !== 'switched') throw ERRORS.CONFLICT('只有已切换的迁移可以回滚');
    const txn = this.db.prepare('SELECT commit_nonce FROM instance_migration_txn WHERE migration_id=?').get(mid);
    if (txn?.commit_nonce || !migration.backupDir) {
      throw ERRORS.CONFLICT('此迁移需要受管恢复流程', { code: 'MANAGED_GENERATION_RECOVERY_REQUIRED' });
    }
    const instance = this.instances.get(instanceId);
    if (!['stopped', 'crashed'].includes(instance.state)) throw ERRORS.CONFLICT('实例必须停止后才能回滚');
    for (const dir of SWAP_DIRS) {
      const current = path.join(instance.rootDir, dir);
      const backup = path.join(migration.backupDir, dir);
      if (fs.existsSync(backup)) {
        if (fs.existsSync(current)) fs.rmSync(current, { recursive: true, force: true });
        fs.renameSync(backup, current);
      }
    }
    const now = Date.now();
    this.db.prepare("UPDATE instance_migration SET state='rolled_back', updated_at_ms=? WHERE id=?").run(now, mid);
    this.instances.updateVersion(
      instanceId,
      {
        mcVersion: migration.fromMcVersion ?? instance.mcVersion,
        core: migration.fromCore ?? instance.core,
        coreVersion: migration.fromCoreVersion,
      },
      now,
    );
    this.audit.append({ instanceId, actor, action: 'instance.migration.rollback', detail: { migrationId: mid }, requestId });
    this.bus.publish('migration.rolled_back', { instanceId, migrationId: mid }, { instanceId });
    return this.get(mid);
  }

  requirePrepared(instanceId, mid) {
    const migration = this.get(mid);
    if (migration.instanceId !== instanceId) throw ERRORS.NOT_FOUND('迁移不存在');
    if (migration.state !== 'prepared') throw ERRORS.CONFLICT('迁移不是 prepared 状态');
    return migration;
  }
}

function countFiles(dir) {
  let n = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    n += entry.isDirectory() ? countFiles(full) : 1;
  }
  return n;
}

function mapRow(r) {
  return {
    id: r.id,
    instanceId: r.instance_id,
    fromMcVersion: r.from_mc_version,
    fromCore: r.from_core,
    fromCoreVersion: r.from_core_version,
    toMcVersion: r.to_mc_version,
    toCore: r.to_core,
    toCoreVersion: r.to_core_version,
    state: r.state,
    candidateDir: r.candidate_dir,
    backupDir: r.backup_dir,
    compatibility: r.compatibility_json ? JSON.parse(r.compatibility_json) : null,
    artifact: r.artifact_json ? JSON.parse(r.artifact_json) : null,
    trialState: r.trial_state,
    trialEvidence: r.trial_evidence,
    trialAtMs: r.trial_at_ms,
    trialPid: r.trial_pid,
    trialPort: r.trial_port,
    trialQuality: r.trial_quality,
    createdAtMs: r.created_at_ms,
    updatedAtMs: r.updated_at_ms,
  };
}

function sha256Sync(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function readStartText(pid) {
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8' }).trim() || null;
  } catch {
    return null;
  }
}

function hasExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitExit(child, timeoutMs) {
  if (hasExited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolve(false);
    }, timeoutMs);
    function onExit() {
      clearTimeout(timer);
      resolve(true);
    }
    child.once('exit', onExit);
  });
}
