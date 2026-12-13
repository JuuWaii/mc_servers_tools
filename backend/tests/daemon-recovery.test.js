import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceRepository } from '../db/repositories.js';
import { ProcessManager } from '../runtime/process-manager.js';
import { acquireDaemonLease } from '../server/daemon-lease.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-daemon-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('daemon lease excludes another OS process and recovers the marker after a crash', async (t) => {
  const dir = tempDir(t);
  const moduleUrl = new URL('../server/daemon-lease.js', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { acquireDaemonLease } from ${JSON.stringify(moduleUrl)};
    acquireDaemonLease(process.argv[1]);
    process.send('ready');
    setInterval(() => {}, 1000);
  `, dir], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const exited = once(child, 'exit');
  try {
    const ready = await Promise.race([once(child, 'message'), exited]);
    assert.equal(ready[0], 'ready');
    assert.throws(() => acquireDaemonLease(dir), { code: 'DAEMON_LOCKED' });
    child.kill('SIGKILL');
    await exited;
    const replacement = acquireDaemonLease(dir);
    replacement.release();
    assert.equal(fs.existsSync(path.join(dir, 'runtime', 'daemon.lock')), false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
});

test('ordinary recovery clears an exited JVM record and preserves a live unknown process', async (t) => {
  const dir = tempDir(t);
  const migrations = fileURLToPath(new URL('../db/migrations/', import.meta.url));
  const db = openDatabase(path.join(dir, 'test.sqlite'), migrations);
  try {
    const instances = new InstanceRepository(db);
    const exited = spawn(process.execPath, ['-e', '']);
    await once(exited, 'exit');
    for (const [id, pid] of [['exited', exited.pid], ['live', process.pid]]) {
      instances.insert({ id, name: id, core: 'vanilla', mcVersion: '1.21.4', rootDir: path.join(dir, id), state: 'running', createdAtMs: 1, updatedAtMs: 1 });
      db.prepare('INSERT INTO instance_process(instance_id,pid,start_token,bound_java_path,started_at_ms,boot_epoch) VALUES (?,?,?,?,?,?)')
        .run(id, pid, id, '/test/java', 1, 'previous-boot');
      db.prepare('INSERT INTO instance_lock(instance_id,owner_pid,owner_boot_id) VALUES (?,?,?)')
        .run(id, process.pid, 'previous-boot');
    }

    const manager = new ProcessManager({ db, instances, dataDir: dir,
      onGameActivity: () => assert.fail('detached records must not activate game download limits') });
    manager.reconcileOrdinaryProcesses();
    assert.equal(instances.get('exited').state, 'crashed');
    assert.equal(instances.get('live').state, 'running');
    assert.deepEqual(db.prepare('SELECT instance_id FROM instance_lock').all().map(row => row.instance_id), ['live']);
    assert.deepEqual(db.prepare('SELECT instance_id FROM instance_process').all().map(row => row.instance_id), ['live']);
    await assert.rejects(manager.start('live'), /无法连接原服务器控制台/);
    await assert.rejects(manager.stop('live'), /无法连接原服务器控制台/);
  } finally {
    db.close();
  }
});
