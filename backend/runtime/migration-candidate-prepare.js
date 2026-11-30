// Independent producer prepare stage (task54). It only stages one pinned JAR
// from the content-addressed verified cache into a fresh owned scratch and
// writes a candidate_ready journal. It does not touch instance server/world,
// create receipts/attestations, or wire to HTTP/start/confirm.
// Provenance is resolved by an injected internal catalog service (record ID);
// caller-supplied proof objects are not accepted as authority.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { copyManagedInstanceData, ensureManagedStagingParent } from './managed-generation-candidate.js';
import { uuidv7 } from '../core/ids.js';
import { ERRORS } from '../core/errors.js';

const OWNER = 'migration-candidate-prepare/2';
const SHA_RE = /^[0-9a-f]{64}$/;
const OFFICIAL_HOSTS = {
  mojang: ['piston-data.mojang.com', 'piston-meta.mojang.com'],
  paper: ['fill-data.papermc.io', 'fill.papermc.io'],
  folia: ['fill-data.papermc.io', 'fill.papermc.io'],
  purpur: ['api.purpurmc.org', 'purpurmc.org', 'cdn.purpurmc.org'],
  fabric: ['meta.fabricmc.net', 'maven.fabricmc.net'],
  forge: ['files.minecraftforge.net', 'maven.minecraftforge.net'],
  neoforge: ['maven.neoforged.net'],
};
const SOURCE_TO_CORE = {
  mojang: 'vanilla', paper: 'paper', folia: 'folia', purpur: 'purpur',
  fabric: 'fabric', forge: 'forge', neoforge: 'neoforge',
};
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_RDONLY = fs.constants.O_RDONLY;
const O_WRONLY = fs.constants.O_WRONLY;
const O_CREAT = fs.constants.O_CREAT;
const O_EXCL = fs.constants.O_EXCL;

function conflict(code, message) { return ERRORS.CONFLICT(message, { code }); }

function hashFd(fd) {
  const h = createHash('sha256');
  const buf = Buffer.allocUnsafe(1 << 20);
  let pos = 0;
  for (;;) {
    const n = fs.readSync(fd, buf, 0, buf.length, pos);
    if (n <= 0) break;
    h.update(buf.subarray(0, n));
    pos += n;
  }
  return h.digest('hex');
}

export class MigrationCandidatePrepare {
  constructor({ db, instances, receipts, locks, dataDir, resolveVerifiedProof = null,
    now = Date.now, faultAfter = null, maxArtifactBytes = 256 * 1024 * 1024,
    maxProvenanceAgeMs = 30 * 86_400_000, nextMigrationId = null } = {}) {
    if (!db || !instances || !receipts || !locks || !dataDir) throw ERRORS.LOCK_UNAVAILABLE();
    this.db = db;
    this.instances = instances;
    this.receipts = receipts;
    this.locks = locks;
    this.dataDir = fs.realpathSync(dataDir);
    this.resolveVerifiedProof = resolveVerifiedProof;
    this.now = now;
    this.faultAfter = faultAfter; // test-only; never wire
    this.maxArtifactBytes = maxArtifactBytes;
    this.maxProvenanceAgeMs = maxProvenanceAgeMs;
    this.stagingRoot = path.join(this.dataDir, 'migration-staging');
    this.nextMigrationId = nextMigrationId; // test-only EEXIST hook
  }

