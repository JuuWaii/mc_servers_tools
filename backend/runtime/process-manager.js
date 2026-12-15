// Process lifecycle (R11): spawn with an immutable Java binding, sanitized env,
// single-instance lock, PID + start identity, bounded logs, safe stop/kill.
// Start is gated on explicit EULA consent and explicit JAR trust.
import { spawn, execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ApiError, ERRORS } from '../core/errors.js';
import { assertNativeJavaBinding, buildJavaEnv, javaRebindIssue } from './java.js';
import { InstanceMemory } from './instance-memory.js';
import { LogBuffer, LogLineFramer } from './log-buffer.js';
import { diagnoseExit } from './exit-diagnosis.js';
import { queryMinecraftPlayerStatus } from './minecraft-player-status.js';
import { parseMinecraftRoster } from './minecraft-player-roster.js';
import { captureGenerationCleanStop } from './generation-clean-stop.js';
import { verifyActiveConsent } from './eula-consent.js';
import { parseJavaPropertiesDetailed } from './config-service.js';
import { classifyMigrationTrialStdout } from './migration-service.js';
import { classifyMigrationIntegrity } from './migration-integrity.js';
import { evaluateGenerationStartupGate } from './generation-startup-gate.js';
import { spawnHotBackupWatchdog } from './hot-backup-watchdog.js';
import { MANAGED_LOADER_MANIFEST, installedLoaderSpec, validCoreReceiptPath } from './managed-loader-spec.js';
import { assertManagedLoaderJava, recheckManagedLoaderLaunch, verifyManagedLoaderLaunch } from './managed-loader-launch.js';
import {
  beginGenerationSpawn, cancelGenerationSpawn, generationLaunchCandidate, hasUnresolvedGenerationLaunch, markGenerationReady,
  recordGenerationExit, recordGenerationSpawn, recoverGenerationLaunch, reserveGenerationLaunch,
} from './generation-launch.js';
import {
  FOLIA_SHUTDOWN, FoliaShutdownConfirmation, SaveConfirmation,
  hasFoliaShutdownReceipt, isSaveReady, saveFormatFor,
} from './save-confirmation.js';
import { StopAttempt, stopTimeout } from './stop-attempt.js';
import { assertRestoreStartable } from '../storage/restore-recovery.js';
import {
  acquireInstanceLock,
  buildStartToken,
  isPortAvailable,
  releaseInstanceLock,
  resolveInside,
} from './isolation.js';

const READY_PATTERN = /(^READY\b|Done \()/;
// Node 22 initializes worker_threads and the argument parser when enumerating
// the util ESM namespace. Only the child-process adapter is needed here.
const execFileAsync = process.getBuiltinModule('node:util').promisify(execFile);
const PLAYER_SAMPLE_INTERVAL_MS = 10000;
const ROSTER_SAMPLE_INTERVAL_MS = 1800;
const ROSTER_TIMEOUT_MS = 1400;
const MAX_CONSOLE_REPLY_LINES = 4;
const MAX_EXIT_DIAGNOSES = 128;
const EXIT_LOG_LINES = 500;
const unavailableRoster = (reason) => ({ sampledAtMs: Date.now(), online: null, max: null, players: null, reason });
const unavailablePlayers = (reason) => ({ online: null, max: null, reason });

async function ownedLoopbackListener({ child, procStartText, listenPort }, peerPort = null) {
  if (!procStartText || !Number.isSafeInteger(child.pid) || child.pid < 1 ||
      !Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535 ||
      child.exitCode !== null || child.signalCode !== null) return false;
  if (peerPort !== null && (!Number.isInteger(peerPort) || peerPort < 1 || peerPort > 65535)) return false;
  if (readProcStartText(child.pid) !== procStartText) return false;
  try {
    const { stdout } = await execFileAsync('/usr/sbin/lsof', [
      '-nP', '-a', '-p', String(child.pid), `-iTCP:${listenPort}`, peerPort === null ? '-sTCP:LISTEN' : '-sTCP:ESTABLISHED', '-Fn',
    ], { encoding: 'utf8', timeout: 800, maxBuffer: 16384 });
    const suffix = peerPort === null ? '' : `->127.0.0.1:${peerPort}`;
    const lines = stdout.split('\n');
    return lines[0] === 'p' + child.pid && lines.includes(`n127.0.0.1:${listenPort}${suffix}`) &&
      child.exitCode === null && child.signalCode === null;
  } catch {
    return false;
  }
}

// Hot-backup console ACK 只接受 Java/vanilla 的 Server thread/INFO 整行，且 message 必须精确相等。
// 可选时间戳前缀；Paper 实际 console 可能是 `[HH:MM:SS INFO]:`（无 Server thread），本 strict grammar 不声称支持 Paper。
// 聊天行（如 `<Steve> Saved the game`）、
// 其他线程、泛化的 `Saved` 都不匹配。注意：同 UID 的恶意插件仍可伪造 stdout，这不是安全边界。
const SERVER_INFO_LINE = /^(?:\[(?:\d{2}:\d{2}:\d{2}(?:\.\d+)?|\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?)\]\s*)?\[Server thread\/INFO\]:\s*(.*?)\s*$/;
const SAVE_OFF_ACK = 'Automatic saving is now disabled';
const SAVE_ON_ACK = 'Automatic saving is now enabled';
const FLUSH_ACKS = new Set(['Saved the game', 'Saved the world']);
const STOP_SAVE_ACK = 'ThreadedAnvilChunkStorage: All dimensions are saved';
const HOT_VANILLA_SHA256 = 'sha256:c03fa6f39daa69ddf413c965a3a83084db746a7a138ce535a693293b5472d363';
function isServerInfoMessage(line, expected) {
  const m = SERVER_INFO_LINE.exec(String(line));
  if (!m) return false;
  const message = m[1];
  return expected instanceof Set ? expected.has(message) : message === expected;
}

function readBoundedNoFollow(file, maxBytes, code = 'FILE_UNSAFE') {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size > maxBytes) {
      throw Object.assign(new Error('unsafe file'), { code });
    }
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return buf.subarray(0, offset);
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

async function sha256HexFileStreaming(file, maxBytes) {
  const hash = crypto.createHash('sha256');
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink() || st.size > maxBytes) {
    throw Object.assign(new Error('unsafe jar'), { code: 'JAR_UNSAFE' });
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    await new Promise((resolve, reject) => {
      const stream = fs.createReadStream(null, { fd, autoClose: false, highWaterMark: 1024 * 1024 });
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('end', resolve);
      stream.on('error', reject);
    });
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
  return hash.digest('hex');
}

function normalizeSha256(value) {
  const text = String(value ?? '').replace(/^sha256:/i, '').toLowerCase();
  return /^[0-9a-f]{64}$/.test(text) ? text : null;
}

const INSTANCE_CORE_FOR_SOURCE = {
  mojang: 'vanilla', paper: 'paper', purpur: 'purpur', folia: 'folia',
  fabric: 'fabric', forge: 'forge', neoforge: 'neoforge',
};

export function instanceCoreForSource(source) {
  return INSTANCE_CORE_FOR_SOURCE[source] ?? null;
}

/**
 * Validate the actual installer-written `.mc-core.json` contract. Provider tokens
 * are authoritative (`launchPlan.core` / `artifactSource`), e.g. Mojang installer
 * writes `mojang` while the instance core is `vanilla`.
 */
export function validateCoreMetadata(meta, instance) {
  if (!meta || typeof meta !== 'object') throw ERRORS.JAR_NOT_FOUND({ reason: 'CORE_META_INVALID' });
  const source = meta?.launchPlan?.core;
  if (!source || instanceCoreForSource(source) !== instance.core) {
    throw ERRORS.JAR_NOT_FOUND({ reason: 'LAUNCH_PLAN_CORE_MISMATCH' });
  }
  if (meta?.artifactSource !== source) throw ERRORS.JAR_NOT_FOUND({ reason: 'ARTIFACT_SOURCE_MISMATCH' });
  if (meta?.source !== undefined && meta.source !== source) throw ERRORS.JAR_NOT_FOUND({ reason: 'CORE_SOURCE_MISMATCH' });
  if (meta?.artifactGameVersion !== instance.mcVersion) throw ERRORS.JAR_NOT_FOUND({ reason: 'ARTIFACT_GAME_VERSION_MISMATCH' });
  if (!meta?.installedAt || Number.isNaN(Date.parse(meta.installedAt))) throw ERRORS.JAR_NOT_FOUND({ reason: 'CORE_META_INSTALLED_AT_MISSING' });
  return { source, core: instance.core };
}

/**
 * Resolve the trusted core plan from the active DB receipt. `.mc-core.json` is
 * display-only and is never required/parsed here. The actual jar is checked by
 * bounded size + streaming sha256 against the receipt.
 */
async function resolveVerifiedCore(instance, receipts) {
  if (!receipts) throw ERRORS.CONFLICT('缺少核心安装凭证服务，拒绝启动', { code: 'CORE_RECEIPT_REQUIRED' });
  const receipt = receipts.getActive(instance.id);
  if (!receipt) {
    throw ERRORS.CONFLICT('实例没有权威核心安装凭证，请重新安装/验证核心', {
      code: 'CORE_RECEIPT_REQUIRED', instanceId: instance.id,
    });
  }
  if (!validCoreReceiptPath(receipt.provider, receipt.artifactPathRelative)) {
    throw ERRORS.CONFLICT('核心凭证 path 不可信', { code: 'CORE_RECEIPT_UNSAFE' });
  }
  if (instanceCoreForSource(receipt.provider) !== instance.core) {
    throw ERRORS.CONFLICT('核心凭证 provider 与实例 core 不匹配', { code: 'CORE_RECEIPT_PAIR_INCONSISTENT' });
  }
  if (receipt.gameVersion !== instance.mcVersion) {
    throw ERRORS.CONFLICT('核心凭证 gameVersion 与实例不匹配', { code: 'CORE_RECEIPT_PAIR_INCONSISTENT' });
  }
  const expected = normalizeSha256(receipt.artifactSha256);
  if (!expected) throw ERRORS.CONFLICT('核心凭证 sha256 不合法', { code: 'CORE_RECEIPT_UNSAFE' });
  if (receipt.artifactPathRelative === MANAGED_LOADER_MANIFEST) {
    const loader = await verifyManagedLoaderLaunch(instance, receipt);
    return { receipt, loader, jarRelative: receipt.artifactPathRelative, jarSha256: `sha256:${expected}` };
  }
  const jarPath = resolveInside(instance.rootDir, receipt.artifactPathRelative);
  let st;
  try { st = fs.lstatSync(jarPath); } catch { st = null; }
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    throw ERRORS.CONFLICT('核心凭证对应的 JAR 不存在或不是普通文件', { code: 'CORE_RECEIPT_PAIR_INCONSISTENT' });
  }
  if (st.size !== receipt.artifactSize) {
    throw ERRORS.CONFLICT('核心凭证与 JAR size 不一致', { code: 'CORE_RECEIPT_PAIR_INCONSISTENT' });
  }
  const actual = await sha256HexFileStreaming(jarPath, 2 * 1024 * 1024 * 1024);
  if (actual !== expected) {
    throw ERRORS.CONFLICT('核心凭证与 JAR sha256 不一致', { code: 'CORE_RECEIPT_PAIR_INCONSISTENT' });
  }
  return { receipt, jarPath, jarRelative: receipt.artifactPathRelative, jarSha256: `sha256:${actual}`, jarStat: st };
}

