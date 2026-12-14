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
  assert.equal(memory.inspect(vanilla, null).capacity, null);
  const modernPlan = old.recommendation;
  const java8Plan = memory.inspect(vanilla, legacy).recommendation;
  assert.equal(modernPlan.maxMiB, 2048);
  assert.equal(java8Plan.maxMiB, 1536);
  assert.equal(old.capacity.requestedMiB, 2560);
  assert.equal(old.capacity.shortfallMiB, 0);
  assert.equal(memory.inspect(vanilla, legacy).capacity.requestedMiB, 1984);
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
  assert.equal(memory.inspect(vanilla, modern).capacity.requestedMiB, 73984);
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
  const waiting = memory.inspect(forge, modern);
  assert.equal(waiting.budget.otherCommittedMiB, 1120);
  assert.equal(waiting.capacity.maxFittingHeapMiB, null);
  assert.equal(waiting.capacity.shortfallMiB, 820);
  assert.throws(() => memory.reserve(forge, modern), { code: 'INSTANCE_MEMORY_INSUFFICIENT' });
  memory.release(vanilla.id, { ...first });
  assert.throws(() => memory.reserve(forge, modern), { code: 'INSTANCE_MEMORY_INSUFFICIENT' });
  memory.release(vanilla.id, first);
  assert.equal(memory.inspect(forge, modern).capacity.shortfallMiB, 0);
  assert.equal(memory.reserve(forge, modern).maxMiB, 768);
});

test('maximum manual heap is the exact admission boundary across profiles, rounding steps and both limits', t => {
  const { reopen, vanilla } = store(t, { legacyProcess: false });
  const memory = reopen();
  let budgetMiB;
  memory.sampleHost = () => ({ totalMiB: 131072, availableMiB: budgetMiB + 1024 });
  for (const [core, binding, minimum, preferred, native] of [
    ['vanilla', modern, 512, 2048, 256], ['vanilla', legacy, 384, 1536, 256],
    ['fabric', modern, 512, 2048, 320], ['fabric', legacy, 384, 1536, 320],
    ['paper', modern, 768, 3072, 384], ['purpur', modern, 768, 3072, 384],
    ['folia', modern, 1024, 3072, 448], ['forge', modern, 1536, 4096, 512],
    ['neoforge', modern, 1536, 4096, 512],
  ]) {
    const instance = { ...vanilla, core };
    const required = m => m + native + Math.ceil(m / 8);
    const budgets = new Set([0, native, required(128) - 1, required(minimum) - 1, required(minimum),
      required(preferred) * 2, required(65536) - 1, required(65536), 100000]);
    for (let m = 128; m < 145; m++) {
      budgets.add(required(m));
      budgets.add(required(m) + 1);
    }
    for (budgetMiB of budgets) {
      const { capacity, budget, recommendation, next } = memory.inspect(instance, binding);
      assert.equal(budget.budgetMiB, budgetMiB);
      assert.equal(capacity.minimumHeapMiB, minimum);
      assert.equal(capacity.preferredHeapMiB, preferred);
      assert.equal(capacity.baseNativeMiB, native);
      assert.equal(capacity.minimumRequiredMiB, required(minimum));
      assert.equal(capacity.requestedMiB, required(recommendation?.maxMiB ?? minimum));
      assert.equal(capacity.shortfallMiB, Math.max(0, required(minimum) - budgetMiB));
      assert.equal(Boolean(next), required(minimum) <= budgetMiB);
      for (const value of Object.values(capacity)) {
        if (value !== null) assert.ok(Number.isSafeInteger(value) && value >= 0);
      }
      const max = capacity.maxFittingHeapMiB;
      if (max === null) {
        assert.ok(required(128) > budgetMiB);
      } else {
        assert.ok(max >= 128 && max <= 65536 && required(max) <= budgetMiB);
        assert.ok(max === 65536 || required(max + 1) > budgetMiB);
      }
    }
  }
});

