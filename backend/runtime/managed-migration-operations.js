import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ERRORS } from '../core/errors.js';
import { isUuid } from '../core/ids.js';
import { verifyActiveConsent } from './eula-consent.js';
import { managedPublishAvailable, openGenerationDirectoryMover } from './generation-native-move.js';
import { MigrationRuntimeBinding } from './migration-runtime-binding.js';
import { abandonUnstartedManagedCandidate, isManagedCandidate } from './managed-candidate-abandon.js';
import { readPostpublishRollback } from './new-instance-generation-db-evidence.js';

const CLOSED_VERSIONS = new Set(['1.21.4', '1.21.5']);
const BUILD = /^\d{1,9}$/;
const MD5 = /^[a-f0-9]{32}$/i;
const SHA256 = /^[a-f0-9]{64}$/;
export const MANAGED_PUBLISH_KIND = 'migration.publish';
const RECOVERY_MESSAGE = '请保留实例、候选目录和迁移日志，通过迁移状态确认阶段后执行受管恢复。恢复前请勿重新发布、启动或手工移动目录。';

function fail(code, message) { return ERRORS.CONFLICT(message, { code }); }
function parseTarget(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['targetCore', 'targetMcVersion', 'build', 'trustJar', 'expectedMd5'].includes(key))) {
    throw ERRORS.BAD_REQUEST('只接受 targetCore、targetMcVersion、build、trustJar 和可选 expectedMd5');
  }
  if (input.trustJar !== true) throw ERRORS.JAR_TRUST_REQUIRED();
  if (input.targetCore !== 'purpur' || !CLOSED_VERSIONS.has(input.targetMcVersion) ||
      typeof input.build !== 'string' || !BUILD.test(input.build)) {
    throw ERRORS.BAD_REQUEST('请选择 Purpur 1.21.4 或 1.21.5 和明确的数字构建号');
  }
  if (input.expectedMd5 !== undefined && (typeof input.expectedMd5 !== 'string' || !MD5.test(input.expectedMd5))) {
    throw ERRORS.BAD_REQUEST('expectedMd5 必须为 32 位十六进制');
  }
  return Object.freeze({ gameVersion: input.targetMcVersion, build: input.build, expectedMd5: input.expectedMd5?.toLowerCase() });
}

function assertInstanceReady({ db, instances, dataDir }, instanceId, target) {
  const instance = instances.get(instanceId);
  if (!instance || instance.deletedAtMs !== null || !isUuid(instanceId)) throw ERRORS.INSTANCE_NOT_FOUND();
  const journal = path.join(dataDir, 'generation-journal', instanceId);
  if (db.prepare("SELECT 1 FROM instance_migration WHERE instance_id=? AND state IN ('prepared','switched')").get(instanceId)
      || fs.lstatSync(journal, { throwIfNoEntry: false })) {
    throw fail('MANAGED_MIGRATION_ALREADY_RECORDED', RECOVERY_MESSAGE);
  }
  if (instance.state !== 'stopped' || db.prepare('SELECT 1 FROM instance_process WHERE instance_id=?').get(instanceId)
      || db.prepare('SELECT 1 FROM instance_lock WHERE instance_id=? AND owner_pid IS NOT NULL').get(instanceId)) {
    throw fail('MANAGED_MIGRATION_REQUIRES_STOPPED', '请先完整停止实例并确认其进程已退出');
  }
  if (instance.rootDir !== path.join(dataDir, 'instances', instanceId) || instance.core !== 'vanilla' || instance.loader ||
      !/^1\.21\.[345]$/.test(instance.mcVersion) || Number(instance.mcVersion.at(-1)) > Number(target.gameVersion.at(-1))) {
    throw fail('MANAGED_MIGRATION_SOURCE_UNSUPPORTED', '当前发布要求使用默认受管目录、无加载器的 Vanilla 1.21.3–1.21.5，目标版本不得降级');
  }
  const eula = path.join(instance.rootDir, 'eula.txt');
  if (fs.realpathSync(instance.rootDir) !== instance.rootDir || !fs.lstatSync(eula, { throwIfNoEntry: false })?.isFile()) {
    throw ERRORS.EULA_REQUIRED();
  }
  verifyActiveConsent(db, instanceId, eula);
}

