// Authoritative core install receipts. `.mc-core.json` is display-only; only
// this private service (called by the trusted installer/migration path while
// holding the core-write operation lock) may create an active receipt.
import { uuidv7 } from '../core/ids.js';
import { ERRORS } from '../core/errors.js';
import { MANAGED_LOADER_MANIFEST, installedLoaderSpec, managedLoaderSpec, validCoreReceiptPath } from './managed-loader-spec.js';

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

function fail(code, message, details = {}) {
  return ERRORS.CONFLICT(message, { code, ...details });
}

export class CoreReceiptStore {
  constructor({ db, locks = null, installerVersion = 'unknown', allowTestInsert = false, now = Date.now } = {}) {
    this.db = db;
    this.locks = locks;
    this.installerVersion = installerVersion;
    this.allowTestInsert = allowTestInsert;
    this.now = now;
  }

  #receipt(row) {
    if (!row) return null;
    return {
      id: row.id,
      instanceId: row.instance_id,
      receiptVersion: row.receipt_version,
      provider: row.provider,
      instanceCore: row.instance_core,
      gameVersion: row.game_version,
      artifactSha256: row.artifact_sha256,
      artifactSha1: row.artifact_sha1,
      artifactSize: row.artifact_size,
      artifactPathRelative: row.artifact_path_relative,
      artifactSourceUrl: row.artifact_source_url,
      installerVersion: row.installer_version,
      installOperationId: row.install_operation_id,
      launchFlags: row.launch_flags_json ? JSON.parse(row.launch_flags_json) : [],
      status: row.status,
      migrationId: row.migration_id,
      createdAtMs: row.created_at_ms,
      supersededAtMs: row.superseded_at_ms,
    };
  }

  getActive(instanceId) {
    return this.#receipt(this.db.prepare(
      'SELECT * FROM instance_core_receipt WHERE instance_id = ? AND status = \'active\'',
    ).get(instanceId));
  }

  #validateCommit(input) {
    const source = input?.source;
    if (!Object.prototype.hasOwnProperty.call(OFFICIAL_HOSTS, source)) {
      throw fail('CORE_RECEIPT_PROVIDER_UNTRUSTED', '只接受官方核心来源', { source });
    }
    if (input.instanceCore !== SOURCE_TO_CORE[source]) {
      throw fail('CORE_RECEIPT_PROVIDER_MISMATCH', 'provider 与实例 core 不匹配');
    }
    const sha = String(input.artifactSha256 ?? '').replace(/^sha256:/i, '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha)) throw fail('CORE_RECEIPT_UNSAFE', 'artifact sha256 不合法');
    if (!Number.isInteger(input.artifactSize) || input.artifactSize <= 0) {
      throw fail('CORE_RECEIPT_UNSAFE', 'artifact size 不合法');
    }
    if (!validCoreReceiptPath(source, input.artifactPathRelative)) {
      throw fail('CORE_RECEIPT_UNSAFE', 'artifact path 与核心来源不匹配');
    }
    if (String(input.gameVersion ?? '') === '') throw fail('CORE_RECEIPT_UNSAFE', 'gameVersion 缺失');
    let url;
    try { url = new URL(input.artifactSourceUrl); } catch { url = null; }
    if (!url || url.protocol !== 'https:' || !OFFICIAL_HOSTS[source].includes(url.hostname)) {
      throw fail('CORE_RECEIPT_PROVENANCE_UNTRUSTED', 'artifact source URL 不是官方 https 来源', {
        source, host: url?.hostname ?? null,
      });
    }
    const loader = input.artifactPathRelative === MANAGED_LOADER_MANIFEST;
    const spec = loader && managedLoaderSpec(source, input.gameVersion, input.loaderVersion ?? null);
    if (loader && (!spec || input.loaderVersion !== spec.build || input.artifactSourceUrl !== spec.installerUrl || input.artifactSha1 != null)) {
      throw fail('CORE_RECEIPT_PROVENANCE_UNTRUSTED', 'loader 安装凭证不匹配已验证的官方构建');
    }
    return { sha256: sha, spec };
  }

  #assertLockProof(instanceId, lockToken, purpose = 'core-write') {
    if (!this.locks) throw fail('CORE_RECEIPT_LOCK_PROOF_MISSING', '缺少 operation lock provider');
    if (typeof lockToken !== 'string' || !lockToken) throw fail('CORE_RECEIPT_LOCK_PROOF_MISSING', '缺少 ownerToken');
    this.locks.assertOwned(instanceId, lockToken, { purpose });
  }

  /**
   * Commit the active receipt after the staged pair has been promoted to its
   * final path. Must be called while holding purpose=core-write and after
   * OperationService.beginCommit(). SQLite and filesystem do NOT share a
   * transaction; callers must handle fail-closed recovery explicitly.
   */
  commitCoreInstall(input) {
    const {
      instanceId, lockToken, operationId, migrationId = null, launchFlags = [],
    } = input;
    this.#assertLockProof(instanceId, lockToken);
    const { sha256, spec } = this.#validateCommit(input);
    const now = this.now();
    const receiptId = uuidv7(now);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (spec) {
        const updated = this.db.prepare(`UPDATE instance SET core_version=?,loader=?,loader_version=?,updated_at_ms=?
          WHERE id=? AND core=? AND mc_version=? AND state='stopped' AND deleted_at_ms IS NULL`)
          .run(spec.build, spec.source, spec.build, now, instanceId, spec.source, spec.gameVersion);
        if (updated.changes !== 1) throw fail('CORE_RECEIPT_PAIR_INCONSISTENT', 'loader 安装期间实例状态或版本发生变化');
      }
      this.db.prepare(`UPDATE instance_core_receipt SET status = 'superseded', superseded_at_ms = ?
        WHERE instance_id = ? AND status = 'active'`).run(now, instanceId);
      this.db.prepare(`INSERT INTO instance_core_receipt
        (id, instance_id, receipt_version, provider, instance_core, game_version, artifact_sha256,
         artifact_sha1, artifact_size, artifact_path_relative, artifact_source_url, installer_version,
         install_operation_id, launch_flags_json, status, migration_id, created_at_ms, superseded_at_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(
        receiptId, instanceId, 1, input.source, input.instanceCore, input.gameVersion, sha256,
        input.artifactSha1 ?? null, input.artifactSize, input.artifactPathRelative,
        input.artifactSourceUrl, this.installerVersion, operationId ?? null,
        JSON.stringify(Array.isArray(launchFlags) ? launchFlags : []), 'active', migrationId, now,
      );
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
    return { receiptId, status: 'active' };
  }

  // Only for a brand new, unpublished destination in the clone transaction.
  cloneVerifiedCore(source, targetId, operationId, ownerToken, receipt, copied) {
    this.#assertLockProof(source.id, ownerToken, 'storage-write');
    const loader = receipt.artifactPathRelative === MANAGED_LOADER_MANIFEST;
    if (!this.db.isTransaction || !copied || receipt.instanceId !== source.id
        || (loader && (!installedLoaderSpec(source, receipt) || copied.loaderTargetId !== targetId || typeof copied.recheck !== 'function'))
        || receipt.instanceCore !== source.core || receipt.gameVersion !== source.mcVersion
        || this.getActive(source.id)?.id !== receipt.id || this.getActive(targetId)
        || !this.db.prepare('SELECT 1 FROM instance_clone WHERE operation_id=? AND source_id=? AND target_id=? AND pending=1')
          .get(operationId, source.id, targetId)) throw fail('CLONE_CORE_INVALID', '核心凭证已变化');
    this.#validateCommit({ ...receipt, source: receipt.provider, loaderVersion: source.loaderVersion });
    this.assertActiveMatches(source.id, { provider: receipt.provider, gameVersion: source.mcVersion,
      artifactPathRelative: receipt.artifactPathRelative, artifactSha256: copied.sha256, artifactSize: copied.size });
    const url = new URL(receipt.artifactSourceUrl);
    if (url.username || url.password || url.search || url.hash) throw fail('CLONE_CORE_INVALID', '核心来源含附加参数');
    this.db.prepare(`INSERT INTO instance_core_receipt
      (id,instance_id,receipt_version,provider,instance_core,game_version,artifact_sha256,artifact_sha1,
       artifact_size,artifact_path_relative,artifact_source_url,installer_version,install_operation_id,
       launch_flags_json,status,created_at_ms) VALUES (?,?,1,?,?,?,?,?,?,?,?,?,?,'[]','active',?)`).run(
      uuidv7(), targetId, receipt.provider, source.core, source.mcVersion, copied.sha256, receipt.artifactSha1,
      copied.size, receipt.artifactPathRelative, url.href, this.installerVersion, operationId, this.now());
  }

  /** Compare the active receipt with a caller-supplied (already hashed) pair. */
  assertActiveMatches(instanceId, { provider, gameVersion, artifactSha256, artifactSize, artifactPathRelative = 'server/server.jar' } = {}) {
    const receipt = this.getActive(instanceId);
    if (!receipt) {
      throw fail('CORE_RECEIPT_REQUIRED', '实例没有权威核心安装凭证，请重新安装/验证核心', { instanceId });
    }
    const sha = String(artifactSha256 ?? '').replace(/^sha256:/i, '').toLowerCase();
    if (receipt.provider !== provider
      || receipt.gameVersion !== gameVersion
      || receipt.artifactSha256 !== sha
      || receipt.artifactSize !== artifactSize
      || receipt.artifactPathRelative !== artifactPathRelative) {
      throw fail('CORE_RECEIPT_PAIR_INCONSISTENT', '核心凭证与实际工件不一致；需要重新安装/验证核心', {
        instanceId,
        receipt: {
          provider: receipt.provider, gameVersion: receipt.gameVersion,
          artifactSha256: receipt.artifactSha256, artifactSize: receipt.artifactSize,
          artifactPathRelative: receipt.artifactPathRelative,
        },
      });
    }
    return receipt;
  }

  /** Fail-closed invalidation; never auto-create from files. */
  revoke(instanceId, { lockToken, reason = 'unspecified', migrationId = null } = {}) {
    this.#assertLockProof(instanceId, lockToken);
    const now = this.now();
    const result = this.db.prepare(`UPDATE instance_core_receipt SET status = 'revoked', superseded_at_ms = ?
      WHERE instance_id = ? AND status = 'active'`).run(now, instanceId);
    return { revoked: result.changes === 1, reason, migrationId };
  }

  /** Test-only fixture insertion; never available in production composition. */
  recordFixture(input) {
    if (!this.allowTestInsert) throw fail('CORE_RECEIPT_UNSAFE', 'fixture receipt insertion disabled');
    const fixtureInput = { artifactPathRelative: 'server/server.jar', ...input };
    const { sha256 } = this.#validateCommit(fixtureInput);
    const now = this.now();
    const receiptId = uuidv7(now);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`UPDATE instance_core_receipt SET status = 'superseded', superseded_at_ms = ?
        WHERE instance_id = ? AND status = 'active'`).run(now, input.instanceId);
      this.db.prepare(`INSERT INTO instance_core_receipt
        (id, instance_id, receipt_version, provider, instance_core, game_version, artifact_sha256,
         artifact_sha1, artifact_size, artifact_path_relative, artifact_source_url, installer_version,
         install_operation_id, launch_flags_json, status, migration_id, created_at_ms, superseded_at_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(
        receiptId, fixtureInput.instanceId, 1, fixtureInput.source, fixtureInput.instanceCore, fixtureInput.gameVersion, sha256,
        fixtureInput.artifactSha1 ?? null, fixtureInput.artifactSize, fixtureInput.artifactPathRelative,
        fixtureInput.artifactSourceUrl, 'test-fixture', fixtureInput.operationId ?? null, '[]', 'active', null, now,
      );
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
    return { receiptId, status: 'active' };
  }
}