test('a verified running instance credits only its own reclaimable whole MiB and admission resamples', t => {
  const { reopen, vanilla } = store(t);
  const memory = reopen();
  memory.sampleHost = () => ({ totalMiB: 4096, availableMiB: 1536 });
  memory.sampleProcesses = () => new Map([[process.pid, { start: 'known-process', rssBytes: 321 * MIB - 1 }]]);
  const preview = memory.inspect(vanilla, modern);
  assert.equal(preview.budget.budgetMiB, 832);
  assert.equal(preview.capacity.shortfallMiB, 0);
  assert.equal(preview.capacity.maxFittingHeapMiB, 512);
  const options = { creditCurrentRss: false };
  assert.equal(memory.inspect(vanilla, modern, options).capacity.shortfallMiB, 320);
  assert.throws(() => memory.reserve(vanilla, modern, options), { code: 'INSTANCE_MEMORY_INSUFFICIENT' });
  memory.sampleProcesses = () => new Map([[process.pid, { start: 'reused', rssBytes: 321 * MIB }]]);
  assert.equal(memory.inspect(vanilla, modern).capacity.shortfallMiB, 320);
  memory.sampleHost = () => ({ totalMiB: 4096, availableMiB: 1856 });
  assert.deepEqual(memory.reserve(vanilla, modern, options), preview.next);
});

test('preview agrees with ordered real reservations across both capacity limits without consuming them', t => {
  const { reopen, vanilla, forge } = store(t, { legacyProcess: false });
  const memory = reopen();
  const repo = new InstanceRepository(memory.db);
  const add = core => repo.insert({ ...forge, id: core, name: core, core });
  const selection = [forge, vanilla, ...['neoforge', 'paper', 'fabric', 'purpur', 'folia'].map(add)]
    .map(instance => ({ instance, binding: ['vanilla', 'fabric'].includes(instance.core) ? legacy : modern }));
  memory.set(forge.id, { mode: 'manual', initialMiB: 129, maxMiB: 1537 });
  memory.set('paper', { mode: 'manual', initialMiB: 128, maxMiB: 128 });
  const options = { creditCurrentRss: false };
  for (const availableMiB of [0, 1024, 1711, 1712, 3265, 3266, 5504, 9000, 16384, 65536]) {
    memory.sampleHost = () => ({ totalMiB: availableMiB === 65536 ? 65536 : 16384, availableMiB });
    for (const order of [selection, selection.toReversed()]) {
      const result = memory.preview(order);
      const reserved = [];
      let remaining = result.budget.budgetMiB;
      for (const [i, { instance, binding }] of order.entries()) {
        const row = result.items[i];
        const actual = memory.inspect(instance, binding, options);
        assert.equal(row.instanceId, instance.id);
        assert.equal(row.budgetMiB, remaining);
        assert.equal(row.budgetMiB, actual.budget.budgetMiB);
        assert.equal(row.shortfallMiB, actual.capacity.shortfallMiB);
        assert.equal(row.minimumRequiredMiB, actual.capacity.minimumRequiredMiB);
        assert.equal(row.requestedMiB, actual.capacity.requestedMiB);
        assert.equal(row.requestedMiB, row.maxMiB + row.nativeMiB);
        if (row.status === 'fits') {
          const heap = memory.reserve(instance, binding, options);
          reserved.push([instance.id, heap]);
          const { mode, initialMiB, maxMiB, nativeMiB } = row;
          assert.deepEqual(heap, { mode, initialMiB, maxMiB, nativeMiB });
          remaining -= row.requestedMiB;
        } else {
          assert.equal(row.status, 'insufficient-memory');
          assert.throws(() => memory.reserve(instance, binding, options), { code: 'INSTANCE_MEMORY_INSUFFICIENT' });
        }
        assert.equal(row.remainingMiB, remaining);
      }
      assert.equal(result.remainingMiB, remaining);
      for (const [id, heap] of reserved) memory.release(id, heap);
    }
  }
});

