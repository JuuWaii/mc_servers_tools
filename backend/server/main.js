// Entry point: HTTP application and native desktop control for the daemon.
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { X509Certificate, createHash } from 'node:crypto';
import { loadConfig, VERSION } from '../core/config.js';
import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository, RuntimeRepository, JavaBindingRepository } from '../db/repositories.js';
import { EventBus } from './events.js';
import { createApp } from './app.js';
import { openDesktopControl } from './desktop-control.js';
import { acquireDaemonLease } from './daemon-lease.js';
import { TransferCenter } from '../sources/transfer-center.mjs';
import { createDownloadManagement } from '../sources/download-management.mjs';
import { reapDesktopImportStages } from '../imports/desktop-stages.mjs';
import { createDesktopEulaConsent } from '../runtime/desktop-eula-consent.js';
import { InstanceService } from '../runtime/instance-service.js';
import { JavaService } from '../runtime/java-service.js';
import { ProcessManager } from '../runtime/process-manager.js';
import { assertRestoreStartable, recoverRestores } from '../storage/restore-recovery.js';
import { openStorageRepository } from '../storage/repo.js';
import { STORAGE_ERRORS } from '../storage/errors.js';
import { recoverClones } from '../runtime/instance-clone.js';
import { OperationService } from '../runtime/operations.js';
import { MarketplaceAttempts } from '../sources/marketplace-attempts.mjs';
import { JavaInstaller } from '../runtime/java-installer.js';
import { JavaProvisioner } from '../runtime/java-provisioner.js';
import { createManagedMigrationOperations } from '../runtime/managed-migration-operations.js';
import { MigrationService } from '../runtime/migration-service.js';
import { ConfigService } from '../runtime/config-service.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { CoreReceiptStore } from '../runtime/core-receipts.js';
import { SchedulerService } from '../runtime/scheduler.js';
import { InstanceMaintenance } from '../runtime/maintenance.js';
import { MaintenanceCountdown } from '../runtime/maintenance-countdown.js';
import { activeOwnedTasks } from '../runtime/owned-task-processes.js';
import { generateToken, readTokenFile, writeTokenFile } from '../auth/token.js';
import { WatchService } from '../auth/watch.js';
import { WatchSampling } from '../runtime/watch-sampling.js';
import { SessionStore } from '../auth/sessions.js';
import { createDshBridgeTranslator } from '../ai/src/dsh-bridge.js';

const migrationsDir = fileURLToPath(new URL('../db/migrations/', import.meta.url));

const PANEL_TLS_DIR = 'panel-tls';
const PANEL_TLS_MAX_BYTES = 64 * 1024;

class StartupError extends Error {
  constructor(code, message = code) { super(message); this.name = 'StartupError'; this.code = code; }
}

function sha256Hex(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

/**
 * Read a bounded, owner-only TLS file without following symlinks or blocking on
 * special files. lstat and fstat (including inode/dev/nlink) are both checked;
 * no path is accepted from the environment.
 */
function readPanelTlsFile(file, { key, ownerUid }) {
  const unreadable = key ? 'PANEL_TLS_KEY_UNREADABLE' : 'PANEL_TLS_CERT_UNREADABLE';
  let before;
  try { before = fs.lstatSync(file); } catch { throw new StartupError(unreadable); }
  if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1 || before.uid !== ownerUid) {
    throw new StartupError(key ? 'PANEL_TLS_KEY_INVALID' : 'PANEL_TLS_CERT_INVALID');
  }
  if (!Number.isInteger(before.size) || before.size < 1 || before.size > PANEL_TLS_MAX_BYTES) throw new StartupError(key ? 'PANEL_TLS_KEY_SIZE' : 'PANEL_TLS_CERT_SIZE');
  if (key ? (before.mode & 0o077) !== 0 : (before.mode & 0o022) !== 0) throw new StartupError(key ? 'PANEL_TLS_KEY_MODE' : 'PANEL_TLS_CERT_MODE');
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)); }
  catch { throw new StartupError(unreadable); }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.uid !== ownerUid || st.dev !== before.dev || st.ino !== before.ino) {
      throw new StartupError(key ? 'PANEL_TLS_KEY_INVALID' : 'PANEL_TLS_CERT_INVALID');
    }
    if (st.size < 1 || st.size > PANEL_TLS_MAX_BYTES) throw new StartupError(key ? 'PANEL_TLS_KEY_SIZE' : 'PANEL_TLS_CERT_SIZE');
    if (key ? (st.mode & 0o077) !== 0 : (st.mode & 0o022) !== 0) throw new StartupError(key ? 'PANEL_TLS_KEY_MODE' : 'PANEL_TLS_CERT_MODE');
    const buffer = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < buffer.length) {
      const n = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (n <= 0) throw new StartupError(unreadable);
      offset += n;
    }
    const after = fs.fstatSync(fd);
    if (after.dev !== st.dev || after.ino !== st.ino || after.size !== st.size) {
      throw new StartupError(key ? 'PANEL_TLS_KEY_CHANGED' : 'PANEL_TLS_CERT_CHANGED');
    }
    return buffer.toString('utf8');
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

