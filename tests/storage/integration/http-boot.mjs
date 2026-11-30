// 进程内真实 backend 装配 helper（真实 SQLite 迁移 + 真实 storage 路由；不启动 Minecraft）。
// 供 tests/storage/integration 新测试复用；临时 dataDir，不碰 dev/用户数据。
import path from 'node:path';
import { testDir } from '../helpers.mjs';
import { loadConfig } from '../../../backend/core/config.js';
import { openDatabase } from '../../../backend/db/database.js';
import { InstanceRepository, AuditRepository, RuntimeRepository, JavaBindingRepository } from '../../../backend/db/repositories.js';
import { EventBus } from '../../../backend/server/events.js';
import { createApp } from '../../../backend/server/app.js';
import { InstanceService } from '../../../backend/runtime/instance-service.js';
import { JavaService } from '../../../backend/runtime/java-service.js';
import { ProcessManager } from '../../../backend/runtime/process-manager.js';
import { OperationService } from '../../../backend/runtime/operations.js';
import { JavaInstaller } from '../../../backend/runtime/java-installer.js';
import { MigrationService } from '../../../backend/runtime/migration-service.js';
import { createTokenStore } from '../../../backend/auth/token.js';
import { InstanceMaintenance } from '../../../backend/runtime/maintenance.js';
import { InstanceLocks } from '../../../backend/runtime/instance-locks.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const MIGRATIONS = path.join(REPO_ROOT, 'backend/db/migrations');

export function bootTestBackend(label = 'http-boot', { backupsEnabled = true } = {}) {
  const root = testDir(label);
  const config = loadConfig({
    MC001_DATA_DIR: path.join(root, 'data'),
    MC001_PORT: '0',
    MC001_BACKUPS_ENABLED: backupsEnabled ? '1' : '0',
  });
  const db = openDatabase(config.dbFile, MIGRATIONS);
  const bus = new EventBus({ bufferSize: config.limits.eventBufferSize });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const runtimes = new RuntimeRepository(db);
  const bindings = new JavaBindingRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: config.dataDir, bindings });
  const javaService = new JavaService({ runtimes, bindings, instances, audit, bus, dataDir: config.dataDir });
  const migrationService = new MigrationService({ db, instances, bindings, audit, bus, dataDir: config.dataDir });
  const operations = new OperationService({ db, bus, audit });
  const javaInstaller = new JavaInstaller({ dataDir: config.dataDir, runtimes, audit, bus, operations });
  const processManager = new ProcessManager({ db, instances, bindings, audit, bus, dataDir: config.dataDir });
  const instanceMaintenance = new InstanceMaintenance();
  const instanceLocks = new InstanceLocks({ db, ownerPid: process.pid, bootId: 'test-boot', staleGraceMs: 50, leaseMs: 120000 });
  const services = { instances, audit, runtimes, bindings, instanceService, javaService, processManager, operations, javaInstaller, migrationService, translator: null, instanceMaintenance, instanceLocks };
  return { root, config, db, bus, instances, audit, instanceService, operations, instanceLocks, app: null, services };
}

export async function startApp(env, { scopes = ['read', 'operate', 'admin'], instanceIds = null, actor = 'admin', sessions = null } = {}) {
  const defs = sessions ?? [{ token: 'h'.repeat(32) + Math.random().toString(16).slice(2, 10), actor, scopes, instanceIds }];
  const tokenStore = createTokenStore(defs);
  env.app = createApp({ config: env.config, bus: env.bus, services: env.services, tokenStore, logger: { error: () => {}, info: () => {} } });
  await new Promise((resolve) => env.app.server.listen(0, '127.0.0.1', resolve));
  const port = env.app.server.address().port;
  return { token: defs[0].token, tokens: defs, base: `http://127.0.0.1:${port}` };
}

export async function closeApp(env) {
  try {
    env.app?.server?.close();
  } catch {
    /* 已关闭 */
  }
  try {
    env.db.close();
  } catch {
    /* 已关闭 */
  }
}

export async function httpJson(base, token, method, pathname, body) {
  const headers = { authorization: `Bearer ${token}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

export async function pollOperation(base, token, opId, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const res = await httpJson(base, token, 'GET', `/api/v1/operations/${opId}`);
    if (res.status !== 200) throw new Error(`operation ${opId} status ${res.status}`);
    last = res.body.operation;
    if (['succeeded', 'failed', 'cancelled'].includes(last.state)) return last;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`operation timeout ${opId}: ${JSON.stringify(last)}`);
}