test('Forge pair: balance funds all automatic minima or none, then steps fairly without replacing manual settings', t => {
  const { reopen, vanilla, forge } = store(t, { legacyProcess: false });
  const memory = reopen();
  const neo = { ...vanilla, core: 'neoforge' };
  const preview = (budget, order = [forge, neo]) => {
    memory.sampleHost = () => ({ totalMiB: 16384, availableMiB: budget + 1024 });
    return memory.preview(order.map(instance => ({ instance, binding: modern })));
  };
  const low = preview(4479);
  assert.deepEqual(low.items.map(row => [row.status, row.maxMiB, row.nativeMiB, row.shortfallMiB]),
    [['fits', 1536, 704, 0], ['insufficient-memory', 1536, 704, 1]]);
  assert.equal(low.remainingMiB, 2239);
  assert.deepEqual(low.balanced, { count: 2, minimumRequiredMiB: 4480, shortfallMiB: 1, remainingMiB: null, items: [] });
  const exact = preview(4480);
  assert.equal(exact.remainingMiB, 0);
  assert.equal(exact.balanced.remainingMiB, 0);
  assert.deepEqual(exact.balanced.items.map(row => row.requestedMiB), [2240, 2240]);

  memory.set(forge.id, { mode: 'manual', initialMiB: 1536, maxMiB: 3073 });
  const mixed = preview(4705);
  assert.deepEqual(mixed.items.map(row => [row.mode, row.maxMiB, row.requestedMiB, row.shortfallMiB]),
    [['manual', 3073, 3970, 0], ['auto', 1536, 2240, 1505]]);
  assert.deepEqual(mixed.balanced, { count: 2, minimumRequiredMiB: 4480, shortfallMiB: 0, remainingMiB: 9, items: [
    { instanceId: forge.id, initialMiB: 832, maxMiB: 1664, nativeMiB: 720, requestedMiB: 2384 },
    { instanceId: neo.id, initialMiB: 768, maxMiB: 1600, nativeMiB: 712, requestedMiB: 2312 },
  ] });
  assert.deepEqual(preview(4705, [neo, forge]).balanced.items.map(row => [row.instanceId, row.maxMiB]),
    [[neo.id, 1664], [forge.id, 1600]]);
  assert.equal(preview(4705).items[0].maxMiB, 3073);
  const capped = preview(12000, [vanilla, forge]).balanced;
  assert.deepEqual(capped.items.map(row => row.maxMiB), [2048, 4096]);
  assert.equal(capped.remainingMiB, 4320);
});

test('preview counts legacy RSS and a pending replacement only once, plus a separate pending start', t => {
  const { reopen, vanilla, forge } = store(t);
  const memory = reopen();
  memory.set(vanilla.id, { mode: 'manual', initialMiB: 128, maxMiB: 4096 });
  memory.set(forge.id, { mode: 'manual', initialMiB: 128, maxMiB: 768 });
  const restart = memory.reserve(vanilla, modern);
  const start = memory.reserve(forge, modern);
  const read = () => memory.preview([vanilla, forge].map(instance => ({ instance, binding: modern })));
  const sample = read();
  assert.deepEqual(sample.budget, { budgetMiB: 1248, systemReserveMiB: 2458, otherCommittedMiB: 4864 + 1376 });
  assert.deepEqual(sample.items.map(row => row.status), ['not-stopped', 'not-stopped']);
  assert.equal(sample.remainingMiB, 1248);
  assert.equal(sample.balanced.count, 0);
  assert.deepEqual(read().budget, sample.budget);
  memory.release(forge.id, start);
  assert.equal(read().budget.otherCommittedMiB, 4864);
  memory.release(vanilla.id, restart);
  assert.equal(read().budget.otherCommittedMiB, 4352);
});