/**
 * Fatal preflight for the opt-in TLS panel listener. It runs before the daemon
 * opens its DB or listens. Disabled default: no file read and no new behaviour.
 */
function preparePanelTls(config) {
  if (!config.panelListenerEnabled) {
    // Product-configured grants require TLS. Existing direct-service fixtures
    // that do not go through main remain deliberately separate.
    if (config.panelCredentialsEnabled) throw new StartupError('PANEL_TLS_REQUIRED', 'MC001_PANEL_CREDENTIALS=1 requires MC001_PANEL_LISTENER=1');
    return null;
  }
  if (!config.panelCredentialsEnabled) throw new StartupError('PANEL_CREDENTIALS_DISABLED', 'panel listener requires MC001_PANEL_CREDENTIALS=1');
  if (config.remoteEnabled) throw new StartupError('PANEL_REMOTE_FORBIDDEN', 'panel listener is local-only; MC001_REMOTE must be off');
  if (config.host !== '127.0.0.1') throw new StartupError('PANEL_LOOPBACK_REQUIRED');
  const ownerUid = process.getuid?.();
  if (!Number.isInteger(ownerUid)) throw new StartupError('PANEL_OWNER_CHECK_UNAVAILABLE');
  const dir = path.join(config.dataDir, PANEL_TLS_DIR);
  let dirStat;
  try { dirStat = fs.lstatSync(dir); } catch { throw new StartupError('PANEL_TLS_DIR_MISSING'); }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || dirStat.uid !== ownerUid || (dirStat.mode & 0o022) !== 0) {
    throw new StartupError('PANEL_TLS_DIR_INVALID');
  }
  try {
    const canonicalDataDir = fs.realpathSync(config.dataDir);
    if (fs.realpathSync(dir) !== path.join(canonicalDataDir, PANEL_TLS_DIR)) throw new StartupError('PANEL_TLS_DIR_NONCANONICAL');
  } catch (error) {
    if (error instanceof StartupError) throw error;
    throw new StartupError('PANEL_TLS_DIR_INVALID');
  }
  const cert = readPanelTlsFile(path.join(dir, 'server.crt'), { key: false, ownerUid });
  const key = readPanelTlsFile(path.join(dir, 'server.key'), { key: true, ownerUid });
  // Keep TLS off the default loopback HTTP path. An enabled panel must
  // still validate the key pair before opening the database or listening.
  try { process.getBuiltinModule('node:tls').createSecureContext({ cert, key }); }
  catch { throw new StartupError('PANEL_TLS_INVALID'); }
  let leafSpkiSha256;
  try {
    const x509 = new X509Certificate(cert);
    leafSpkiSha256 = sha256Hex(x509.publicKey.export({ type: 'spki', format: 'der' }));
  } catch { throw new StartupError('PANEL_TLS_INVALID'); }
  return { cert, key, leafSpkiSha256, dir };
}

/**
 * One-time durable safety migration in a SQLite transaction. The singleton
 * panel_tls_mode row is the only marker (never a file): legacy active tokens
 * and unused one-time codes are revoked atomically, then the marker commits.
 */