function pinSameReceipt(receipts, instance, pinned) {
  const current = receipts.getActive(instance.id);
  if (!current || current.id !== pinned.receipt.id
    || current.artifactSha256 !== pinned.receipt.artifactSha256
    || current.artifactSize !== pinned.receipt.artifactSize
    || current.provider !== pinned.receipt.provider
    || current.gameVersion !== pinned.receipt.gameVersion
    || (pinned.loader && (current.artifactSourceUrl !== pinned.receipt.artifactSourceUrl ||
      !installedLoaderSpec(instance, current)))
    || current.artifactPathRelative !== pinned.receipt.artifactPathRelative) {
    throw ERRORS.CONFLICT('核心凭证在启动过程中发生变化，拒绝启动', {
      code: 'CORE_RECEIPT_PAIR_INCONSISTENT', reason: 'receipt-changed-during-start',
    });
  }
  if (pinned.loader) {
    recheckManagedLoaderLaunch(pinned.loader);
    return current;
  }
  const st = fs.lstatSync(pinned.jarPath);
  const { jarStat } = pinned;
  if (!st.isFile() || st.size !== jarStat.size || st.dev !== jarStat.dev || st.ino !== jarStat.ino
    || st.mtimeMs !== jarStat.mtimeMs || st.ctimeMs !== jarStat.ctimeMs) {
    throw ERRORS.CONFLICT('JAR 在启动过程中发生变化，拒绝启动', {
      code: 'CORE_RECEIPT_PAIR_INCONSISTENT', reason: 'jar-changed-during-start',
    });
  }
  return current;
}

/**
 * Strict canonical security-property read via the shared parser. Compares the
 * decoded Java key (escaped aliases count as the same key) and fails closed on
 * aliases, duplicates, continuations, whitespace, or noncanonical values.
 */
function strictProperty(blocks, key, { pattern, reason, required = true }) {
  const decoded = blocks.filter((b) => b.kind === 'prop' && b.keyCanon === key);
  if (decoded.length === 0) {
    if (!required) return null;
    throw ERRORS.CONFLICT(`server.properties 缺少 ${key}`, { reason });
  }
  if (decoded.length > 1) throw ERRORS.CONFLICT(`server.properties 重复 ${key}`, { reason: `${reason}_DUPLICATE` });
  const block = decoded[0];
  if (block.rawKey !== key) throw ERRORS.CONFLICT(`${key} 使用了转义/别名 key`, { reason: `${reason}_ALIAS` });
  if (block.rawLines.length !== 1) throw ERRORS.CONFLICT(`${key} 不允许续行`, { reason: `${reason}_CONTINUATION` });
  const raw = block.rawValue;
  const match = raw.match(/^[=:]([^\s=:]+)$/);
  if (!match || !pattern.test(match[1])) {
    throw ERRORS.CONFLICT(`${key} 值必须是规范形式且无空白`, { reason });
  }
  return match[1];
}

function assertLaunchBinding(binding) {
  if (!binding) throw ERRORS.JAVA_BINDING_REQUIRED();
  assertNativeJavaBinding(binding, { inspectFile: false });
}

function checkStartMigration(db, instanceId) {
  const integrity = classifyMigrationIntegrity(db, instanceId);
  if (integrity.startAllowed || generationLaunchCandidate(integrity)) return integrity;
  throw ERRORS.CONFLICT(
    integrity.reasonCode === 'MIGRATION_IN_PROGRESS'
      ? '实例存在进行中的核心迁移，拒绝启动'
      : '实例迁移状态不完整，需要恢复/重新安装核心，拒绝启动',
    {
      code: integrity.reasonCode,
      migrationId: integrity.migrationId,
      status: integrity.status,
      reason: integrity.reason ?? undefined,
    },
  );
}

/** Effective loopback/world contract checked immediately before spawn. */
async function assertComponentJournalStartable(dataDir, instanceId) {
  try {
    const { assertComponentJournalClear } = await import('../components/crash-journal.mjs');
    await assertComponentJournalClear({ dataDir, instanceId });
  } catch (error) {
    const code = error?.code === 'COMPONENT_JOURNAL_INCOMPLETE'
      ? 'COMPONENT_JOURNAL_INCOMPLETE'
      : (error?.code === 'COMPONENT_JOURNAL_UNSAFE' || error?.code === 'COMPONENT_JOURNAL_AMBIGUOUS')
        ? 'COMPONENT_JOURNAL_UNSAFE'
        : 'COMPONENT_JOURNAL_UNAVAILABLE';
    throw ERRORS.CONFLICT(
      code === 'COMPONENT_JOURNAL_INCOMPLETE'
        ? '组件升级记录未完成，拒绝启动；需人工恢复（不做自动恢复）'
        : '组件升级记录缺失/损坏/不安全，拒绝启动',
      { code },
    );
  }
}

function readEffectiveLaunchConfig(instance) {
  const propsPath = path.join(instance.rootDir, 'server.properties');
  let st;
  try { st = fs.lstatSync(propsPath); } catch { throw ERRORS.CONFLICT('缺少 server.properties，无法验证 loopback/port/world', { reason: 'SERVER_PROPERTIES_MISSING' }); }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) throw ERRORS.CONFLICT('server.properties 必须是普通文件且无硬链接别名', { reason: 'SERVER_PROPERTIES_UNSAFE' });
  const parsed = parseJavaPropertiesDetailed(readBoundedNoFollow(propsPath, 1024 * 1024, 'SERVER_PROPERTIES_UNSAFE').toString('utf8'));
  const blocks = parsed.blocks;
  const ip = strictProperty(blocks, 'server-ip', { pattern: /^127\.0\.0\.1$/, reason: 'EFFECTIVE_SERVER_IP' });
  const portText = strictProperty(blocks, 'server-port', {
    pattern: /^(0|[1-9][0-9]*)$/, reason: 'EFFECTIVE_SERVER_PORT',
  });
  if (Number(portText) !== instance.port) {
    throw ERRORS.CONFLICT('server-port 必须等于实例分配端口', { reason: 'EFFECTIVE_SERVER_PORT', expected: instance.port, actual: portText });
  }
  const port = Number(portText);
  for (const [key, code] of [['enable-rcon', 'RCON_ENABLED'], ['enable-query', 'QUERY_ENABLED']]) {
    const value = strictProperty(blocks, key, { pattern: /^false$/i, reason: code, required: false });
    if (value !== null && value.toLowerCase() !== 'false') {
      throw ERRORS.CONFLICT(`测试实例必须禁用 ${key}`, { reason: code, key });
    }
  }
  // Paper auxiliary config can carry ambiguous bind/world overrides; reject
  // anything we cannot verify rather than silently ignoring it.
  const bukkitPath = path.join(instance.rootDir, 'bukkit.yml');
  if (fs.existsSync(bukkitPath)) {
    const bst = fs.lstatSync(bukkitPath);
    if (bst.isSymbolicLink() || !bst.isFile() || bst.nlink !== 1) throw ERRORS.CONFLICT('bukkit.yml 不安全', { reason: 'BUKKIT_UNSAFE' });
    const btext = readBoundedNoFollow(bukkitPath, 512 * 1024, 'BUKKIT_UNSAFE').toString('utf8');
    if (/^\s*(server-ip|server-port|port)\s*:/m.test(btext)) {
      throw ERRORS.CONFLICT('bukkit.yml 含 bind/port 覆盖，拒绝启动', { reason: 'AUX_CONFIG_UNVERIFIED' });
    }
    const wc = btext.match(/^\s*world-container\s*:\s*(\S+)\s*$/m);
    if (wc && !['world', '.', './'].includes(wc[1])) {
      throw ERRORS.CONFLICT('bukkit.yml world-container 非默认安全值，需 Paper adapter 验证', {
        reason: 'AUX_WORLD_CONTAINER_UNVERIFIED', value: wc[1],
      });
    }
  }
  const level = strictProperty(blocks, 'level-name', { pattern: /^[A-Za-z0-9._/\\\\-]{1,128}$/, reason: 'LEVEL_NAME', required: false }) ?? 'world';
  const container = strictProperty(blocks, 'world-container', { pattern: /^[A-Za-z0-9._/\\\\-]{1,128}$/, reason: 'WORLD_CONTAINER', required: false }) ?? '.';
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(level) || level === '.' || level === '..') {
    throw ERRORS.PATH_ESCAPE({ field: 'level-name' });
  }
  if (container !== '.' && container !== './') {
    if (path.isAbsolute(container) || container.split(/[\\/]+/).includes('..') || !/^[A-Za-z0-9._/-]+$/.test(container)) {
      throw ERRORS.PATH_ESCAPE({ field: 'world-container' });
    }
  }
  const rel = container === '.' || container === './' ? level : path.join(container, level);
  resolveInside(instance.rootDir, rel);
  // A launch-time hint only. Do not change startup eligibility or read
  // properties edited on disk after this game process started.
  const status = blocks.filter(b => b.kind === 'prop' && b.keyCanon === 'enable-status');
  const statusDisabled = status.length === 1 && /^false$/i.test(status[0].value);
  return { ip, port, level, container, propsPath, statusDisabled };
}


function resolveInstanceTmpDir(instance) {
  // Fixed, internal JVM argument source. The instance tmp must already exist as
  // a canonical real directory inside the canonical instance root; symlinks,
  // missing/non-directory entries and ancestor changes fail closed.
  let rootReal;
  try { rootReal = fs.realpathSync(instance.rootDir); } catch { throw ERRORS.CONFLICT('实例根不可用，拒绝启动', { code: 'INSTANCE_TMPDIR_UNSAFE' }); }
  const tmpPath = path.join(instance.rootDir, 'tmp');
  let st;
  try { st = fs.lstatSync(tmpPath); } catch { throw ERRORS.CONFLICT('实例 tmp 目录不存在，拒绝启动', { code: 'INSTANCE_TMPDIR_UNSAFE' }); }
  if (!st.isDirectory() || st.isSymbolicLink()) throw ERRORS.CONFLICT('实例 tmp 不是 canonical 目录，拒绝启动', { code: 'INSTANCE_TMPDIR_UNSAFE' });
  let real;
  try { real = fs.realpathSync(tmpPath); } catch { throw ERRORS.CONFLICT('实例 tmp 不可解析，拒绝启动', { code: 'INSTANCE_TMPDIR_UNSAFE' }); }
  if (real !== path.join(rootReal, 'tmp')) throw ERRORS.CONFLICT('实例 tmp 路径不是 canonical instance tmp，拒绝启动', { code: 'INSTANCE_TMPDIR_UNSAFE' });
  try { fs.accessSync(real, fs.constants.W_OK | fs.constants.X_OK); }
  catch { throw ERRORS.CONFLICT('实例 tmp 不可写入或进入，拒绝启动', { code: 'INSTANCE_TMPDIR_UNSAFE' }); }
  return real;
}