  #owner(scratch) {
    try { return JSON.parse(fs.readFileSync(path.join(scratch, 'owner.json'), 'utf8')); } catch { return null; }
  }

  #cleanupRun(scratch, identity) {
    try {
      if (!identity) return false;
      if (path.dirname(path.resolve(scratch)) !== identity.parent || fs.realpathSync(identity.parent) !== identity.parent) return false;
      if (path.basename(path.resolve(scratch)) !== identity.migrationId) return false;
      const lst = fs.lstatSync(scratch);
      if (!lst.isDirectory() || lst.isSymbolicLink()) return false;
      if (lst.dev !== identity.dev || lst.ino !== identity.ino) return false;
      const owner = this.#owner(scratch);
      if (owner?.owner !== OWNER || owner.migrationId !== identity.migrationId || owner.instanceId !== identity.instanceId) return false;
      fs.rmSync(scratch, { recursive: true, force: true });
      return true;
    } catch { return false; }
  }

  #fault(step) { if (this.faultAfter === step) throw Object.assign(new Error(`injected fault after ${step}`), { code: 'TEST_FAULT' }); }


  #hashExact(fd, size) {
    const h = createHash('sha256');
    const buf = Buffer.allocUnsafe(1 << 20);
    let pos = 0;
    while (pos < size) {
      const want = Math.min(buf.length, size - pos);
      const n = fs.readSync(fd, buf, 0, want, pos);
      if (n <= 0) throw conflict('CACHE_OBJECT_CHANGED', '读取提前 EOF/零进度');
      h.update(buf.subarray(0, n));
      pos += n;
    }
    // Extra bytes mean the cache object grew concurrently.
    const extra = fs.readSync(fd, buf, 0, 1, size);
    if (extra > 0) throw conflict('CACHE_OBJECT_CHANGED', 'cache 对象在读取期间增长');
    return h.digest('hex');
  }

  #copyExact(fd, dest, size) {
    const out = fs.openSync(dest, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    try {
      const buf = Buffer.allocUnsafe(1 << 20);
      let pos = 0;
      while (pos < size) {
        const want = Math.min(buf.length, size - pos);
        const n = fs.readSync(fd, buf, 0, want, pos);
        if (n <= 0) throw conflict('CACHE_OBJECT_CHANGED', '复制提前 EOF/零进度');
        let written = 0;
        while (written < n) written += fs.writeSync(out, buf, written, n - written, pos + written);
        pos += n;
      }
      const extra = fs.readSync(fd, buf, 0, 1, size);
      if (extra > 0) throw conflict('CACHE_OBJECT_CHANGED', 'cache 对象在复制期间增长');
      fs.fsyncSync(out);
      return pos;
    } finally { fs.closeSync(out); }
  }

  #artifactRoot() {
    const root = path.join(this.dataDir, 'cache', 'artifacts');
    let real;
    try { real = fs.realpathSync(root); } catch { throw conflict('CACHE_ROOT_INVALID', 'cache/artifacts 不存在'); }
    if (real !== root) throw conflict('CACHE_ROOT_INVALID', 'cache/artifacts 不能是 symlink/重定向');
    for (const part of ['cache', path.join('cache', 'artifacts')]) {
      const p = path.join(this.dataDir, part);
      const st = fs.lstatSync(p);
      if (!st.isDirectory() || st.isSymbolicLink()) throw conflict('CACHE_ROOT_INVALID', `cache 目录 ${part} 必须真实目录`);
    }
    const st = fs.statSync(real);
    if (!st.isDirectory()) throw conflict('CACHE_ROOT_INVALID', 'cache/artifacts 不是目录');
    return real;
  }

  #openCacheObject(root, sha256) {
    if (!SHA_RE.test(sha256)) throw conflict('CACHE_LAYOUT_INVALID', 'sha256 不合法');
    const dir = path.join(root, sha256);
    const realDir = fs.realpathSync(dir);
    if (realDir !== path.join(root, sha256)) throw conflict('CACHE_LAYOUT_INVALID', 'cache 目录不是 canonical leaf');
    const blob = path.join(realDir, 'blob');
    const lst = fs.lstatSync(blob);
    if (!lst.isFile() || lst.isSymbolicLink() || lst.nlink !== 1) {
      throw conflict('CACHE_OBJECT_INVALID', 'cache blob 必须是 regular single-link 文件');
    }
    if (lst.size <= 0 || lst.size > this.maxArtifactBytes) throw conflict('CACHE_OBJECT_INVALID', 'cache blob 大小越界');
    const fd = fs.openSync(blob, O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size !== lst.size || st.size > this.maxArtifactBytes) {
      fs.closeSync(fd);
      throw conflict('CACHE_OBJECT_INVALID', 'cache FD 不是 regular single-link 文件');
    }
    return { fd, size: st.size, path: blob };
  }


  async prepare({ instanceId, targetMcVersion, targetCore, catalogRecordId, lockToken, managed = false }) {
    if (typeof instanceId !== 'string' || !instanceId) throw ERRORS.BAD_REQUEST('instanceId 必填');
    if (!/^\d+\.\d+(\.\d+)?$/.test(String(targetMcVersion ?? ''))) throw ERRORS.BAD_REQUEST('targetMcVersion 格式错误');
    const core = String(targetCore ?? '').toLowerCase();
    if (!Object.values(SOURCE_TO_CORE).includes(core)) throw ERRORS.INSTANCE_CORE_UNSUPPORTED(core);
    if (typeof lockToken !== 'string' || !lockToken) throw ERRORS.BAD_REQUEST('lockToken 必填');
    if (typeof catalogRecordId !== 'string' || !catalogRecordId) throw ERRORS.BAD_REQUEST('catalogRecordId 必填');

    const instance = this.instances.get(instanceId);
    if (!instance) throw ERRORS.INSTANCE_NOT_FOUND();
    if (instance.deletedAtMs != null) throw conflict('INSTANCE_DELETED', '实例已删除');
    if (instance.state !== 'stopped') throw conflict('INSTANCE_NOT_STOPPED', '实例必须 stopped');
    if (this.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id = ?').get(instanceId).c > 0) {
      throw conflict('INSTANCE_PROCESS_PRESENT', '实例存在进程记录');
    }
    if (instance.core === core && instance.mcVersion === targetMcVersion) throw conflict('MIGRATION_TARGET_SAME', '目标与当前相同');
    if (this.db.prepare("SELECT id FROM instance_migration WHERE instance_id=? AND state IN ('prepared','switched')").get(instanceId)) {
      throw conflict('MIGRATION_ALREADY_ACTIVE', '已有进行中的迁移');
    }
    const oldReceipt = this.receipts.getActive(instanceId);
    if (!oldReceipt) throw conflict('OLD_RECEIPT_MISSING', '缺少 active 旧核心 receipt');
    if (oldReceipt.artifactPathRelative !== 'server/server.jar') throw conflict('OLD_RECEIPT_INVALID', '旧 receipt 不是单 JAR');
    if (SOURCE_TO_CORE[oldReceipt.provider] !== instance.core || oldReceipt.gameVersion !== instance.mcVersion) {
      throw conflict('OLD_RECEIPT_INSTANCE_MISMATCH', '旧 receipt 与实例 core/version 不一致');
    }
    const lock = this.db.prepare('SELECT instance_id,purpose,owner_token,operation_id FROM instance_operation_lock WHERE instance_id=?').get(instanceId);
    if (!lock || lock.owner_token !== lockToken || !['core-write', 'migration'].includes(lock.purpose)) {
      throw conflict('MIGRATION_LOCK_PROOF_MISSING', '实例锁 proof 不匹配');
    }
    if (typeof this.locks.assertOwned !== 'function') throw conflict('MIGRATION_LIVE_LOCK_PROVIDER_REQUIRED', '需要活锁 assertOwned');
    if (typeof lock.operation_id !== 'string' || !lock.operation_id) throw conflict('MIGRATION_OPERATION_ID_MISSING', '实例锁缺少 operation_id，拒绝准备候选');
    this.locks.assertOwned(instanceId, lockToken, { purpose: lock.purpose });

    // Provenance must come from an injected internal catalog resolver by record
    // ID; raw caller fields are never treated as proof.
    if (!this.resolveVerifiedProof) throw conflict('PROVENANCE_RESOLVER_REQUIRED', '缺少内部 catalog resolver');
    const record = await this.resolveVerifiedProof(catalogRecordId);
    if (!record || record.catalogRecordId !== catalogRecordId) throw conflict('PROVENANCE_RESOLVER_MISMATCH', 'catalog resolver 记录 id 不一致');

    let trusted = null;
    if (record) {
      const provider = String(record.source ?? '').toLowerCase();
      if (!OFFICIAL_HOSTS[provider]) throw conflict('PROVENANCE_PROOF_UNTRUSTED', 'provider 非官方');
      if (SOURCE_TO_CORE[provider] !== core) throw conflict('PROVENANCE_PROOF_CORE_MISMATCH', 'proof provider 与目标 core 不一致');
      if (record.gameVersion !== targetMcVersion) throw conflict('PROVENANCE_VERSION_MISMATCH', 'proof game version 不一致');
      if (!Number.isInteger(record.verifiedAt) || record.verifiedAt > this.now() || this.now() - record.verifiedAt > this.maxProvenanceAgeMs) {
        throw conflict('PROVENANCE_STALE', 'catalog record 过期/时间不合法');
      }
      let url;
      try { url = new URL(record.url); } catch { url = null; }
      if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash
        || (url.port && url.port !== '443') || !OFFICIAL_HOSTS[provider].includes(url.hostname)) {
        throw conflict('PROVENANCE_PROOF_UNTRUSTED', 'proof URL 必须官方 https 且无凭据/fragment/非标准端口');
      }
      if (!SHA_RE.test(String(record.sha256 ?? ''))) throw conflict('PROVENANCE_PROOF_UNTRUSTED', 'proof sha256 不合法');
      trusted = { provider, url: record.url, sha256: record.sha256, size: record.size, verifiedAt: record.verifiedAt };
    }

    if (managed && (instance.core !== 'vanilla' || core !== 'purpur' ||
        !/^1\.21\.[345]$/.test(instance.mcVersion) || Number(instance.mcVersion.at(-1)) > Number(targetMcVersion.at(-1)) ||
        !['1.21.4', '1.21.5'].includes(targetMcVersion) || !/^\d{1,9}$/.test(record.build ?? '') ||
        record.bootstrap?.gameVersion !== targetMcVersion || !SHA_RE.test(record.bootstrap.sha256 ?? ''))) {
      throw conflict('MANAGED_CANDIDATE_TARGET_UNSUPPORTED', '当前受管路径支持 Vanilla 到不降级的 Purpur 1.21.4/1.21.5');
    }
    const artifactRoot = this.#artifactRoot();

    let fd = null;
    let fdInfo = null;
    try {
      fdInfo = this.#openCacheObject(artifactRoot, trusted.sha256);
      fd = fdInfo.fd;
      if (fdInfo.size !== trusted.size) throw conflict('PROVENANCE_SIZE_MISMATCH', 'catalog size 与 cache 对象不一致');
      const actualSha = this.#hashExact(fd, trusted.size);
      if (actualSha !== trusted.sha256) throw conflict('PROVENANCE_SHA_MISMATCH', 'catalog sha 与 cache 对象不一致');
    } catch (error) {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
      throw error;
    }

    const migrationId = this.nextMigrationId ?? uuidv7(this.now());
    const nonce = managed ? uuidv7() : null;
    let scratch;
    let sourceDigest;
    let created = false;
    let identity = null;
    try {
      const parent = managed ? ensureManagedStagingParent(this.dataDir, instanceId) : this.stagingRoot;
      scratch = path.join(parent, nonce ?? migrationId);
      if (!managed) fs.mkdirSync(this.stagingRoot, { recursive: true, mode: 0o700 });
      try { fs.mkdirSync(scratch, { mode: 0o700 }); } catch (e) {
        if (e.code === 'EEXIST') throw conflict('STAGING_EXISTS', 'scratch 已存在；绝不清理 preexisting');
        throw e;
      }
      created = true;
      const lst = fs.lstatSync(scratch);
      identity = { migrationId, instanceId, parent, dev: lst.dev, ino: lst.ino };
      fs.mkdirSync(path.join(scratch, 'server'), { mode: 0o700 });
      fs.writeFileSync(path.join(scratch, 'owner.json'), JSON.stringify({ owner: OWNER, migrationId, instanceId, createdAt: new Date(this.now()).toISOString() }, null, 2) + '\n', { mode: 0o600 });
      const candidateJar = path.join(scratch, 'server', 'server.jar');
      const copied = this.#copyExact(fd, candidateJar, trusted.size);
      fs.closeSync(fd); fd = null;
      if (copied !== trusted.size) throw conflict('CANDIDATE_COPY_MISMATCH', '候选 JAR 大小不一致');
      fs.chmodSync(candidateJar, 0o444);
      const copyFd = fs.openSync(candidateJar, O_RDONLY | O_NOFOLLOW);
      let copySha;
      try { copySha = hashFd(copyFd); } finally { fs.closeSync(copyFd); }
      if (copySha !== trusted.sha256) throw conflict('CANDIDATE_COPY_MISMATCH', '候选 JAR 复制后 sha 不一致');
      if (managed) {
        sourceDigest = await copyManagedInstanceData({ dataDir: this.dataDir, instance, scratch, oldReceipt, bootstrap: {
          ...record.bootstrap, path: path.join(artifactRoot, record.bootstrap.sha256, 'blob'),
        } });
      }
      this.#fault('candidate_copied');

      this.db.exec('BEGIN IMMEDIATE');
      // Recheck active migration again inside the write transaction (resolver was async).
      if (this.db.prepare("SELECT id FROM instance_migration WHERE instance_id=? AND state IN ('prepared','switched')").get(instanceId)) {
        throw conflict('MIGRATION_ALREADY_ACTIVE', '提交前出现进行中迁移');
      }
      // Recheck lock/instance/receipt immediately before DB commit.
      this.locks.assertOwned(instanceId, lockToken, { purpose: lock.purpose });
      const fresh = this.instances.get(instanceId);
      if (!fresh || fresh.deletedAtMs != null || fresh.state !== 'stopped' || fresh.core !== instance.core || fresh.mcVersion !== instance.mcVersion) {
        throw conflict('INSTANCE_CHANGED', '提交前实例状态/版本变化');
      }
      if (this.db.prepare('SELECT count(*) c FROM instance_process WHERE instance_id=?').get(instanceId).c > 0) {
        throw conflict('INSTANCE_PROCESS_PRESENT', '提交前出现进程记录');
      }
      const freshReceipt = this.receipts.getActive(instanceId);
      if (!freshReceipt || freshReceipt.id !== oldReceipt.id || freshReceipt.artifactSha256 !== oldReceipt.artifactSha256) {
        throw conflict('OLD_RECEIPT_CHANGED', '提交前旧 active receipt 变化');
      }

      const now = this.now();
      this.db.prepare(`INSERT INTO instance_migration
        (id, instance_id, from_mc_version, from_core, from_core_version, to_mc_version, to_core, to_core_version,
         state, candidate_dir, backup_dir, compatibility_json, created_at_ms, updated_at_ms, artifact_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        migrationId, instanceId, instance.mcVersion, instance.core, instance.coreVersion,
        targetMcVersion, core, managed ? record.build : null, 'prepared', scratch, null,
        JSON.stringify({ singleJar: true }), now, now,
        JSON.stringify({ sha256: trusted.sha256, size: trusted.size, source: trusted.provider, url: trusted.url }),
      );
      this.#fault('migration_inserted');
      this.db.prepare(`INSERT INTO instance_migration_txn
        (migration_id, phase, provider, target_core, target_version, artifact_sha256, artifact_size,
         artifact_source_url, candidate_jar_sha256, old_receipt_id, new_receipt_id, backup_manifest_json, operation_id,
         created_at_ms, updated_at_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        migrationId, 'candidate_ready', trusted.provider, core, targetMcVersion, trusted.sha256, trusted.size,
        trusted.url, trusted.sha256, oldReceipt.id, managed ? uuidv7() : null,
        JSON.stringify({ kind: managed ? 'managed-candidate-v1' : 'candidate-file-proof', scratchId: nonce ?? migrationId, artifactLeaf: `${trusted.sha256}/blob`, sha256: trusted.sha256, size: trusted.size, owner: OWNER, ...(managed ? { sourceDigest } : {}) }),
        lock.operation_id, now, now,
      );
      this.#fault('journal_inserted');
      this.db.exec('COMMIT');
      return {
        status: 'candidate_ready', migrationId, scratchId: nonce ?? migrationId, ...(managed ? { nonce } : {}),
        candidateRelativePath: 'server/server.jar',
        artifactSha256: trusted.sha256, artifactSize: trusted.size, oldReceiptId: oldReceipt.id,
      };
    } catch (error) {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
      try { this.db.exec('ROLLBACK'); } catch { /* no active txn */ }
      if (created) this.#cleanupRun(scratch, identity);
      throw error;
    }
  }
}
