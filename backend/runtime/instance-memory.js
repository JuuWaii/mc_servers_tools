import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { ERRORS } from '../core/errors.js';

const MIB = 1024 * 1024;
const LIMITS = { minMiB: 128, maxMiB: 65536 };
const HEAP_PER_NATIVE_MIB = 8;
const PROFILES = {
  vanilla: { minimum: 512, preferred: 2048, native: 256 },
  fabric: { minimum: 512, preferred: 2048, native: 320 },
  paper: { minimum: 768, preferred: 3072, native: 384 },
  purpur: { minimum: 768, preferred: 3072, native: 384 },
  folia: { minimum: 1024, preferred: 3072, native: 448 },
  forge: { minimum: 1536, preferred: 4096, native: 512 },
  neoforge: { minimum: 1536, preferred: 4096, native: 512 },
};

export function macAvailableBytes(vmStat) {
  const pageSize = Number(/page size of (\d+) bytes/.exec(vmStat)?.[1]);
  const pages = new Map([...vmStat.matchAll(/^Pages (free|speculative|inactive):\s+(\d+)\./gm)]
    .map(([, name, count]) => [name, Number(count)]));
  if (!pageSize || pages.size !== 3) return null;
  return pageSize * [...pages.values()].reduce((sum, count) => sum + count, 0);
}

export function sampleHostMemory() {
  const totalMiB = Math.floor(os.totalmem() / MIB);
  let availableBytes = os.freemem();
  try {
    if (process.platform === 'darwin') {
      const stats = execFileSync('/usr/bin/vm_stat', [], {
        encoding: 'utf8', timeout: 600, maxBuffer: 16384, env: { ...process.env, LC_ALL: 'C' },
      });
      // Inactive pages can be reclaimed. Wired and compressed pages are
      // excluded, and we leave a separate headroom buffer below.
      availableBytes = macAvailableBytes(stats) ?? availableBytes;
    } else if (process.platform === 'linux') {
      const stats = fs.readFileSync('/proc/meminfo', 'utf8');
      const availableKiB = Number(/^MemAvailable:\s+(\d+) kB$/m.exec(stats)?.[1]);
      if (Number.isFinite(availableKiB)) availableBytes = availableKiB * 1024;
    }
  } catch { /* Fall back to the stricter free-page count. */ }
  return { totalMiB, availableMiB: Math.min(totalMiB, Math.floor(availableBytes / MIB)) };
}

function sampleRss(pids) {
  const samples = new Map();
  if (pids.length === 0) return samples;
  try {
    const output = execFileSync('/bin/ps', ['-p', pids.join(','), '-o', 'pid=,rss=,lstart='], {
      encoding: 'utf8', timeout: 600, maxBuffer: 65536,
    });
    for (const line of output.trim().split('\n')) {
      const fields = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line.trimEnd());
      if (fields) samples.set(Number(fields[1]), { rssBytes: Number(fields[2]) * 1024, start: fields[3] });
    }
  } catch { /* Unknown RSS must not reduce a reservation. */ }
  return samples;
}

function pidGone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

function settingFrom(input) {
  if (input?.mode === 'auto' && Object.keys(input).length === 1) return { mode: 'auto' };
  if (input?.mode === 'manual' && Object.keys(input).length === 3) {
    const { initialMiB, maxMiB } = input;
    if ([initialMiB, maxMiB].every(value => Number.isInteger(value) && value >= LIMITS.minMiB && value <= LIMITS.maxMiB)
      && initialMiB <= maxMiB) {
      return { mode: 'manual', initialMiB, maxMiB };
    }
  }
  throw ERRORS.BAD_REQUEST('内存模式必须为自动或手动；手动堆值须在 128 至 65536 MiB 内，且初始堆不大于最大堆');
}

function profileFor(instance, binding) {
  const standard = PROFILES[instance.core] ?? PROFILES.vanilla;
  const major = Number(/^(?:1\.)?(\d+)/.exec(binding.resolvedVersion)?.[1]);
  if (major > 0 && major <= 8 && ['vanilla', 'fabric'].includes(instance.core)) {
    return { ...standard, minimum: 384, preferred: 1536 };
  }
  return standard;
}

function plan(mode, initialMiB, maxMiB, profile) {
  return { mode, initialMiB, maxMiB, nativeMiB: profile.native + Math.ceil(maxMiB / HEAP_PER_NATIVE_MIB) };
}

function commitment(heap) {
  return heap.maxMiB + heap.nativeMiB;
}

// For whole MiB, M + ceil(M / 8) = ceil(9M / 8). Only the automatic
// recommendation rounds the resulting heap down to a multiple of 64.
function fittingHeapMiB(budgetMiB, profile) {
  return Math.floor((budgetMiB - profile.native) * HEAP_PER_NATIVE_MIB / (HEAP_PER_NATIVE_MIB + 1));
}

export class InstanceMemory {
  #pending = new Map();

  constructor({ db, sampleHost = sampleHostMemory, sampleProcesses = sampleRss }) {
    this.db = db;
    this.sampleHost = sampleHost;
    this.sampleProcesses = sampleProcesses;
  }

  set(instanceId, input) {
    const setting = settingFrom(input);
    if (setting.mode === 'auto') {
      this.db.prepare('DELETE FROM instance_memory_settings WHERE instance_id=?').run(instanceId);
    } else {
      this.db.prepare(`INSERT INTO instance_memory_settings (instance_id, initial_heap_mib, max_heap_mib) VALUES (?, ?, ?)
        ON CONFLICT(instance_id) DO UPDATE SET initial_heap_mib=excluded.initial_heap_mib, max_heap_mib=excluded.max_heap_mib`)
        .run(instanceId, setting.initialMiB, setting.maxMiB);
    }
  }