function migratePanelTlsMode(config, db, audit) {
  if (!config.panelListenerEnabled) return { migrated: false };
  let existing;
  try { existing = db.prepare('SELECT id, mode FROM panel_tls_mode WHERE id = 1').get(); }
  catch { throw new StartupError('PANEL_TLS_MIGRATION_SCHEMA'); }
  if (existing !== undefined) return { migrated: false, mode: existing.mode };
  const at = Date.now();
  let revokedCount = 0;
  try {
    db.exec('BEGIN IMMEDIATE');
    const result = db.prepare(`UPDATE panel_credential SET revoked_at_ms = ?
      WHERE revoked_at_ms IS NULL AND (token_hash IS NOT NULL OR used_at_ms IS NULL)`).run(at);
    revokedCount = result.changes;
    db.prepare('INSERT INTO panel_tls_mode (id, mode, migrated_at_ms, revoked_count) VALUES (1, ?, ?, ?)').run('tls-v1', at, revokedCount);
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw new StartupError('PANEL_TLS_MIGRATION_FAILED');
  }
  try {
    audit?.append?.({ actor: 'daemon', action: 'panel.tls.migration', detail: { revokedCount }, requestId: null });
  } catch { /* migration is durable; audit is best effort */ }
  return { migrated: true, mode: 'tls-v1', revokedCount };
}

let daemonLease;

