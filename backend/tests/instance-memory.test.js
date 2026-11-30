import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceRepository } from '../db/repositories.js';
import { InstanceMemory, macAvailableBytes } from '../runtime/instance-memory.js';

const migrations = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const MIB = 1024 * 1024;
const modern = { resolvedVersion: '25.0.1+8' };
const legacy = { resolvedVersion: '1.8.0_472' };

function store(t, { legacyProcess = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-memory-test-'));
  const file = path.join(dir, 'instances.sqlite');
  const priorMigrations = path.join(dir, 'migrations');
  fs.mkdirSync(priorMigrations);
  for (const name of fs.readdirSync(migrations).filter(name => !name.endsWith('_instance_memory.sql'))) {
    fs.copyFileSync(path.join(migrations, name), path.join(priorMigrations, name));
  }
  let db = openDatabase(file, priorMigrations);
  const instances = new InstanceRepository(db);
  const add = (id, core) => instances.insert({
    id, name: id, core, mcVersion: '1.25.0', rootDir: path.join(dir, id), state: 'stopped', createdAtMs: 1, updatedAtMs: 1,
  });
  const vanilla = add('vanilla-old', 'vanilla');
  const forge = add('forge-old', 'forge');
  if (legacyProcess) {
    db.prepare('INSERT INTO instance_process (instance_id, pid, start_token, bound_java_path, started_at_ms, proc_start_text) VALUES (?, ?, ?, ?, ?, ?)')
      .run(vanilla.id, process.pid, 'old-token', '/test/java', 1, 'known-process');
  }
  db.close();

  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const reopen = () => {
    if (db.isOpen) db.close();
    db = openDatabase(file, migrations);
    return new InstanceMemory({
      db,
      sampleHost: () => ({ totalMiB: 16384, availableMiB: 8192 }),
      sampleProcesses: () => new Map([[process.pid, { start: 'known-process', rssBytes: 320 * MIB }]]),
    });
  };
  return { reopen, vanilla, forge };
}

test('automatic memory parses macOS capacity without counting wired, active or compressed pages', () => {
  const stats = 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\n' +
    'Pages free:   100.\nPages active: 500.\nPages inactive:   200.\nPages wired down:  400.\n' +
    'Pages speculative:  25.\nPages stored in compressor: 2000.\n';
  assert.equal(macAvailableBytes(stats), 325 * 16384);
  assert.equal(macAvailableBytes(stats.replace('speculative', 'unknown')), null);
});

test('automatic memory reads upgraded settings, prices legacy processes and adapts to core and Java', (t) => {
  const { reopen, vanilla, forge } = store(t);
  const memory = reopen();
  const old = memory.inspect(vanilla, modern);
  assert.deepEqual(old.setting, { mode: 'auto' });
  assert.deepEqual(old.running, { mode: null, initialMiB: null, maxMiB: null, rssBytes: 320 * MIB });
  assert.equal(memory.inspect(vanilla, null).blocked, 'java-binding');
  const modernPlan = old.recommendation;
  const java8Plan = memory.inspect(vanilla, legacy).recommendation;
  assert.equal(modernPlan.maxMiB, 2048);
  assert.equal(java8Plan.maxMiB, 1536);
  const modded = memory.inspect(forge, modern);
  assert.equal(modded.budget.otherCommittedMiB, 4352);
  assert.ok(modded.recommendation.maxMiB >= 1536);
  assert.ok(modded.recommendation.nativeMiB > modernPlan.nativeMiB);
});

test('memory accepts exact manual boundaries, persists on reopen and fails closed below admission budget', (t) => {
  const { reopen, vanilla } = store(t);
  let memory = reopen();
  const below = { mode: 'manual', initialMiB: 127, maxMiB: 65536 };
  const above = { mode: 'manual', initialMiB: 128, maxMiB: 65537 };
  const decimal = { mode: 'manual', initialMiB: 128.5, maxMiB: 1024 };
  const string = { mode: 'manual', initialMiB: '128', maxMiB: 1024 };
  const extra = { mode: 'auto', maxMiB: 1024 };
  for (const bad of [below, above, decimal, string, extra]) {
    assert.throws(() => memory.set(vanilla.id, bad), { code: 'BAD_REQUEST' });
  }
  const limit = { mode: 'manual', initialMiB: 128, maxMiB: 65536 };
  memory.set(vanilla.id, limit);
  memory = reopen();
  assert.deepEqual(memory.inspect(vanilla, modern).setting, limit);
  assert.throws(() => memory.reserve(vanilla, modern), { code: 'INSTANCE_MEMORY_INSUFFICIENT' });
  memory.set(vanilla.id, { mode: 'manual', initialMiB: 128, maxMiB: 512 });
  // Heap 512 + non-heap 256 + 64 and a separate 1024 MiB system margin.
  memory.sampleHost = () => ({ totalMiB: 4096, availableMiB: 1856 });
  assert.equal(memory.reserve(vanilla, modern, { creditCurrentRss: false }).maxMiB, 512);
  memory.sampleHost = () => ({ totalMiB: 4096, availableMiB: 1855 });
  assert.equal(memory.inspect(vanilla, modern, { creditCurrentRss: false }).next, null);
  memory.set(vanilla.id, { mode: 'auto' });
  assert.deepEqual(reopen().inspect(vanilla, modern).setting, { mode: 'auto' });
});

test('pending admission counts against other instances before the child is persisted', (t) => {
  const { reopen, vanilla, forge } = store(t, { legacyProcess: false });
  const memory = reopen();
  memory.sampleHost = () => ({ totalMiB: 4096, availableMiB: 2700 });
  for (const id of [vanilla.id, forge.id]) memory.set(id, { mode: 'manual', initialMiB: 128, maxMiB: 768 });
  assert.ok(memory.inspect(forge, modern).next);
  const first = memory.reserve(vanilla, modern);
  assert.throws(() => memory.reserve(forge, modern), { code: 'INSTANCE_MEMORY_INSUFFICIENT' });
  memory.release(vanilla.id, { ...first });
  assert.throws(() => memory.reserve(forge, modern), { code: 'INSTANCE_MEMORY_INSUFFICIENT' });
  memory.release(vanilla.id, first);
  assert.equal(memory.reserve(forge, modern).maxMiB, 768);
});