  inspect(instance, binding, { creditCurrentRss = true } = {}) {
    const saved = this.db.prepare('SELECT initial_heap_mib, max_heap_mib FROM instance_memory_settings WHERE instance_id=?').get(instance.id);
    const setting = saved ? { mode: 'manual', initialMiB: saved.initial_heap_mib, maxMiB: saved.max_heap_mib } : { mode: 'auto' };
    const { totalMiB, availableMiB } = this.sampleHost();
    const systemReserveMiB = Math.max(1024, Math.ceil(totalMiB * 0.15));
    const rows = this.db.prepare(`SELECT instance_id, pid, proc_start_text, heap_mode, initial_heap_mib, max_heap_mib,
      native_reserve_mib FROM instance_process`).all();
    const samples = this.sampleProcesses(rows.map(row => row.pid));
    const pending = new Map(this.#pending);
    pending.delete(instance.id);

    let running = null;
    let otherCommitments = 0;
    let otherUnallocated = 0;
    for (const row of rows) {
      const sample = samples.get(row.pid);
      if (sample && row.proc_start_text && sample.start !== row.proc_start_text) continue;
      if (!sample && Number.isInteger(row.pid) && row.pid > 0 && pidGone(row.pid)) continue;
      const rssBytes = sample?.start === row.proc_start_text ? sample?.rssBytes ?? null : null;
      if (row.instance_id === instance.id) {
        running = { mode: row.heap_mode, initialMiB: row.initial_heap_mib, maxMiB: row.max_heap_mib, rssBytes };
        continue;
      }
      const rssMiB = Math.floor((rssBytes ?? 0) / MIB);
      const existing = row.max_heap_mib === null ? Math.ceil(totalMiB / 4) + 256 : row.max_heap_mib + row.native_reserve_mib;
      const replacement = pending.get(row.instance_id);
      // A restart has at most one JVM; charge the larger of its two plans.
      const reserved = Math.max(rssMiB, existing, replacement ? commitment(replacement) : 0);
      otherCommitments += reserved;
      otherUnallocated += reserved - rssMiB;
      pending.delete(row.instance_id);
    }
    for (const heap of pending.values()) {
      otherCommitments += commitment(heap);
      otherUnallocated += commitment(heap);
    }
    const reclaimedMiB = creditCurrentRss ? Math.floor((running?.rssBytes ?? 0) / MIB) : 0;
    const budgetMiB = Math.max(0, Math.min(
      totalMiB - systemReserveMiB - otherCommitments,
      availableMiB - Math.min(1024, systemReserveMiB) - otherUnallocated + reclaimedMiB,
    ));

    const budget = { budgetMiB, systemReserveMiB, otherCommittedMiB: otherCommitments };
    if (!binding) return { setting, limits: LIMITS, budget, capacity: null, running, recommendation: null, next: null, blocked: 'java-binding' };

    const profile = profileFor(instance, binding);
    // Leave room for later instances when possible, while allowing one JVM
    // at the core's minimum profile whenever that size fits.
    const minimumRequiredMiB = commitment(plan('auto', profile.minimum, profile.minimum, profile));
    const target = Math.max(minimumRequiredMiB, Math.floor(budgetMiB / 2));
    let maxMiB = Math.min(profile.preferred, fittingHeapMiB(Math.min(target, budgetMiB), profile));
    maxMiB = Math.floor(maxMiB / 64) * 64;
    const recommendation = maxMiB >= profile.minimum
      ? plan('auto', Math.max(256, Math.floor(maxMiB / 2 / 64) * 64), maxMiB, profile)
      : null;
    const configured = setting.mode === 'auto' ? recommendation : plan('manual', setting.initialMiB, setting.maxMiB, profile);
    const requestedMiB = configured ? commitment(configured) : minimumRequiredMiB;
    const next = configured && requestedMiB <= budgetMiB ? configured : null;
    const fitting = Math.min(LIMITS.maxMiB, fittingHeapMiB(budgetMiB, profile));
    const capacity = Number.isSafeInteger(budgetMiB) && Number.isSafeInteger(requestedMiB) ? {
      minimumHeapMiB: profile.minimum,
      preferredHeapMiB: profile.preferred,
      baseNativeMiB: profile.native,
      maxFittingHeapMiB: fitting >= LIMITS.minMiB ? fitting : null,
      minimumRequiredMiB,
      requestedMiB,
      shortfallMiB: Math.max(0, requestedMiB - budgetMiB),
    } : null;
    return { setting, limits: LIMITS, budget, capacity, running, recommendation, next, blocked: next ? null : 'insufficient-memory' };
  }

  reserve(instance, binding, options) {
    // The single daemon owns the DB and synchronous admission. No other
    // start can interleave between planning and committing this reservation.
    const decision = this.inspect(instance, binding, options);
    if (!decision.next) {
      throw ERRORS.INSTANCE_MEMORY_INSUFFICIENT(decision.budget);
    }
    this.#pending.set(instance.id, decision.next);
    return decision.next;
  }

  release(instanceId, heap) {
    if (this.#pending.get(instanceId) === heap) this.#pending.delete(instanceId);
  }
}