function safeFailure(error, staged) {
  const code = error?.details?.code ?? error?.code;
  if (staged) {
    if (code === 'GENERATION_PUBLICATION_ROLLED_BACK') {
      return Object.assign(new Error('发布未完成，旧目录和旧核心收据已恢复。请通过迁移状态核验启动资格。'), { code });
    }
    return Object.assign(new Error(RECOVERY_MESSAGE), { code: 'GENERATION_PUBLICATION_RECOVERY_REQUIRED' });
  }
  if (['INSTANCE_BUSY', 'LOCK_TIMEOUT'].includes(code)) {
    return Object.assign(new Error('实例有其他操作正在运行。请在操作结束后重新检查迁移状态。'), { code });
  }
  if (code === 'MANAGED_MIGRATION_ARTIFACT_CHANGED') {
    return Object.assign(new Error('官方 Purpur MD5 与确认值不同，请重新查询目标构建并确认。'), { code });
  }
  const publicCode = typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'MANAGED_MIGRATION_FAILED';
  return Object.assign(new Error('候选准备失败，现用目录未切换。请检查下载、实例状态和操作记录。'), { code: publicCode });
}

export function createManagedMigrationOperations({
  db, instances, bindings, runtimes, coreReceipts, instanceLocks, operations, audit, dataDir, expectedRoot, migrationService,
  resolve = async input => (await import('../sources/index.mjs')).resolveComponent(input),
  download = async input => (await import('../sources/download.mjs')).downloadArtifact(input),
  nativeExecutable,
}) {
  dataDir = fs.realpathSync(dataDir);
  if (expectedRoot !== undefined && dataDir !== expectedRoot) {
    throw fail('MANAGED_MIGRATION_CACHE_UNSAFE', '后台数据目录发生变更，请重新核对');
  }
  const scope = { db, instances, dataDir };
  const runtimeBinding = new MigrationRuntimeBinding({ db, instances, bindings, runtimes, locks: instanceLocks });
  const cacheRoot = path.join(dataDir, 'cache', 'artifacts');
  const downloadsRoot = path.join(dataDir, 'cache', 'downloads');
  let activeOperation = null;

  function prepareCache() {
    for (const dir of [path.dirname(cacheRoot), cacheRoot, downloadsRoot]) {
      try { fs.mkdirSync(dir, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync(dir) !== dir) {
        throw fail('MANAGED_MIGRATION_CACHE_UNSAFE', '工件缓存必须是 canonical 实体目录');
      }
    }
  }

  async function acquireArtifact(source, target, signal, progress) {
    const { expectedMd5, ...selection } = target;
    const resolved = await resolve({ source, ...selection, opts: { signal } });
    const artifact = resolved?.artifact;
    const hash = source === 'purpur' ? artifact?.hashes?.md5 : artifact?.hashes?.sha1;
    const hashPattern = source === 'purpur' ? /^[a-f0-9]{32}$/ : /^[a-f0-9]{40}$/;
    if (resolved?.source !== source || resolved.gameVersion !== target.gameVersion || artifact?.source !== source ||
        !hashPattern.test(hash ?? '') || (source === 'purpur' && String(artifact.upstream?.build) !== target.build)) {
      throw fail('MANAGED_MIGRATION_METADATA_UNVERIFIED', '官方工件元数据不匹配');
    }
    if (source === 'purpur' && expectedMd5 && expectedMd5 !== hash) {
      throw fail('MANAGED_MIGRATION_ARTIFACT_CHANGED', '官方 Purpur MD5 与确认值不符');
    }
    const downloaded = await download({ artifact, cacheRoot, downloadsRoot, signal, maxBytes: 256 * 1024 * 1024,
      onProgress: (bytes, total) => progress({ phase: source === 'purpur' ? 'download-core' : 'download-bootstrap',
        done: bytes, total: total ?? 0, bytes }),
    });
    const expected = path.join(cacheRoot, downloaded?.sha256 ?? '', 'blob');
    if (downloaded?.verified !== true || !SHA256.test(downloaded.sha256 ?? '') || !Number.isSafeInteger(downloaded.size) ||
        downloaded.size <= 0 || downloaded.cachePath !== expected || fs.realpathSync(expected) !== expected ||
        downloaded.hashes?.[source === 'purpur' ? 'md5' : 'sha1'] !== hash) {
      throw fail('MANAGED_MIGRATION_DOWNLOAD_UNVERIFIED', '下载工件校验失败');
    }
    return downloaded;
  }

  const isAvailable = () => managedPublishAvailable(nativeExecutable);

  return {
    isAvailable,
    async rollback(instanceId, migrationId, { actor, requestId }) {
      if (!isManagedCandidate(db, instanceId, migrationId)) return null;
      return instanceLocks.withLock(instanceId, { purpose: 'core-write', waitMs: 0 }, async ({ ownerToken }) => {
        await abandonUnstartedManagedCandidate({ db, dataDir, instanceId, migrationId, locks: instanceLocks, lockToken: ownerToken });
        audit.append({ instanceId, actor, requestId, action: 'instance.migration.candidate_abandoned', detail: { migrationId } });
        return { id: migrationId, instanceId, state: 'rolled_back' };
      });
    },
    rollbackPublished(instanceId, migrationId, input, { actor, requestId }) {
      if (!isManagedCandidate(db, instanceId, migrationId)) throw ERRORS.NOT_FOUND('受管迁移不存在');
      if (input.confirm !== 'rollback-published-generation' || !isUuid(input.expectedReceiptId) ||
          Object.keys(input).some(key => !['confirm', 'expectedReceiptId'].includes(key))) {
        throw ERRORS.BAD_REQUEST('需要 rollback-published-generation 确认和当前新收据 ID');
      }
      if (!isAvailable()) throw fail('GENERATION_MOVE_UNAVAILABLE', '受管回滚需要包含原生换位助手的 macOS arm64 桌面构建');
      const op = operations.create({ kind: 'migration.rollback-published', instanceId });
      audit.append({ instanceId, actor, requestId, action: 'instance.migration.rollback_published.requested',
        detail: { operationId: op.id, migrationId, expectedReceiptId: input.expectedReceiptId } });
      operations.start(op, async ({ signal, progress, beginCommit }) => {
        progress({ phase: 'verify-rollback', migrationId });
        try {
          const { rollbackPublishedGeneration } = await import('./generation-postpublish-rollback.js');
          const result = await instanceLocks.withLock(instanceId, { purpose: 'core-write', operationId: op.id, waitMs: 0, signal },
            ({ ownerToken }) => rollbackPublishedGeneration({
              db, dataDir, instanceId, migrationId, operationId: op.id, expectedReceiptId: input.expectedReceiptId,
              locks: instanceLocks, lockToken: ownerToken, nativeExecutable, beginCommit, progress: phase => progress({ phase }),
            }));
          audit.append({ instanceId, actor, requestId, action: 'instance.migration.rollback_published',
            detail: { operationId: op.id, migrationId, receiptId: result.receiptId } });
          progress({ phase: 'rolled-back', done: 1, total: 1 });
          return result;
        } catch (error) {
          let pending = false;
          try { pending = readPostpublishRollback(db, instanceId)?.state === 'moving'; } catch { /* SQLite unavailable. */ }
          const code = pending ? 'ROLLBACK_PUBLISHED_RECOVERY_REQUIRED' : error?.details?.code ?? error?.code;
          const rollbackFailure = typeof code === 'string' && /^ROLLBACK_[A-Z_]+$/.test(code);
          const result = rollbackFailure || ['INSTANCE_BUSY', 'LOCK_TIMEOUT'].includes(code)
            ? Object.assign(new Error(pending ? '回滚未闭合，请保留实例目录、两棵 generation 树和日志，等待外部核验。' : error.message), { code })
            : Object.assign(new Error('无法核验回滚，请查看迁移状态并保留两棵 generation 树'), { code: 'ROLLBACK_PUBLISHED_UNPROVEN' });
          audit.append({ instanceId, actor, requestId, action: 'instance.migration.rollback_published.failed',
            detail: { operationId: op.id, migrationId, code: result.code } });
          throw result;
        }
      });
      return op;
    },
    publish(instanceId, input, { actor, requestId }) {
      const target = parseTarget(input);
      if (process.platform !== 'darwin' || process.arch !== 'arm64') {
        throw fail('GENERATION_PUBLICATION_PLATFORM_UNSUPPORTED', '受管发布当前仅支持 macOS arm64');
      }
      try { openGenerationDirectoryMover(nativeExecutable); }
      catch { throw fail('GENERATION_MOVE_UNAVAILABLE', '受管发布需要包含原生换位助手的桌面构建'); }
      assertInstanceReady(scope, instanceId, target);
      runtimeBinding.assertManagedPublicationRuntime(instanceId, target.gameVersion);
      if (activeOperation) throw fail('MANAGED_MIGRATION_BUSY', '已有受管试运行和发布操作，请等待操作结束');
      const op = operations.create({ kind: MANAGED_PUBLISH_KIND, instanceId });
      audit.append({ instanceId, actor, requestId, action: 'instance.migration.publish.requested',
        detail: { operationId: op.id, targetCore: 'purpur', ...target } });
      operations.start(op, async ({ signal, progress, beginCommit }) => {
        let staged = null;
        try {
          // Link optional publication machinery before creating a candidate or
          // entering the commit barrier. Startup recovery stays independent.
          const [{ MigrationCandidatePrepare }, { publishPreparedManagedGeneration }] = await Promise.all([
            import('./migration-candidate-prepare.js'), import('./managed-generation-publisher.js'),
          ]);
          signal.throwIfAborted();
          prepareCache();
          progress({ phase: 'resolve', done: 0, total: 0, bytes: 0 });
          const core = await acquireArtifact('purpur', target, signal, progress);
          const bootstrap = await acquireArtifact('mojang', { gameVersion: target.gameVersion }, signal, progress);
          return await instanceLocks.withLock(instanceId, { purpose: 'core-write', operationId: op.id, waitMs: 0, signal },
            async ({ ownerToken }) => {
              assertInstanceReady(scope, instanceId, target);
              runtimeBinding.assertManagedPublicationRuntime(instanceId, target.gameVersion);
              const catalogRecordId = randomUUID();
              const proof = Object.freeze({ catalogRecordId, source: 'purpur', gameVersion: target.gameVersion, build: target.build,
                url: core.finalUrl, size: core.size, sha256: core.sha256, verifiedAt: Date.parse(core.verifiedAt),
                bootstrap: Object.freeze({ gameVersion: target.gameVersion, sha256: bootstrap.sha256, size: bootstrap.size }),
              });
              const candidate = new MigrationCandidatePrepare({ db, instances, receipts: coreReceipts, locks: instanceLocks, dataDir,
                resolveVerifiedProof: async id => id === catalogRecordId ? proof : null });
              beginCommit();
              progress({ phase: 'stage-candidate', done: 0, total: 0, bytes: 0 });
              staged = await candidate.prepare({ instanceId, targetMcVersion: target.gameVersion, targetCore: 'purpur',
                catalogRecordId, lockToken: ownerToken, managed: true });
              progress({ phase: 'trial', migrationId: staged.migrationId });
              const result = await publishPreparedManagedGeneration({ db, dataDir, instanceId, migrationId: staged.migrationId,
                nonce: staged.nonce, locks: instanceLocks, lockToken: ownerToken, lock: { purpose: 'core-write', operationId: op.id },
                migrationService, runtimeBinding, trustJar: true, progress: phase => progress({ phase }), nativeExecutable });
              audit.append({ instanceId, actor, requestId, action: 'instance.migration.published',
                detail: { operationId: op.id, migrationId: result.migrationId, receiptId: result.receiptId } });
              progress({ phase: 'published', done: 1, total: 1, bytes: 0 });
              return { instanceId, migrationId: result.migrationId, receiptId: result.receiptId };
            });
        } catch (error) {
          const result = safeFailure(error, staged);
          audit.append({ instanceId, actor, requestId, action: 'instance.migration.publish.failed',
            detail: { operationId: op.id, migrationId: staged?.migrationId ?? null, code: result.code } });
          throw result;
        }
      });
      activeOperation = op.id;
      void op.done.then(() => { activeOperation = null; }, () => { activeOperation = null; });
      return op;
    },
  };
}