function resolveInstanceLogsDir(instance) {
  const realRoot = fs.realpathSync(instance.rootDir);
  const logsPath = path.join(instance.rootDir, 'logs');
  let st;
  try { st = fs.lstatSync(logsPath); } catch { throw ERRORS.CONFLICT('实例 logs 目录不存在，拒绝启动', { code: 'INSTANCE_LOGDIR_UNSAFE' }); }
  if (!st.isDirectory() || st.isSymbolicLink()) throw ERRORS.CONFLICT('实例 logs 不是 canonical 目录，拒绝启动', { code: 'INSTANCE_LOGDIR_UNSAFE' });
  let real;
  try { real = fs.realpathSync(logsPath); } catch { throw ERRORS.CONFLICT('实例 logs 不可解析，拒绝启动', { code: 'INSTANCE_LOGDIR_UNSAFE' }); }
  if (real !== path.join(realRoot, 'logs')) throw ERRORS.CONFLICT('实例 logs 路径不是 canonical instance logs，拒绝启动', { code: 'INSTANCE_LOGDIR_UNSAFE' });
  try { fs.accessSync(real, fs.constants.W_OK | fs.constants.X_OK); }
  catch { throw ERRORS.CONFLICT('实例 logs 不可写入或进入，拒绝启动', { code: 'INSTANCE_LOGDIR_UNSAFE' }); }
  return real;
}

export class ProcessManager {
  #joinChecks;
  #liveGames = new Set();
  #onGameActivity;
  #exitDiagnoses = new Map();

  constructor({ db, instances, bindings, audit, bus, dataDir, logCapacity = 2000, allowHotBackups = false, locks = null, coreReceipts = null, memory = new InstanceMemory({ db }), onGameActivity }) {
    this.#onGameActivity = onGameActivity;
    this.db = db;
    this.instances = instances;
    this.bindings = bindings;
    this.audit = audit;
    this.bus = bus;
    this.dataDir = dataDir;
    this.generationJournalRoot = path.join(fs.realpathSync(dataDir), 'generation-journal');
    this.logCapacity = logCapacity;
    this.allowHotBackups = allowHotBackups;
    this.locks = locks;
    this.coreReceipts = coreReceipts;
    this.memory = memory;
    this.bootEpoch = Date.now();
    this.children = new Map();
    this.logs = new Map();
    this.logFramers = new Map();
    this.hotCritical = new Map(); // instanceId -> owning adapter state；Map token 防 loser 清理 winner
  }

  logBuffer(instanceId) {
    if (!this.logs.has(instanceId)) this.logs.set(instanceId, new LogBuffer({ capacity: this.logCapacity }));
    return this.logs.get(instanceId);
  }

  // Only the authorized instance detail route asks for this projection. Never
  // reconstruct a crash from the database, the event ring or a log on disk.
  exitDiagnosis(instance) {
    if (instance.state !== 'crashed' || instance.deletedAtMs != null || instance.isolation?.pid != null ||
        this.children.has(instance.id)) return;
    const last = this.#exitDiagnoses.get(instance.id);
    if (last && last.reason === instance.stateReason) return last.value;
  }

  // A live receipt is only issued for a child whose exit this daemon
  // observed and committed. A restart, recovered PID or another crash must
  // never turn an old confirmation into permission to change state.
  repairRevision(instance) {
    const hint = this.exitDiagnosis(instance);
    if (hint && hint.exitedAtMs === instance.updatedAtMs && this.locks) {
      return this.#exitDiagnoses.get(instance.id).repairRevision;
    }
  }

  async prepareRepair(instanceId, revision, { actor, requestId, authorize }) {
    if (!this.locks) throw ERRORS.LOCK_UNAVAILABLE();
    const conflict = () => ERRORS.CONFLICT('未能确认这次异常退出，或实例状态已变化。请刷新并检查是否有进程或恢复任务。');
    const requireCrash = () => {
      const row = this.instances.get(instanceId);
      if (!row || row.deletedAtMs != null) throw ERRORS.INSTANCE_NOT_FOUND();
      if (!revision || this.repairRevision(row) !== revision) throw conflict();
      return row;
    };
    requireCrash();
    return this.locks.withLock(instanceId, {
      purpose: 'stop', waitMs: 0, operationId: 'repair:' + crypto.randomUUID(),
    }, async ({ ownerToken }) => {
      await assertComponentJournalStartable(this.dataDir, instanceId);
      authorize();
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.locks.assertOwned(instanceId, ownerToken, { purpose: 'stop' });
        const row = requireCrash();
        assertRestoreStartable(this.db, instanceId);
        if (!classifyMigrationIntegrity(this.db, instanceId).startAllowed ||
            hasUnresolvedGenerationLaunch(this.db, instanceId) || this.hotCritical.has(instanceId) ||
            this.db.prepare('SELECT 1 FROM instance_process WHERE instance_id=?').get(instanceId) ||
            this.db.prepare('SELECT 1 FROM instance_lock WHERE instance_id=?').get(instanceId)) {
          throw conflict();
        }
        authorize();
        this.instances.setState(instanceId, 'stopped', 'repair-after-crash', Date.now());
        this.audit.append({ instanceId, actor, requestId, action: 'instance.prepare-repair',
          detail: { exitedAtMs: row.updatedAtMs, save: 'unconfirmed' } });
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
      this.clearExitDiagnosis(instanceId);
      this.bus.publish('instance.state', { instanceId, state: 'stopped', reason: 'repair-after-crash' }, { instanceId });
      return { state: 'stopped', save: 'unconfirmed' };
    });
  }

  clearExitDiagnosis(instanceId) {
    this.#exitDiagnoses.delete(instanceId);
  }