async function main() {
  const config = loadConfig();
  daemonLease = acquireDaemonLease(config.dataDir);
  const translator = config.ai.dshBridgeOrigin ? createDshBridgeTranslator({
    origin: config.ai.dshBridgeOrigin,
    token: process.env[config.ai.dshBridgeTokenEnv],
  }) : null;
  const panelTls = preparePanelTls(config);
  config.panelTlsOnly = config.panelListenerEnabled === true;
  const token = config.token ?? readTokenFile(config.tokenFile) ?? generateToken();
  if (!config.token) writeTokenFile(config.tokenFile, token);

  const db = openDatabase(config.dbFile, migrationsDir);
  const bus = new EventBus({ bufferSize: config.limits.eventBufferSize });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const runtimes = new RuntimeRepository(db);
  const bindings = new JavaBindingRepository(db);
  const javaRoots = (process.env.MC001_JAVA_ROOTS ?? '')
    .split(':')
    .map((p) => p.trim())
    .filter(Boolean);
  const javaService = new JavaService({ runtimes, bindings, instances, audit, bus, dataDir: config.dataDir, javaRoots });
  const instanceLocks = new InstanceLocks({
    db, ownerPid: process.pid, bootId: String(Date.now()),
    // Do not retire or replace an instance root under a pending world swap.
    beforeAcquire(id, purpose) {
      if (purpose === 'delete' || purpose === 'core-write') assertRestoreStartable(db, id);
    },
  });
  const coreReceipts = new CoreReceiptStore({ db, locks: instanceLocks, installerVersion: VERSION });
  const migrationService = new MigrationService({ db, instances, bindings, audit, bus, dataDir: config.dataDir, locks: instanceLocks, legacyDirectoryConfirm: false });
  const configService = new ConfigService({ instances, audit, bus, locks: instanceLocks });
  await configService.recoverPendingPortChanges(new InstanceLocks({ db, staleGraceMs: 0 }));
  const transfers = new TransferCenter(config.dataDir);
  // A damaged checkpoint directory must not block access to existing worlds.
  // An unavailable store leaves the normal verified single stream enabled.
  await transfers.initialize().catch(() => {});
  const tokenStore = new SessionStore({ db, staticToken: token });
  const operations = new OperationService({ db, bus, audit, transfers,
    ownsLocalAttempt: (sessionId, instanceId) => tokenStore.staticStore.canMaintain(sessionId, instanceId) });
  const marketplaceAttempts = new MarketplaceAttempts({ db, operations, instances });
  marketplaceAttempts.reconcileInterrupted();
  operations.reconcileInterruptedMigrations();
  operations.reconcileInterruptedLoaderInstalls();
  operations.reconcileInterruptedFabricPreparations();
  operations.reconcileInterruptedJavaProvision();
  operations.reconcileInterruptedLibraryDownloads();
  await recoverClones(db, config.dataDir);
  const managedMigrations = createManagedMigrationOperations({
    db, instances, bindings, runtimes, coreReceipts, instanceLocks, operations, audit, dataDir: config.dataDir, migrationService,
  });
  const jdkArchiveRoots = (process.env.MC001_JDK_ARCHIVE_ROOTS ?? '')
    .split(':')
    .map((p) => p.trim())
    .filter(Boolean);
  const javaInstaller = new JavaInstaller({ dataDir: config.dataDir, runtimes, audit, bus, operations, archiveRoots: jdkArchiveRoots });
  const javaProvisioner = new JavaProvisioner({ javaService, javaInstaller, operations, locks: instanceLocks });
  const processManager = new ProcessManager({ db, instances, bindings, audit, bus, dataDir: config.dataDir,
    allowHotBackups: config.backupsEnabled && config.allowHotBackups, locks: instanceLocks, coreReceipts,
    onGameActivity: active => transfers.setGameActive(active) });
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: config.dataDir, bindings,
    saveRestriction: instance => processManager.saveRestriction(instance) });
  processManager.reconcileOrdinaryProcesses();
  let runtimeServices = null;
  const storageProvider = async () => {
    const { getStorageService } = await import('../storage/bootstrap.js').catch(() => { throw STORAGE_ERRORS.MODULE_UNAVAILABLE(); });
    return getStorageService({ services: runtimeServices, config, bus });
  };
  const instanceMaintenance = new InstanceMaintenance();
  const scheduler = new SchedulerService({ db, instances, processManager, audit, bus, storageProvider, maintenance: instanceMaintenance, locks: instanceLocks, lockWaitMs: 5000, snapshotsEnabled: config.backupsEnabled });
  let app;
  let panelListener = null;
  let panelAddress = null;

  async function closePanelListener() {
    if (panelListener === null) return;
    const listener = panelListener;
    panelListener = null;
    let timer = null;
    try {
      await Promise.race([
        listener.close(),
        new Promise((resolve) => { timer = setTimeout(resolve, 3000); timer.unref?.(); }),
      ]);
    } catch { /* force shutdown continues */ } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  let closing = false;
  let panelRequests = 0;

  async function shutdownAll(reason) {
    if (closing) return { ok: false, reason: 'shutdown-in-progress' };
    closing = true;
    services.maintenanceCountdown.shutdown();
    sampling.stop();
    scheduler.stop();
    const report = { ok: false, daemonPid: process.pid, servers: [], tasks: [], taskProcesses: [], unverified: [] };
    const actor = reason === 'desktop' ? 'local-desktop' : 'local-signal';
    const record = () => {
      try { audit.append({ actor, action: 'daemon.shutdown', detail: report, requestId: null }); }
      catch { /* An audit failure must not return an incorrect exit result. */ }
    };
    let committed = false;
    try {
      const taskProcesses = new Set(activeOwnedTasks());
      const tasks = operations.beginShutdown();
      const drainUntil = Date.now() + 35000;
      for (;;) {
        for (const task of activeOwnedTasks()) taskProcesses.add(task);
        if (!tasks.some(op => !op.settled) && !scheduler.active && !scheduler.ticking && !services.maintenanceCountdown.active && !panelRequests
            && !app.activeRequests() && ![...taskProcesses].some(task => !task.exited)) break;
        if (Date.now() >= drainUntil) {
          report.reason = 'tasks-still-running';
          report.activeWork = { scheduler: scheduler.active, http: panelRequests + app.activeRequests() };
          break;
        }
        await delay(40);
      }
      report.tasks = tasks.map(op => ({ operationId: op.id, kind: op.kind, state: op.state, settled: Boolean(op.settled) }));
      report.taskProcesses = [...taskProcesses].map(task => ({ ...task, ownership: 'owned' }));
      if (report.reason) return report;

      report.servers = await Promise.all([...processManager.children.entries()].map(async ([instanceId, child]) => {
        const instance = instances.get(instanceId);
        const base = { instanceId, name: instance?.name ?? instanceId, pid: child.child.pid, ownership: 'owned' };
        try {
          const result = await processManager.stop(instanceId, { gracefulOnly: true }, { actor });
          const port = await processManager.portStatus(instanceId);
          return { ...base, ...result, configuredPort: port.configuredPort, listener: port.listener };
        } catch (error) {
          const reason = error?.code ?? 'stop-failed';
          const exited = child.child.exitCode !== null || child.child.signalCode !== null;
          const ownership = !exited && ['PROCESS_IDENTITY_MISMATCH', 'INSTANCE_NOT_RUNNING'].includes(reason)
            ? 'unverified' : base.ownership;
          return { ...base, ownership, stopped: exited, graceful: false, save: 'unconfirmed', reason };
        }
      }));
      processManager.reconcileOrdinaryProcesses();
      const leftover = db.prepare(`
        SELECT instance_id AS instanceId, pid, 'server' AS kind FROM instance_process
        UNION ALL
        SELECT instance_id AS instanceId, trial_pid AS pid, 'migration-trial' AS kind FROM instance_migration WHERE trial_pid IS NOT NULL
        UNION ALL
        SELECT g.instance_id AS instanceId, g.pid, 'generation-launch' AS kind FROM instance_generation_launch g
          WHERE g.state IN ('spawning','running')
          AND NOT EXISTS (SELECT 1 FROM instance_process p WHERE p.instance_id=g.instance_id AND p.pid=g.pid)
      `).all();
      report.unverified = leftover.filter(({ instanceId, pid, kind }) => {
        if (kind === 'server' && processManager.children.get(instanceId)?.child.pid === pid) return false;
        return true;
      });
      if (report.servers.some(server => !server.stopped) || processManager.children.size || report.unverified.length) {
        report.reason = 'process-exit-unconfirmed';
        return report;
      }

      await closePanelListener();
      if (app.server.listening) {
        await new Promise(resolve => { app.server.close(resolve); app.server.closeAllConnections?.(); });
      }
      report.ok = true;
      record();
      db.close();
      daemonLease.release();
      committed = true;
      return report;
    } catch {
      report.ok = false;
      report.reason = 'shutdown-failed';
      return report;
    } finally {
      if (!committed) {
        record();
        operations.resumeAfterShutdown();
        scheduler.start();
        closing = false;
        sampling.wake();
      }
    }
  }

  const downloadManagement = createDownloadManagement({ dataDir: config.dataDir, db, instances, runtimes, coreReceipts, audit, operations });
  const services = { instances, audit, runtimes, bindings, instanceService, javaService, javaProvisioner, processManager, instanceLocks, coreReceipts, operations, marketplaceAttempts, javaInstaller, migrationService, managedMigrations, configService, translator, scheduler, instanceMaintenance, downloadManagement, isClosing: () => closing };
  const sampling = new WatchSampling({ instances, processManager, closing: () => closing,
    demand: () => services.watch.samplingPlan() });
  services.watch = new WatchService({ instances, processManager, onIssue: () => sampling.wake() });
  services.maintenanceCountdown = new MaintenanceCountdown({
    processManager, tokenStore, maintenance: instanceMaintenance, bus, isClosing: services.isClosing,
  });
  runtimeServices = services;
  let restoreRecoveryLocks;
  await recoverRestores({
    repo: openStorageRepository(db), now: Date.now,
    loadContext: async () => (await storageProvider()).restores,
    withInstanceLock(instanceId, recover) {
      restoreRecoveryLocks ??= new InstanceLocks({ db, staleGraceMs: 0 });
      return restoreRecoveryLocks.withLock(instanceId, { purpose: 'storage-write', waitMs: 0 }, recover);
    },
  });

  let panelReady = false;
  if (panelTls !== null) {
    try {
      const [{ createPanelCredentialService }, { createPanelCredentialRoutes }, { createPanelListener }] = await Promise.all([
        import('../auth/panel-credentials.js'), import('../auth/panel-credential-routes.js'), import('../auth/panel-listener.js'),
      ]);
      services.panelCredentials = createPanelCredentialService({
        db, isInstanceAllowed: (instanceId) => instanceService.authorize(instanceId), audit,
      });
      const panelRoutes = createPanelCredentialRoutes({
        config, tokenStore, services, maxBodyBytes: config.limits.maxBodyBytes,
      });
      const gatedPanelRoutes = async (req, res, url, requestId) => {
        if (!panelReady || closing) {
          res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-request-id': requestId });
          res.end(JSON.stringify({ error: { code: closing ? 'DAEMON_CLOSING' : 'PANEL_STARTING', requestId } }));
          return true;
        }
        panelRequests++;
        try { return await panelRoutes(req, res, url, requestId); }
        finally { panelRequests--; }
      };
      panelListener = createPanelListener({ enabled: true, cert: panelTls.cert, key: panelTls.key, panelRoutes: gatedPanelRoutes });
      panelAddress = await panelListener.listen({ port: config.panelListenerPort });
    } catch (error) {
      try { await panelListener?.close(); } catch { /* ignore */ }
      try { db.close(); } catch { /* ignore */ }
      throw error;
    }
  }

  try { app = createApp({ config, bus, services, tokenStore }); }
  catch (error) {
    await closePanelListener();
    try { db.close(); } catch { /* ignore */ }
    throw error;
  }

  const bindApp = () => new Promise((resolve, reject) => {
    const onError = (error) => { app.server.off('listening', onListening); reject(error); };
    const onListening = () => { app.server.off('error', onError); resolve(); };
    app.server.once('error', onError);
    app.server.once('listening', onListening);
    app.server.listen(config.port, config.host);
  });

  try {
    // Bind BOTH listeners first; only then run the one-time credential/code
    // migration. A bind failure must not revoke anything.
    await bindApp();
    if (process.platform === 'darwin' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(config.shellNonce ?? '')) {
      await reapDesktopImportStages(config.dataDir).catch(() => {});
      await openDesktopControl({
        dataDir: config.dataDir, nonce: config.shellNonce, shutdown: shutdownAll, exit: () => process.exit(0),
        glance: { tokenStore, instances, processManager, sampling, transfers,
          maintenanceCountdown: services.maintenanceCountdown, isClosing: () => closing },
        directoryRequest: async ({ stageId, sessionToken }, signal) => {
          const { inspectDesktopImportDirectory } = await import('../imports/routes.mjs');
          return inspectDesktopImportDirectory({
            dataDir: config.dataDir, stageId, signal,
            session: typeof sessionToken === 'string' ? tokenStore.verify(`Bearer ${sessionToken}`) : null,
          });
        },
        revealDownload: ({ resource, sessionToken }) => {
          if (closing) throw new Error('DAEMON_CLOSING');
          const session = typeof sessionToken === 'string' ? tokenStore.verify(`Bearer ${sessionToken}`) : null;
          return downloadManagement.desktopPath(resource, session);
        },
        eulaRequest: createDesktopEulaConsent({ db, instances, locks: instanceLocks, audit, tokenStore, dataDir: config.dataDir, isClosing: () => closing }),
      });
    }
    if (panelTls !== null) migratePanelTlsMode(config, db, audit);
    panelReady = true;
  } catch (error) {
    await closePanelListener();
    try { app.server.close(); } catch { /* not listening */ }
    try { db.close(); } catch { /* ignore */ }
    throw error;
  }

  scheduler.start();
  const port = app.server.address().port;
  console.log(`mc001 backend v${VERSION} listening on http://${config.host}:${port}`);
  console.error(`[mc001] session token file (0600): ${config.tokenFile}`);
  console.error('[mc001] SQLite via node:sqlite is EXPERIMENTAL in Node 22; see docs/adr/0002.');
  console.error(`[mc001] data dir: ${config.dataDir}`);
  try {
    const lstart = execFileSync('ps', ['-p', String(process.pid), '-o', 'lstart='], { encoding: 'utf8' }).trim();
    const identity = {
      pid: process.pid,
      cwd: process.cwd(),
      entry: 'server/main.js',
      exe: process.execPath,
      lstart,
      port,
      nonce: config.shellNonce,
      startedAtMs: Date.now(),
      ...(panelListener !== null && panelAddress !== null ? {
        panel: {
          url: `https://127.0.0.1:${panelAddress.port}`,
          listenerPort: panelAddress.port,
          leafSpkiSha256: panelTls.leafSpkiSha256,
        },
      } : {}),
    };
    fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(config.dataDir, 'daemon.json'), JSON.stringify(identity, null, 2) + '\n', { mode: 0o600 });
  } catch { console.error('[mc001] failed to write daemon identity'); }

  const stopForSignal = async signal => {
    const result = await shutdownAll(signal);
    if (result.ok) process.exit(0);
    if (result.reason !== 'shutdown-in-progress') console.error('[mc001] shutdown incomplete:', result.reason);
  };
  process.on('SIGINT', () => { void stopForSignal('SIGINT'); });
  process.on('SIGTERM', () => { void stopForSignal('SIGTERM'); });
}

main().catch((error) => {
  try { daemonLease?.release(); } catch { /* The OS also releases the lease on exit. */ }
  // Startup diagnostics are code-only: never raw paths, key material or DB text.
  console.error('[mc001] startup failed:', error?.code ?? 'STARTUP_FAILED');
  process.exit(1);
});