  #recordCrash(instanceId, rec, reason, exitedAtMs, unfinished) {
    try {
      const buffer = this.logs.get(instanceId);
      if (!buffer || buffer !== rec.exitLog?.buffer) return;
      const { startSeq } = rec.exitLog;
      // Sequence numbers reflect arrival across both pipes even when clocks
      // or application timestamps go backwards. Only slice the bounded tail.
      const entries = buffer.since(Math.max(startSeq, buffer.seq - EXIT_LOG_LINES));
      const { code, seq, scanned, partial } = diagnoseExit(entries);
      const incomplete = partial || unfinished || entries.length < buffer.seq - startSeq ||
        rec.child.stdout.readableAborted || rec.child.stderr.readableAborted;
      const value = Object.freeze({ code, exitedAtMs, seq, scanned, partial: Boolean(incomplete) });
      if (this.#exitDiagnoses.size >= MAX_EXIT_DIAGNOSES) {
        this.#exitDiagnoses.delete(this.#exitDiagnoses.keys().next().value);
      }
      const repairRevision = rec.runId ? undefined : crypto.randomBytes(16).toString('hex');
      this.#exitDiagnoses.set(instanceId, { reason, value, repairRevision });
    } catch {
      // Optional hints must never prevent exit bookkeeping or stop completion.
    }
  }

  getMemory(instanceId) {
    const instance = this.instances.get(instanceId);
    if (!instance || instance.deletedAtMs !== null) throw ERRORS.INSTANCE_NOT_FOUND();
    return this.memory.inspect(instance, this.bindings.activeForInstance(instanceId));
  }

  get canPreviewMemory() {
    return typeof this.memory?.preview === 'function' && typeof this.instances?.get === 'function' &&
      typeof this.bindings?.activeForInstance === 'function' && typeof this.db?.prepare === 'function';
  }

  previewMemory(instanceIds) {
    // Read lock evidence only. Starting the real admission path (even just
    // reconciliation) could clear stale rows or change an instance's state.
    const held = this.db.prepare(`SELECT 1 FROM instance_lock WHERE instance_id=? AND owner_pid IS NOT NULL
      UNION ALL SELECT 1 FROM instance_operation_lock WHERE instance_id=? AND purpose='start' LIMIT 1`);
    const selection = instanceIds.map(id => {
      const instance = this.instances.get(id);
      if (!instance || instance.deletedAtMs != null) throw ERRORS.INSTANCE_NOT_FOUND();
      const busy = this.children.has(id) || Boolean(held.get(id, id));
      const binding = !busy && instance.state === 'stopped' ? this.bindings.activeForInstance(id) : null;
      return { instance, busy, binding: javaRebindIssue(binding) ? null : binding };
    });
    return this.memory.preview(selection);
  }

  async updateMemory(instanceId, input) {
    if (!this.locks) throw ERRORS.LOCK_UNAVAILABLE();
    return this.locks.withLock(instanceId, {
      purpose: 'config-write', waitMs: 0, operationId: `memory:${instanceId}`,
    }, () => {
      const instance = this.instances.get(instanceId);
      if (!instance || instance.deletedAtMs !== null) throw ERRORS.INSTANCE_NOT_FOUND();
      this.memory.set(instanceId, input);
      return this.getMemory(instanceId);
    });
  }

  async metrics(instanceId) {
    const instance = this.instances.get(instanceId);
    if (!instance || instance.deletedAtMs) throw ERRORS.INSTANCE_NOT_FOUND();
    const rec = this.children.get(instanceId);
    let process = null;
    if (rec) {
      try {
        const out = execFileSync('ps', ['-p', String(rec.child.pid), '-o', '%cpu=,rss='], { encoding: 'utf8' }).trim();
        const [cpu, rssKiB] = out.split(/\s+/).map(Number);
        process = {
          pid: rec.child.pid,
          cpuPercent: Number.isFinite(cpu) ? cpu : null,
          rssBytes: Number.isFinite(rssKiB) ? rssKiB * 1024 : null,
          uptimeMs: Date.now() - rec.startedAtMs,
          sampledFrom: 'ps',
        };
      } catch {
        process = { pid: rec.child.pid, cpuPercent: null, rssBytes: null, uptimeMs: Date.now() - rec.startedAtMs };
      }
    }
    let disk = null;
    try {
      const stat = fs.statfsSync(instance.rootDir);
      disk = {
        totalBytes: stat.bsize * stat.blocks,
        freeBytes: stat.bsize * stat.bavail,
        usedBytes: stat.bsize * (stat.blocks - stat.bavail),
      };
    } catch {
      disk = null;
    }
    return {
      instanceId,
      sampledAtMs: Date.now(),
      process,
      disk,
      players: await this.#playerMetrics(instanceId, rec),
      tps: null,
      mspt: null,
      tpsReason: 'no-source',
      msptReason: 'no-source',
    };
  }

  async #playerMetrics(instanceId, rec) {
    if (!rec || rec.stopping) return unavailablePlayers('not-running');
    const now = Date.now();
    if (!rec.playerSample || now - rec.playerSample.startedAtMs >= PLAYER_SAMPLE_INTERVAL_MS) {
      const promise = (async () => {
        if (!await ownedLoopbackListener(rec)) return unavailablePlayers('owned-status-listener-unavailable');
        const sample = await queryMinecraftPlayerStatus(rec.listenPort);
        if (!sample) return unavailablePlayers('minecraft-status-unavailable');
        if (!await ownedLoopbackListener(rec)) return unavailablePlayers('owned-status-listener-unavailable');
        return sample;
      })();
      rec.playerSample = { startedAtMs: now, promise };
    }
    const pending = rec.playerSample;
    const result = await pending.promise;
    if (this.children.get(instanceId) !== rec || rec.stopping || rec.child.exitCode !== null || rec.child.signalCode !== null) {
      return unavailablePlayers('not-running');
    }
    if (rec.playerSample === pending) pending.counts = { online: result.online, max: result.max };
    return result;
  }

  // Called by the daemon timer, never by the guest request handler. Reuse
  // the owner-checked status query and the normal metrics cache. The separate
  // board copy spans the sampling interval and contains counts only.
  async sampleBoardPlayers(instanceId) {
    const rec = this.children.get(instanceId);
    if (!rec || rec.stopping || rec.child.exitCode !== null || rec.child.signalCode !== null) return;
    await this.#playerMetrics(instanceId, rec);
    if (this.children.get(instanceId) !== rec || rec.stopping ||
        rec.child.exitCode !== null || rec.child.signalCode !== null) return;
    const sample = rec.playerSample;
    rec.boardSample = sample?.counts?.online == null ? null
      : { startedAtMs: sample.startedAtMs, counts: { online: sample.counts.online, max: sample.counts.max } };
  }

  // Guest reads must never trigger a status query, ps, disk check or command.
  watchSnapshot(instanceId, now) {
    const rec = this.children.get(instanceId);
    if (!rec || rec.child.exitCode !== null || rec.child.signalCode !== null) return null;
    let latest = null;
    for (const [sample, maxAge] of [[rec.playerSample, PLAYER_SAMPLE_INTERVAL_MS], [rec.rosterSample, ROSTER_SAMPLE_INTERVAL_MS], [rec.boardSample, 24_000]]) {
      if (!rec.stopping && sample?.counts?.online != null && sample.startedAtMs >= rec.startedAtMs &&
          now >= sample.startedAtMs && now - sample.startedAtMs < maxAge &&
          (!latest || latest.startedAtMs < sample.startedAtMs)) latest = sample;
    }
    const counts = latest?.counts;
    return { startedAtMs: rec.startedAtMs, stopping: rec.stopping, online: counts?.online, max: counts?.max };
  }

  async playerRoster(instanceId) {
    const rec = this.children.get(instanceId);
    if (!rec || rec.stopping) return unavailableRoster('not-running');
    const now = Date.now();
    if (!rec.rosterSample || now - rec.rosterSample.startedAtMs >= ROSTER_SAMPLE_INTERVAL_MS) {
      rec.rosterSample = { startedAtMs: now, promise: this.#queryPlayerRoster(instanceId, rec) };
    }
    const pending = rec.rosterSample;
    const result = await pending.promise;
    if (this.children.get(instanceId) !== rec || rec.stopping || rec.child.exitCode !== null || rec.child.signalCode !== null) {
      return unavailableRoster('not-running');
    }
    if (rec.rosterSample === pending) pending.counts = { online: result.online, max: result.max };
    return result;
  }

  #queryPlayerRoster(instanceId, rec) {
    return new Promise((resolve) => {
      const startSeq = this.logBuffer(instanceId).seq;
      const finish = (result) => {
        clearTimeout(timer);
        unsubscribe();
        rec.child.off('exit', onExit);
        resolve(result);
      };
      const onExit = () => finish(unavailableRoster('not-running'));
      const unsubscribe = this.bus.subscribe((event) => {
        if (event.topic !== 'log.line' || event.instanceId !== instanceId || event.data.seq <= startSeq || event.data.truncated) return;
        const roster = parseMinecraftRoster(event.data);
        if (roster) finish({ ...roster, sampledAtMs: event.data.tsMs });
      });
      const timer = setTimeout(() => finish(unavailableRoster('roster-unavailable')), ROSTER_TIMEOUT_MS);
      timer.unref?.();
      rec.child.once('exit', onExit);
      try {
        // The internal read operation sends only this fixed read-only command.
        // Publish console write audit entries only for actual user commands.
        const stdin = this.#consoleInput(instanceId, { expectedRec: rec });
        if (stdin.writableNeedDrain) return finish(unavailableRoster('roster-unavailable'));
        stdin.write('list\n');
      } catch (error) {
        const reason = error?.code === 'STORAGE_HOT_BUSY' ? 'hot-backup' : 'roster-unavailable';
        finish(unavailableRoster(reason));
      }
    });
  }

  async joinCheck(instanceId, authorized) {
    if (!this.#joinChecks) {
      const { JoinChecks } = await import('./join-check.js');
      this.#joinChecks ??= new JoinChecks(this, ownedLoopbackListener);
    }
    return this.#joinChecks.check(instanceId, authorized);
  }

  async portStatus(instanceId) {
    const instance = this.instances.get(instanceId);
    if (!instance || instance.deletedAtMs !== null) throw ERRORS.INSTANCE_NOT_FOUND();
    const configuredPort = instance.port;
    const rec = this.children.get(instanceId);
    if (rec && await ownedLoopbackListener(rec) && this.children.get(instanceId) === rec) {
      return { configuredPort, listenPort: rec.listenPort, listener: 'owned' };
    }
    const listener = configuredPort === null ? 'unconfigured'
      : await isPortAvailable(configuredPort) ? 'free' : 'occupied-or-unavailable';
    return { configuredPort, listenPort: null, listener };
  }

  status(instanceId) {
    const rec = this.children.get(instanceId);
    if (rec) return { running: true, pid: rec.child.pid, startedAtMs: rec.startedAtMs, stopping: rec.stopping };
    return { running: false, pid: null, startedAtMs: null, stopping: false };
  }

  // Only clear ordinary rows once their process identity is demonstrably gone.
  // Generation launches have a separate durable recovery protocol.
  reconcileOrdinaryProcesses(instanceId = null) {
    const rows = this.db.prepare(
      'SELECT instance_id, pid, start_token, proc_start_text, boot_epoch FROM instance_process WHERE (? IS NULL OR instance_id=?)',
    ).all(instanceId, instanceId);
    for (const row of rows) {
      if (this.children.has(row.instance_id) || hasUnresolvedGenerationLaunch(this.db, row.instance_id)) continue;
      const currentStart = row.proc_start_text && readProcStartText(row.pid);
      if (!processDefinitelyGone(row.pid) && !(currentStart && currentStart !== row.proc_start_text)) continue;
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const removed = this.db.prepare('DELETE FROM instance_process WHERE instance_id=? AND pid=? AND start_token=?')
          .run(row.instance_id, row.pid, row.start_token);
        if (removed.changes === 1) {
          const lock = this.db.prepare('SELECT owner_pid, owner_boot_id FROM instance_lock WHERE instance_id=?').get(row.instance_id);
          if (lock && ((row.boot_epoch && lock.owner_boot_id === row.boot_epoch) || processDefinitelyGone(lock.owner_pid))) {
            this.db.prepare('DELETE FROM instance_lock WHERE instance_id=? AND owner_pid=?').run(row.instance_id, lock.owner_pid);
          }
          this.db.prepare(`UPDATE instance SET state='crashed', state_reason='daemon-recovered-exit', updated_at_ms=?
            WHERE id=? AND state IN ('running','starting','stopping') AND deleted_at_ms IS NULL`).run(Date.now(), row.instance_id);
        }
        this.db.exec('COMMIT');
        if (removed.changes === 1) this.clearExitDiagnosis(row.instance_id);
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    }
  }

  assertNoDetachedProcess(instanceId) {
    const row = this.db.prepare('SELECT 1 FROM instance_process WHERE instance_id=?').get(instanceId);
    if (!row || hasUnresolvedGenerationLaunch(this.db, instanceId)) return;
    throw ERRORS.CONFLICT('后台重启后无法连接原服务器控制台。请先通过原进程的启动工具正常停服，进程退出后即可在此启动。', { code: 'INSTANCE_CONSOLE_DETACHED' });
  }

  async start(instanceId, input = {}, { actor = 'local-shell', requestId = null } = {}) {
    this.reconcileOrdinaryProcesses(instanceId);
    const instance = this.instances.get(instanceId);
    if (!instance) throw ERRORS.INSTANCE_NOT_FOUND();
    if (this.children.has(instanceId)) throw ERRORS.INSTANCE_ALREADY_RUNNING();
    this.assertNoDetachedProcess(instanceId);
    assertRestoreStartable(this.db, instanceId);
    if (!['stopped', 'crashed'].includes(instance.state) && !hasUnresolvedGenerationLaunch(this.db, instanceId)) {
      throw ERRORS.CONFLICT(`实例状态为 ${instance.state}，当前不可启动（导入/恢复/运行中）`);
    }
    assertLaunchBinding(this.bindings.activeForInstance(instanceId));
    if (input.trustJar !== true) throw ERRORS.JAR_TRUST_REQUIRED();
    if (!this.locks) throw ERRORS.LOCK_UNAVAILABLE();
    if (typeof input.coreReceiptId !== 'string' || input.coreReceiptId.length === 0) {
      throw ERRORS.CONFLICT('start 需要绑定当前核心安装凭证 coreReceiptId', { code: 'CORE_RECEIPT_REQUIRED' });
    }
    return this.locks.withLock(instanceId, {
      purpose: 'start', waitMs: 0, operationId: `start:${crypto.randomUUID()}`,
    }, ({ ownerToken }) => this._startLocked(instanceId, input, { actor, requestId, ownerToken }));
  }

  async _resolveLaunchInputs(instance, input) {
    const instanceId = instance.id;
    assertRestoreStartable(this.db, instanceId);
    const binding = this.bindings.activeForInstance(instanceId);
    assertLaunchBinding(binding);
    if (input.trustJar !== true) throw ERRORS.JAR_TRUST_REQUIRED();

    // EULA legal proof is ONLY an out-of-band user record + the user's stable
    // eula.txt. The API boolean is never sufficient and is not read here.
    checkStartMigration(this.db, instanceId);
    const eulaPath = path.join(instance.rootDir, 'eula.txt');
    verifyActiveConsent(this.db, instanceId, eulaPath);
    // Component journal gate is after EULA (preserve expected error order) and
    // before any core/port/spawn work. Old instances with no journal stay valid.
    await assertComponentJournalStartable(this.dataDir, instanceId);

    // Verified core launch plan (never an API-provided jarRelative).
    const verified = await resolveVerifiedCore(instance, this.coreReceipts);
    if (verified.receipt.id !== input.coreReceiptId) {
      throw ERRORS.CONFLICT('coreReceiptId 不是当前 active receipt，拒绝启动', {
        code: 'CORE_RECEIPT_PAIR_INCONSISTENT', reason: 'receipt-id-mismatch',
      });
    }
    if (verified.loader) assertManagedLoaderJava(this.db, binding, verified.loader.javaMajor);
    readEffectiveLaunchConfig(instance);
    if (!Number.isInteger(instance.port)) throw ERRORS.CONFLICT('实例缺少 port，无法校验 effective server-port');
    return { binding, verified, eulaPath };
  }

  async restart(instanceId, input = {}, { actor = 'local-shell', requestId = null, countdown } = {}) {
    if (!this.locks) throw ERRORS.LOCK_UNAVAILABLE();
    return this.locks.withLock(instanceId, {
      purpose: 'start', waitMs: 0, operationId: `restart:${instanceId}`,
    }, async ({ ownerToken }) => {
      const instance = this.instances.get(instanceId);
      if (!instance || instance.deletedAtMs !== null) throw ERRORS.INSTANCE_NOT_FOUND();
      if (instance.state !== 'running') throw ERRORS.INSTANCE_NOT_RUNNING();
      const running = this.requireChildren(instanceId);
      this.verifyIdentity(instanceId);
      this.assertHotControl(instanceId);
      // Check the next launch before sending a stop to the current game.
      const { binding, verified } = await this._resolveLaunchInputs(instance, input);
      const integrity = checkStartMigration(this.db, instanceId);
      const generation = await evaluateGenerationStartupGate({ db: this.db, instanceId, journalRoot: this.generationJournalRoot });
      if (!integrity.startAllowed || generation.status !== 'allow') {
        throw ERRORS.CONFLICT('启动准备尚未完成，实例保持运行', {
          code: 'GENERATION_START_BLOCKED', reason: generation.reason ?? integrity.reasonCode,
        });
      }
      if (this.children.get(instanceId) !== running || this.instances.get(instanceId)?.state !== 'running') {
        throw ERRORS.INSTANCE_NOT_RUNNING();
      }
      if (countdown) pinSameReceipt(this.coreReceipts, instance, verified);
      const replacement = this.memory.reserve(instance, binding);
      try {
        const stop = await this._stopLocked(instanceId, { gracefulOnly: true, timeoutMs: 60000 }, { actor, requestId, countdown, ownerToken });
        if (!stop.stopped || !stop.graceful || stop.save !== 'confirmed') {
          throw ERRORS.CONFLICT('未能确认保存和正常退出，重启未继续', {
            code: 'RESTART_STOP_UNCONFIRMED', state: stop.state, stopped: stop.stopped, save: stop.save,
          });
        }
        countdown?.beforeStart(ownerToken);
        const result = await this._startLocked(instanceId, input, { actor, requestId, ownerToken, countdown });
        return { ...result, previousPid: stop.pid, save: stop.save };
      } finally {
        this.memory.release(instanceId, replacement);
      }
    });
  }

  async _startLocked(instanceId, input = {}, { actor = 'local-shell', requestId = null, ownerToken, countdown } = {}) {
    recoverGenerationLaunch({ db: this.db, instanceId, locks: this.locks, lockToken: ownerToken });
    const instance = this.instances.get(instanceId);
    if (!instance) throw ERRORS.INSTANCE_NOT_FOUND();
    if (this.children.has(instanceId)) throw ERRORS.INSTANCE_ALREADY_RUNNING();
    if (!['stopped', 'crashed'].includes(instance.state)) {
      throw ERRORS.CONFLICT(`实例状态为 ${instance.state}，当前不可启动（导入/恢复/运行中）`);
    }
    const { binding, verified, eulaPath } = await this._resolveLaunchInputs(instance, input);
    let consent;
    let effective;
    const bindingId = binding.id;
    if (!(await isPortAvailable(instance.port))) throw ERRORS.INSTANCE_PORT_BUSY(instance.port);

    acquireInstanceLock(this.db, instanceId, { pid: process.pid, bootId: String(this.bootEpoch) });
    let tmpDir;
    let logsDir;
    let runId;
    // Revalidate all mutable inputs after the lock/port await and immediately
    // before spawn; ConfigService writes do not take the instance process lock.
    try {
      const integrity = checkStartMigration(this.db, instanceId);
      consent = verifyActiveConsent(this.db, instanceId, eulaPath);
      await assertComponentJournalStartable(this.dataDir, instanceId);
      // Pin the selected receipt/runtime across the process-lock recheck; do
      // not re-hash the whole jar here (receipt/jar were hashed once above).
      pinSameReceipt(this.coreReceipts, instance, verified);
      if (verified.receipt.id !== input.coreReceiptId) {
        throw ERRORS.CONFLICT('coreReceiptId 在启动过程中失效', { code: 'CORE_RECEIPT_PAIR_INCONSISTENT' });
      }
      const bindingNow = this.bindings.activeForInstance(instanceId);
      if (!bindingNow || bindingNow.id !== bindingId) {
        throw ERRORS.CONFLICT('Java binding 在启动过程中发生变化，拒绝启动', { code: 'JAVA_BINDING_CHANGED' });
      }
      effective = readEffectiveLaunchConfig(instance);
      if (!(await isPortAvailable(instance.port))) throw ERRORS.INSTANCE_PORT_BUSY(instance.port);
      tmpDir = resolveInstanceTmpDir(instance);
      logsDir = resolveInstanceLogsDir(instance);
      // R73 production generation gate: fixed manager-owned journal path, called
      // under the held start lock, immediately before spawn. No client override
      // and no test-only bypass. Missing journal keeps historical instances valid.
      let generationGate;
      try { generationGate = await evaluateGenerationStartupGate({ db: this.db, instanceId, journalRoot: this.generationJournalRoot }); }
      catch { throw ERRORS.CONFLICT('generation startup gate unavailable', { code: 'GENERATION_GATE_FAILED' }); }
      if (generationLaunchCandidate(integrity) && generationGate.reason === 'FINALIZED_UNPROVEN') {
        runId = await reserveGenerationLaunch({
          db: this.db, dataDir: path.dirname(this.generationJournalRoot), instanceId,
          gate: generationGate, verified, binding, locks: this.locks, lockToken: ownerToken, port: instance.port,
          recheck: () => {
            const current = this.instances.get(instanceId);
            if (!current || current.deletedAtMs !== null || current.port !== instance.port || current.rootDir !== instance.rootDir) {
              throw ERRORS.CONFLICT('实例启动范围在校验期间发生变化', { code: 'GENERATION_LAUNCH_UNPROVEN', reason: 'instance_scope' });
            }
            consent = verifyActiveConsent(this.db, instanceId, eulaPath);
            pinSameReceipt(this.coreReceipts, instance, verified);
            const currentBinding = this.bindings.activeForInstance(instanceId);
            if (currentBinding?.id !== bindingId || currentBinding.resolvedAbsPath !== binding.resolvedAbsPath) {
              throw ERRORS.CONFLICT('Java binding 在启动过程中发生变化，拒绝启动', { code: 'JAVA_BINDING_CHANGED' });
            }
            effective = readEffectiveLaunchConfig(instance);
            tmpDir = resolveInstanceTmpDir(instance);
            logsDir = resolveInstanceLogsDir(instance);
          },
        });
      } else if (generationGate.status !== 'allow' || !integrity.startAllowed) {
        throw ERRORS.CONFLICT('实例存在未闭合的 generation intent，拒绝启动', {
          code: generationLaunchCandidate(integrity) ? integrity.reasonCode : 'GENERATION_START_BLOCKED',
          reason: generationGate.reason, phase: generationGate.phase ?? null, db: generationGate.db ?? null,
        });
      }
    } catch (error) {
      releaseInstanceLock(this.db, instanceId, { pid: process.pid });
      throw error;
    }
    const jarRelative = verified.jarRelative;
    const jarSha256 = verified.jarSha256;
    let heap;
    const env = buildJavaEnv(process.env, { instanceRoot: instance.rootDir });
    // Keep the kernel probe next to spawn even when generation evidence took
    // time to verify. Recheck the inputs that could change during that await.
    try {
      if (!(await isPortAvailable(instance.port))) throw ERRORS.INSTANCE_PORT_BUSY(instance.port);
      const currentBinding = this.bindings.activeForInstance(instanceId);
      if (currentBinding?.id !== bindingId || currentBinding.resolvedAbsPath !== binding.resolvedAbsPath) {
        throw ERRORS.CONFLICT('Java binding 在启动过程中发生变化，拒绝启动', { code: 'JAVA_BINDING_CHANGED' });
      }
      effective = readEffectiveLaunchConfig(instance);
      assertNativeJavaBinding(currentBinding);
      if (verified.loader) {
        // The final port probe awaits the kernel. Pin the live instance,
        // launcher tree and Java again after that last asynchronous boundary.
        const current = this.instances.get(instanceId);
        if (!current || current.deletedAtMs != null || current.rootDir !== instance.rootDir || current.port !== instance.port) {
          throw ERRORS.CONFLICT('实例启动范围在校验期间发生变化', { code: 'CORE_RECEIPT_PAIR_INCONSISTENT' });
        }
        assertManagedLoaderJava(this.db, currentBinding, verified.loader.javaMajor);
        pinSameReceipt(this.coreReceipts, current, verified);
      }
      heap = this.memory.reserve(instance, currentBinding, { creditCurrentRss: false });
      countdown?.beforeStart(ownerToken);
    } catch (error) {
      if (heap) this.memory.release(instanceId, heap);
      if (runId) cancelGenerationSpawn(this.db, instanceId, runId);
      else releaseInstanceLock(this.db, instanceId, { pid: process.pid });
      throw error;
    }
    const args = [
      `-Xms${heap.initialMiB}m`,
      `-Xmx${heap.maxMiB}m`,
      `-XX:ErrorFile=${path.join(logsDir, 'hs_err_pid%p.log')}`,
      `-XX:HeapDumpPath=${path.join(tmpDir, 'java_pid%p.hprof')}`,
      `-Djava.io.tmpdir=${tmpDir}`,
      ...(verified.loader?.argv ?? ['-jar', verified.jarPath, 'nogui']),
    ];
    let child;
    try {
      if (runId) beginGenerationSpawn(this.db, runId);
      child = spawn(binding.resolvedAbsPath, args, {
        cwd: instance.rootDir,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.watchGameProcess(child);
      await new Promise((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
    } catch (error) {
      if (!child?.pid) {
        this.memory.release(instanceId, heap);
        if (runId) cancelGenerationSpawn(this.db, instanceId, runId);
        else releaseInstanceLock(this.db, instanceId, { pid: process.pid });
      }
      throw ERRORS.JAVA_PROBE_FAILED(`启动进程失败：${error.message}`);
    }

    const startedAt = Date.now();
    const procStartText = readProcStartText(child.pid);
    const startToken = buildStartToken({ bootEpoch: this.bootEpoch, pid: child.pid, procStartEpoch: procStartText, argv: args });
    const persistProcess = () => {
      this.db
        .prepare(`INSERT INTO instance_process (instance_id, pid, pgid, start_token, bound_java_path, started_at_ms,
          proc_start_text, argv_hash, boot_epoch, bound_runtime_id, bound_vendor, bound_version, bound_arch, bound_at_ms,
          heap_mode, initial_heap_mib, max_heap_mib, native_reserve_mib)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(instance_id) DO UPDATE SET pid=excluded.pid, pgid=excluded.pgid, start_token=excluded.start_token,
          bound_java_path=excluded.bound_java_path, started_at_ms=excluded.started_at_ms,
          proc_start_text=excluded.proc_start_text, argv_hash=excluded.argv_hash, boot_epoch=excluded.boot_epoch,
          bound_runtime_id=excluded.bound_runtime_id, bound_vendor=excluded.bound_vendor,
          bound_version=excluded.bound_version, bound_arch=excluded.bound_arch, bound_at_ms=excluded.bound_at_ms,
          heap_mode=excluded.heap_mode, initial_heap_mib=excluded.initial_heap_mib, max_heap_mib=excluded.max_heap_mib,
          native_reserve_mib=excluded.native_reserve_mib`)
        .run(instanceId, child.pid, null, startToken, binding.resolvedAbsPath, startedAt, procStartText, args.join(' '), String(this.bootEpoch),
          binding.runtimeId ?? null, binding.resolvedVendor ?? null, binding.resolvedVersion ?? null, binding.resolvedArch ?? null, startedAt,
          heap.mode, heap.initialMiB, heap.maxMiB, heap.nativeMiB);
      this.instances.setState(instanceId, 'running', null, startedAt);
    };
    try {
      if (runId) recordGenerationSpawn(this.db, runId, { pid: child.pid, startToken }, persistProcess);
      else persistProcess();
    } catch (error) {
      // Keep the reservation while an untracked child can still consume it.
      // For generation launches the durable recovery marker also stays in place.
      this.clearExitDiagnosis(instanceId);
      child.once('exit', () => {
        this.memory.release(instanceId, heap);
        if (!runId) {
          this.db.prepare('DELETE FROM instance_process WHERE instance_id = ? AND start_token = ?').run(instanceId, startToken);
          releaseInstanceLock(this.db, instanceId, { pid: process.pid });
        }
      });
      child.stdout.resume();
      child.stderr.resume();
      if (procStartText && readProcStartText(child.pid) === procStartText) child.kill();
      if (runId) {
        throw ERRORS.CONFLICT('启动的进程未能落库，需要恢复', { code: 'GENERATION_LAUNCH_UNPROVEN', reason: 'spawn_bookkeeping' });
      }
      throw error;
    }
    this.memory.release(instanceId, heap);
    const processRecord = {
      child, args, jarSha256, stopping: false, startedAtMs: startedAt, runId, startToken, procStartText, listenPort: instance.port,
      gameVersion: verified.receipt.gameVersion, statusDisabled: effective.statusDisabled, spawnedAt: performance.now(),
      rootDir: instance.rootDir,
      saveFormat: saveFormatFor(instance, verified),
      hotBackupEligible: this.hotBackupsEnabled() && instance.core === 'vanilla' && jarSha256 === HOT_VANILLA_SHA256
        && verified.receipt.provider === 'mojang' && verified.receipt.gameVersion === '1.20.4'
        && binding.resolvedVendor === 'Eclipse Adoptium' && binding.resolvedVersion === '17.0.21+9' && binding.resolvedArch === 'arm64',
    };
    this.children.set(instanceId, processRecord);
    this.observeChild(instanceId, processRecord);
    this.logBuffer(instanceId).enableDisk(path.join(instance.rootDir, 'logs', 'console.log'));
    this.audit.append({
      instanceId,
      actor,
      action: 'instance.start',
      detail: {
        pid: child.pid,
        java: binding.resolvedAbsPath,
        jar: jarRelative,
        jarSha256,
        consentId: consent.consentId,
        eulaFileSha256: consent.eulaFileSha256,
        launchPlan: { ...(verified.loader ? { manifestRelative: jarRelative } : { jarRelative }), artifactSha256: jarSha256 },
        effectiveLoopback: { serverIp: effective.ip, serverPort: effective.port, levelName: effective.level, worldContainer: effective.container },
        trustJar: true,
      },
      requestId,
    });
    this.bus.publish('instance.state', { instanceId, state: 'running', pid: child.pid, startedAtMs: startedAt }, { instanceId });

    return { pid: child.pid, state: 'running', startedAtMs: startedAt, jarSha256 };
  }

  // Only the game spawn path calls this, never Java probes, installers or
  // detached database rows. A failed spawn does not emit 'spawn'. Track the
  // actual child even if launch bookkeeping fails or stdout drains after exit.
  watchGameProcess(child) {
    if (!this.#onGameActivity) return;
    child.once('spawn', () => {
      if (this.#liveGames.has(child)) return;
      this.#liveGames.add(child);
      child.once('exit', () => {
        this.#liveGames.delete(child);
        if (!this.#liveGames.size) this.#onGameActivity(false);
      });
      if (this.#liveGames.size === 1) this.#onGameActivity(true);
    });
  }

  observeChild(instanceId, processRecord) {
    const { child } = processRecord;
    // Called after a successful spawn and registration, before attaching the
    // pipes. A rejected preflight never replaces the last observed process.
    this.clearExitDiagnosis(instanceId);
    const buffer = this.logBuffer(instanceId);
    processRecord.exitLog = { buffer, startSeq: buffer.seq };
    child.stdin.on('error', (error) => {
      if (this.children.get(instanceId)?.child === child) {
        this.bus.publish('process.console_unavailable', { instanceId, code: error.code ?? 'STREAM_ERROR' }, { instanceId });
      }
    });
    // A partial line from a previous child cannot prefix this child's stdout.
    this.logFramers.delete(instanceId + ':stdout');
    this.logFramers.delete(instanceId + ':stderr');
    const onOutput = (stream, chunk) => {
      if (this.children.get(instanceId) === processRecord) this.onChunk(instanceId, stream, chunk, processRecord);
    };
    child.stdout.on('data', (chunk) => {
      const stop = processRecord.stopAttempt;
      if (stop?.framer && !stop.forced && !stop.saved) {
        stop.saved = stop.framer.read(chunk).some(({ text, truncated }) => !truncated &&
          (isServerInfoMessage(text, STOP_SAVE_ACK)
            || /^\[\d{2}:\d{2}:\d{2} INFO\]: ThreadedAnvilChunkStorage: All dimensions are saved$/.test(text)));
      }
      onOutput('stdout', chunk);
    });
    child.stderr.on('data', (chunk) => onOutput('stderr', chunk));
    // 'exit' can precede the last save acknowledgement on stdout. Keep the
    // old process pinned until its output has drained, including late exits.
    child.once('close', (code, signal) => {
      if (this.children.get(instanceId) === processRecord) this.onExit(instanceId, code, signal);
    });
  }

  async stop(instanceId, { graceful = true, timeoutMs, lockOwnerToken = null, gracefulOnly = false } = {}, context = {}) {
    const ms = stopTimeout(timeoutMs);
    if (graceful !== true || typeof gracefulOnly !== 'boolean') {
      throw ERRORS.BAD_REQUEST('普通停服只接受正常保存退出，请勿传入 graceful=false');
    }
    const rec = this.children.get(instanceId);
    if (!rec) {
      this.reconcileOrdinaryProcesses(instanceId);
      this.assertNoDetachedProcess(instanceId);
      throw ERRORS.INSTANCE_NOT_RUNNING();
    }
    if (!this.locks) throw ERRORS.LOCK_UNAVAILABLE();
    // Hold the mutation lock for the request itself. The process lifetime
    // record and stopping state remain authoritative after each waiter leaves.
    const run = ({ ownerToken } = {}) => {
      if (this.children.get(instanceId) !== rec) throw ERRORS.INSTANCE_NOT_RUNNING();
      return this._requestStopLocked(instanceId, { gracefulOnly }, { ...context, ownerToken });
    };
    let attempt;
    if (lockOwnerToken) {
      this.locks.assertOwned(instanceId, lockOwnerToken, { purpose: 'storage-write' });
      attempt = run();
    } else {
      attempt = await this.locks.withLock(instanceId, {
        purpose: 'stop', waitMs: context.countdown ? 0 : 2000, operationId: `stop:${instanceId}`,
      }, run);
    }
    return attempt.wait(ms);
  }

  // Restart retains its existing start lock across stop, proof and replacement.
  _stopLocked(instanceId, { gracefulOnly, timeoutMs }, context) {
    const ms = stopTimeout(timeoutMs);
    return this._requestStopLocked(instanceId, { gracefulOnly }, context).wait(ms);
  }

  _requestStopLocked(instanceId, { gracefulOnly }, { actor = 'local-shell', requestId = null, countdown, ownerToken } = {}) {
    const rec = this.requireChildren(instanceId);
    this.assertHotControl(instanceId);
    if (countdown && rec.stopAttempt) throw ERRORS.INSTANCE_NOT_RUNNING();
    if (rec.stopAttempt && (rec.child.exitCode !== null || rec.child.signalCode !== null)) return rec.stopAttempt;
    this.verifyIdentity(instanceId);
    if (gracefulOnly && (!rec.procStartText || readProcStartText(rec.child.pid) !== rec.procStartText)) {
      throw ERRORS.PROCESS_IDENTITY_MISMATCH({ reason: 'shutdown-unverified' });
    }
    if (rec.stopAttempt) return rec.stopAttempt;
    const unavailable = () => new ApiError('INSTANCE_STOP_WRITE_FAILED', '未能向游戏发送停服命令，请检查控制台连接和实例状态', { status: 409 });
    if (!rec.child.stdin?.writable || rec.child.stdin.destroyed) throw unavailable();
    const attempt = new StopAttempt(rec.child.pid, rec.saveFormat ? null : new LogLineFramer());
    const pending = this.logFramers.get(instanceId + ':stdout')?.hasPendingLine;
    if (rec.saveFormat === FOLIA_SHUTDOWN) attempt.saveProof = new FoliaShutdownConfirmation(pending);
    else if (rec.saveFormat && rec.saveReady) attempt.saveProof = new SaveConfirmation(rec.saveFormat, pending);
    const generationStop = rec.runId ? { requestedAtMs: Date.now(), delivered: false } : null;
    countdown?.beforeStop(ownerToken);
    this.instances.setState(instanceId, 'stopping', 'stop-requested', Date.now());
    rec.stopAttempt = attempt;
    rec.stopping = true;
    rec.generationStop = generationStop;
    const written = error => {
      if (rec.stopAttempt !== attempt || attempt.forced || attempt.outcome) return;
      if (!error) {
        attempt.delivered = true;
        if (generationStop) generationStop.delivered = true;
        return;
      }
      if (this.children.get(instanceId) !== rec || rec.child.exitCode !== null || rec.child.signalCode !== null) return;
      rec.stopAttempt = null;
      rec.generationStop = null;
      rec.stopping = false;
      attempt.complete({ state: 'failed', stopped: false, pid: attempt.pid, graceful: false, save: 'unconfirmed' });
      this.instances.setState(instanceId, 'running', 'stop-write-failed', Date.now());
      this.bus.publish('instance.state', { instanceId, state: 'running', reason: 'stop-write-failed' }, { instanceId });
    };
    this.bus.publish('instance.state', { instanceId, state: 'stopping' }, { instanceId });
    try { rec.child.stdin.write((attempt.saveProof?.commands ?? '') + 'stop\n', written); }
    catch (error) { written(error); throw unavailable(); }
    this.audit.append({ instanceId, actor, action: 'instance.stop', detail: { pid: attempt.pid, graceful: true }, requestId });
    return attempt;
  }

  async kill(instanceId, { actor = 'local-shell', requestId = null, lockOwnerToken = null } = {}) {
    const rec = this.requireChildren(instanceId);
    if (!this.locks) throw ERRORS.LOCK_UNAVAILABLE();
    const run = () => {
      if (this.children.get(instanceId) !== rec) throw ERRORS.INSTANCE_NOT_RUNNING();
      this.assertHotControl(instanceId);
      this.verifyIdentity(instanceId);
      if (rec.stopAttempt?.forced) return rec.stopAttempt;
      let sent = false;
      try { sent = rec.child.kill('SIGKILL'); } catch { /* Refusal is not an exit. */ }
      if (!sent) throw ERRORS.PROCESS_IDENTITY_MISMATCH({ reason: 'kill-failed' });
      const attempt = rec.stopAttempt ?? new StopAttempt(rec.child.pid, null);
      attempt.forced = true;
      rec.stopAttempt = attempt;
      rec.stopping = true;
      rec.generationStop = null;
      this.instances.setState(instanceId, 'stopping', 'kill-requested', Date.now());
      this.bus.publish('instance.state', { instanceId, state: 'stopping' }, { instanceId });
      this.audit.append({ instanceId, actor, action: 'instance.kill', detail: { pid: rec.child.pid }, requestId });
      return attempt;
    };
    let attempt;
    if (lockOwnerToken) {
      this.locks.assertOwned(instanceId, lockOwnerToken, { purpose: 'storage-write' });
      attempt = run();
    } else {
      attempt = await this.locks.withLock(instanceId, {
        purpose: 'stop', waitMs: 2000, operationId: `kill:${instanceId}`,
      }, run);
    }
    const result = await attempt.wait(5000);
    return { ...result, killed: result.stopped && rec.child.signalCode === 'SIGKILL' };
  }

  assertHotControl(instanceId, hotOwner = null) {
    const owner = this.hotCritical.get(instanceId);
    if (owner && owner !== hotOwner) {
      throw new ApiError('STORAGE_HOT_BUSY', '实例正在热备，暂时无法进行控制台或进程操作', { status: 409 });
    }
  }

  saveRestriction(instance) {
    if (!instance) return null;
    const active = this.children.get(instance.id);
    if (active) return active.saveFormat === FOLIA_SHUTDOWN ? FOLIA_SHUTDOWN : null;
    if (instance.core !== 'folia' || instance.mcVersion !== '1.21.4') return null;
    return hasFoliaShutdownReceipt(instance, this.coreReceipts?.getActive(instance.id)) ? FOLIA_SHUTDOWN : null;
  }

  hotBackupsEnabled() {
    return this.allowHotBackups && process.platform === 'darwin' && process.arch === 'arm64' && process.versions.node === '22.23.4';
  }

  canHotBackup(instanceId, rec = this.children.get(instanceId)) {
    return Boolean(this.allowHotBackups && rec?.hotBackupEligible && this.children.get(instanceId) === rec
      && !rec.stopping && !rec.hotBackupRecoveryRequired && rec.child.stdin?.writable);
  }

  writeConsole(instanceId, command, { actor = 'local-shell', requestId = null, expectedRec = null, hotOwner = null, onWritten } = {}) {
    if (typeof command !== 'string' || !command.trim() || command.length > 2000) throw ERRORS.BAD_REQUEST('command 不合法');
    this.#consoleInput(instanceId, { expectedRec, hotOwner }).write(`${command.replace(/[\r\n]+/g, ' ')}\n`, onWritten);
    this.audit.append({ instanceId, actor, action: 'instance.console', detail: { command }, requestId });
    return { accepted: true };
  }

  #consoleInput(instanceId, { expectedRec = null, hotOwner = null } = {}) {
    this.assertHotControl(instanceId, hotOwner);
    const current = this.children.get(instanceId);
    if (!current) throw ERRORS.INSTANCE_NOT_RUNNING();
    if (current.stopping) throw ERRORS.CONFLICT('正在停服，不能发送新命令', { code: 'INSTANCE_STOPPING' });
    if (expectedRec && current !== expectedRec) {
      throw new ApiError('STORAGE_HOT_PROCESS_CHANGED', '实例进程已替换，拒绝把 console 命令发给新进程', { status: 409 });
    }
    this.verifyIdentity(instanceId);
    if (!current.child.stdin?.writable || current.child.stdin.destroyed) throw ERRORS.INSTANCE_NOT_RUNNING();
    return current.child.stdin;
  }

  /**
   * Storage adapter bridge for hot snapshots. `quiesce` sends save-off then
   * save-all flush and waits for a matching console line; `release` always
   * restores save-on in the caller's finally block.
   */
  adapterFor(instanceId, options = {}) {
    const self = this;
    const saveOffTimeoutMs = options.saveOffTimeoutMs ?? 5000;
    const flushTimeoutMs = options.flushTimeoutMs ?? 60000;
    const saveOnTimeoutMs = options.saveOnTimeoutMs ?? 5000;
    // 绑定创建时的 spawned rec 与 identity；release/每条命令都复核，绝不把 save-on 发给替换进程。
    const rec = this.children.get(instanceId);
    if (!rec) throw ERRORS.INSTANCE_NOT_RUNNING();
    const row = this.db.prepare('SELECT pid, proc_start_text FROM instance_process WHERE instance_id = ?').get(instanceId);
    if (!row) throw ERRORS.INSTANCE_NOT_RUNNING();
    if (row.pid !== rec.child.pid) {
      throw ERRORS.PROCESS_IDENTITY_MISMATCH({ expected: row.pid, actual: rec.child.pid });
    }
    const state = { used: false, watchdog: null, attempted: false, release: null };
    const cancelQuiesce = new AbortController();
    const watchdogFailure = new AbortController();
    const watchdogUnavailable = () => new ApiError('STORAGE_HOT_WATCHDOG_FAILED', '热备保存恢复进程不可用', { status: 409 });
    const ownsControl = () => self.hotCritical.get(instanceId) === state;
    const releaseOwnership = () => {
      if (ownsControl()) self.hotCritical.delete(instanceId);
    };
    const capability = () => self.canHotBackup(instanceId, rec) ? 'hot' : 'unsupported';
    const command = (line, expect, timeoutMs, signal = null) => self.consoleCommand(instanceId, line, {
      expect: entry => isServerInfoMessage(entry, expect), timeoutMs, expectedRec: rec, hotOwner: state, signal,
    });
    const adapter = {
      capability,
      async quiesce({ signal = null } = {}) {
        if (state.used) {
          throw new ApiError('STORAGE_HOT_ADAPTER_USED', '该 hot adapter 已使用过，必须新建 adapter', { status: 409 });
        }
        state.used = true;
        if (capability() !== 'hot') {
          throw new ApiError('STORAGE_QUIESCE_UNSUPPORTED', '实例当前无法执行热备', { status: 409 });
        }
        if (self.hotCritical.has(instanceId)) {
          throw new ApiError('STORAGE_HOT_BUSY', '同一实例已有 hot quiesce 进行中，拒绝并发关键操作', { status: 409 });
        }
        self.hotCritical.set(instanceId, state);
        const signals = [cancelQuiesce.signal, watchdogFailure.signal];
        if (signal) signals.push(signal);
        const quiesceSignal = AbortSignal.any(signals);
        try {
          quiesceSignal.throwIfAborted();
          self.verifyIdentity(instanceId);
          // The unique missing function has no game effect. Its ACK drains
          // earlier console work before save ACKs can be attributed to this backup.
          const barrier = `mc001:hot_backup_${crypto.randomBytes(16).toString('hex')}`;
          const drained = await command(`function ${barrier}`, `Unknown function ${barrier}`, saveOffTimeoutMs, quiesceSignal);
          if (!drained.matched) {
            throw new ApiError('STORAGE_HOT_CONSOLE_UNCONFIRMED', '热备无法确认旧控制台命令已处理', { status: 409 });
          }
          try { state.watchdog = spawnHotBackupWatchdog(rec.child.stdin, { leaseMs: options.watchdogLeaseMs }); }
          catch { throw watchdogUnavailable(); }
          state.watchdog.failure.addEventListener('abort', () => {
            watchdogFailure.abort(watchdogUnavailable());
            if (state.attempted && !state.release) void adapter.release().catch(() => {});
          }, { once: true });
          if (!(await state.watchdog.waitUntilArmed())) throw watchdogUnavailable();
          quiesceSignal.throwIfAborted();
          if (!state.watchdog.isArmed()) throw watchdogUnavailable();
          state.attempted = true;
          const saveOff = await command('save-off', SAVE_OFF_ACK, saveOffTimeoutMs, quiesceSignal);
          if (!saveOff.matched) {
            throw new ApiError('STORAGE_SAVE_OFF_UNCONFIRMED', 'save-off 未确认，拒绝热快照', { status: 409 });
          }
          if (!state.watchdog.isArmed()) throw watchdogUnavailable();
          state.watchdog.startLease();
          const flush = await command('save-all flush', FLUSH_ACKS, flushTimeoutMs, quiesceSignal);
          if (!flush.matched) {
            throw new ApiError('STORAGE_FLUSH_UNCONFIRMED', 'save-all flush 未确认，拒绝热快照', { status: 409 });
          }
          if (!state.watchdog.isArmed()) throw watchdogUnavailable();
          return {
            evidence: flush.output.slice(0, 500),
            signal: watchdogFailure.signal,
            confirmations: {
              saveOff: { line: saveOff.line, seq: saveOff.seq },
              flush: { line: flush.line, seq: flush.seq },
            },
          };
        } catch (error) {
          try {
            await adapter.release();
          } catch (releaseError) {
            if (error instanceof Error) error.releaseError = String(releaseError?.message ?? releaseError);
          }
          throw error;
        }
      },
      release() {
        if (state.release) return state.release;
        if (!ownsControl()) return;
        cancelQuiesce.abort();
        state.release = (async () => {
          try {
            if (!state.attempted) {
              await state.watchdog?.rescue();
              return;
            }
            const saveOn = await command('save-on', SAVE_ON_ACK, saveOnTimeoutMs);
            if (!saveOn.matched) throw new ApiError('STORAGE_SAVE_ON_UNCONFIRMED', 'save-on 未确认', { status: 409 });
            if (!(await state.watchdog.disarm())) throw watchdogUnavailable();
          } catch (error) {
            rec.hotBackupRecoveryRequired = true;
            await state.watchdog?.rescue();
            throw error;
          } finally {
            releaseOwnership();
          }
        })();
        return state.release;
      },
    };
    return adapter;
  }

  async #confirmedSave(instanceId, rec, timeoutMs, signal) {
    const missing = { matched: false, timedOut: false, output: '' };
    const input = this.#consoleInput(instanceId, { expectedRec: rec });
    if (rec.saveFormat === FOLIA_SHUTDOWN || !rec.saveReady || rec.manualFlush) return missing;
    const proof = new SaveConfirmation(rec.saveFormat, this.logFramers.get(instanceId + ':stdout')?.hasPendingLine);
    const deadline = Date.now() + timeoutMs;
    let written = false;
    let failed = false;
    rec.manualFlush = proof;
    try {
      input.write(proof.commands, error => { written = !error; failed = Boolean(error); });
      this.audit.append({ instanceId, actor: 'local-shell', action: 'instance.console', detail: { command: 'save-all flush' } });
      while (Date.now() < deadline) {
        signal?.throwIfAborted();
        if (this.children.get(instanceId) !== rec || rec.stopping || rec.child.exitCode !== null ||
            rec.child.signalCode !== null || failed || proof.failed) return missing;
        if (written && proof.confirmed) return { matched: true, timedOut: false, output: proof.receipt };
        await new Promise(resolve => setTimeout(resolve, Math.min(50, deadline - Date.now())));
      }
      return { ...missing, timedOut: true };
    } finally {
      if (rec.manualFlush === proof) rec.manualFlush = null;
    }
  }

  async consoleCommand(instanceId, line, { expect = null, timeoutMs = 10000, expectedRec = null, hotOwner = null, signal = null } = {}) {
    signal?.throwIfAborted();
    if (!hotOwner && line === 'save-all flush') {
      expectedRec ??= this.requireChildren(instanceId);
      if (expectedRec.saveFormat) return this.#confirmedSave(instanceId, expectedRec, timeoutMs, signal);
    }
    const buffer = this.logBuffer(instanceId);
    // A burst may evict an ACK before the next process/abort check. Observe
    // only this buffer, retaining at most the reply tail and the first match.
    const collected = [];
    let match = null;
    let failure = null;
    const unsubscribe = buffer.observe(entry => {
      if (match || failure) return;
      collected.push(entry.line);
      if (collected.length > MAX_CONSOLE_REPLY_LINES) collected.shift();
      if (!expect || entry.truncated || entry.stream !== 'stdout') return;
      try {
        if (typeof expect === 'function' ? expect(entry.line) : expect.test(entry.line)) match = entry;
      } catch (error) {
        failure = error;
      }
    });
    try {
      this.writeConsole(instanceId, line, { expectedRec, hotOwner });
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        signal?.throwIfAborted();
        if (expectedRec && this.children.get(instanceId) !== expectedRec) {
          if (!hotOwner) return { matched: false, timedOut: false, output: '' };
          throw new ApiError('STORAGE_HOT_PROCESS_CHANGED', '实例进程已替换，拒绝确认 console 命令', { status: 409 });
        }
        if (failure) throw failure;
        if (match) return { matched: true, output: collected.join('\n'), line: match.line, seq: match.seq, timedOut: false };
        await new Promise((r) => setTimeout(r, 100));
      }
      return { matched: false, output: collected.join('\n'), timedOut: true };
    } finally {
      unsubscribe();
    }
  }

  requireChildren(instanceId) {
    const rec = this.children.get(instanceId);
    if (!rec) throw ERRORS.INSTANCE_NOT_RUNNING();
    return rec;
  }

  verifyIdentity(instanceId) {
    const rec = this.children.get(instanceId);
    const row = this.db.prepare('SELECT pid, proc_start_text FROM instance_process WHERE instance_id = ?').get(instanceId);
    if (!rec || !row) throw ERRORS.INSTANCE_NOT_RUNNING();
    if (row.pid !== rec.child.pid) throw ERRORS.PROCESS_IDENTITY_MISMATCH({ expected: row.pid, actual: rec.child.pid });
    const current = readProcStartText(row.pid);
    if (!current) throw ERRORS.INSTANCE_NOT_RUNNING();
    if (row.proc_start_text && current !== row.proc_start_text) {
      throw ERRORS.PROCESS_IDENTITY_MISMATCH({ expected: row.proc_start_text, actual: current });
    }
  }

  onChunk(instanceId, stream, chunk, record = null) {
    const key = `${instanceId}:${stream}`;
    let framer = this.logFramers.get(key);
    if (!framer) {
      framer = new LogLineFramer();
      this.logFramers.set(key, framer);
    }
    const lines = framer.read(chunk);
    if (lines.length === 0) return;
    if (stream === 'stdout' && record?.saveFormat) {
      const stop = record.stopAttempt;
      const proof = stop ? (!stop.forced && stop.saveProof) : record.manualFlush;
      if (record.saveFormat !== FOLIA_SHUTDOWN && !record.saveReady && !record.stopping) {
        record.saveReady = lines.some(line => !line.truncated && isSaveReady(record.saveFormat, line.text));
      }
      if (proof) {
        for (const line of lines) proof.observe(line);
        if (stop) stop.saved = proof.confirmed;
      }
    }
    // Persist once per stdout chunk (or rotation boundary) before publishing.
    const entries = this.logBuffer(instanceId).appendBatch(stream, lines);
    for (const entry of entries) this.publishLog(instanceId, entry);
  }

  appendLog(instanceId, stream, line) {
    if (!line) return;
    this.publishLog(instanceId, this.logBuffer(instanceId).append(stream, line));
  }

  publishLog(instanceId, entry) {
    const { stream, line } = entry;
    this.bus.publish('log.line', entry, { instanceId });
    if (!entry.truncated && READY_PATTERN.test(line)) {
      const rec = this.children.get(instanceId);
      const ready = stream === 'stdout' && rec && classifyMigrationTrialStdout(line + '\n') === 'mc-ready';
      if (stream === 'stdout' && rec && !rec.joinReady && (ready || isSaveReady('vanilla', line) || isSaveReady('loader', line))) {
        rec.joinReady = true;
      }
      if (ready && rec.runId && rec.procStartText) {
        try { markGenerationReady(this.db, rec.runId, rec.child.pid, rec.startToken); }
        catch { this.bus.publish('process.recovery_required', { instanceId, reason: 'readiness_bookkeeping' }, { instanceId }); }
      }
      this.bus.publish('process.ready', { instanceId, evidence: line.slice(0, 200) }, { instanceId });
    }
  }

  onExit(instanceId, code, signal) {
    const rec = this.children.get(instanceId);
    const wasStopping = rec?.stopping === true;
    const unfinished = this.logFramers.get(`${instanceId}:stdout`)?.hasPendingLine ||
      this.logFramers.get(`${instanceId}:stderr`)?.hasPendingLine;
    this.children.delete(instanceId);
    this.logFramers.delete(`${instanceId}:stdout`);
    this.logFramers.delete(`${instanceId}:stderr`);
    const outcome = rec?.stopAttempt?.exitResult(code, signal);
    const state = outcome ? (outcome.state === 'failed' ? 'crashed' : 'stopped') : code === 0 ? 'stopped' : 'crashed';
    const reason = state === 'crashed' ? `exit code ${code}${signal ? ` signal ${signal}` : ''}`
      : outcome?.forced ? 'stop-forced'
        : outcome ? 'stop-save-' + outcome.save : null;
    let exitedAtMs;
    const writeState = () => {
      exitedAtMs = Date.now();
      this.instances.setState(instanceId, state, reason, exitedAtMs);
    };
    const exitLine = `process exited code=${code} signal=${signal ?? 'none'} state=${state}`;
    let logged = false;
    let cleanStop = null;
    if (rec?.runId && rec.procStartText && rec.generationStop?.delivered && code === 0 && signal === null && wasStopping
        && (!rec.saveFormat || outcome?.save === 'confirmed')) {
      // The final console append is the last manager write into the tree. Its
      // filesystem ctime gives a fence without scanning worlds at shutdown.
      const diskBefore = this.logBuffer(instanceId).info().disk;
      this.appendLog(instanceId, 'system', exitLine);
      logged = true;
      const diskAfter = this.logBuffer(instanceId).info().disk;
      if (diskBefore && diskAfter?.errors === diskBefore.errors) {
        try { cleanStop = captureGenerationCleanStop(rec.rootDir, rec.generationStop.requestedAtMs); }
        catch { /* Missing filesystem evidence does not prevent ordinary stop. */ }
      }
    }
    if (rec?.runId) {
      try {
        recordGenerationExit(this.db, instanceId, {
          runId: rec.runId, pid: rec.child.pid, startToken: rec.startToken,
        }, writeState, cleanStop);
      } catch {
        rec.stopAttempt?.complete({ ...outcome, stopped: false, state: 'failed', graceful: false, save: 'unconfirmed' });
        this.bus.publish('process.recovery_required', { instanceId, reason: 'exit_bookkeeping' }, { instanceId });
        return;
      }
    } else {
      this.db.prepare('DELETE FROM instance_process WHERE instance_id = ?').run(instanceId);
      releaseInstanceLock(this.db, instanceId, { pid: process.pid });
      writeState();
    }
    // Only a committed crash of this observed child qualifies. The manager's
    // own exit line must not evict the last game line from a small log ring.
    if (state === 'crashed' && rec && !outcome?.forced) {
      this.#recordCrash(instanceId, rec, reason, exitedAtMs, unfinished);
    }
    if (!logged) this.appendLog(instanceId, 'system', exitLine);
    rec?.stopAttempt?.complete(outcome);
    this.bus.publish('instance.state', { instanceId, state, code, signal, reason }, { instanceId });
  }
}

async function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(`sha256:${hash.digest('hex')}`));
  });
}

function processDefinitelyGone(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); }
  catch (error) { return error.code === 'ESRCH'; }
  return false;
}

function readProcStartText(pid) {
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8' }).trim() || null;
  } catch {
    return null;
  }
}
