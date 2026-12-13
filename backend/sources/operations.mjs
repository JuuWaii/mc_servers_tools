/**
 * Bounded async operation helper on top of runtime OperationService.
 *
 * OperationService persists status/events and exposes cancel via
 * /api/v1/operations/{id}/cancel. This helper adds a bounded worker pool so a
 * burst of imports/component installs cannot exhaust memory/network: at most
 * MAX_ACTIVE bodies run; at most MAX_QUEUE wait; beyond that the submit is
 * rejected with OPERATION_QUEUE_FULL before creating an operation.
 */

import { transferFor } from './transfer-center.mjs';
import { withMetadataCleanup } from './http.mjs';

const MAX_ACTIVE = 2;
let parked = 0;
const MAX_QUEUE = 16;
let active = 0;
let pending = 0; // submitted but not yet entered acquire()
const queue = [];

export class OperationQueueError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "OperationQueueError";
    this.code = code;
  }
}

function acquire(signal) {
  if (signal?.aborted) {
    return Promise.reject(new OperationQueueError("CANCELLED", "操作已取消"));
  }
  if (active < MAX_ACTIVE) {
    active += 1;
    return Promise.resolve();
  }
  if (queue.length >= MAX_QUEUE) {
    return Promise.reject(new OperationQueueError("OPERATION_QUEUE_FULL", "操作队列已满，请稍后重试"));
  }
  return new Promise((resolve, reject) => {
    const entry = { resolve, reject, signal };
    const onAbort = () => {
      const idx = queue.indexOf(entry);
      if (idx >= 0) queue.splice(idx, 1);
      reject(new OperationQueueError("CANCELLED", "操作已取消"));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    entry.cleanup = () => signal?.removeEventListener("abort", onAbort);
    queue.push(entry);
  });
}

function release() {
  active = Math.max(0, active - 1);
  const next = queue.shift();
  if (next) {
    next.cleanup?.();
    active += 1;
    next.resolve();
  }
}

export function capacity() {
  return { active, queued: queue.length, pending, maxActive: MAX_ACTIVE, maxQueue: MAX_QUEUE };
}

// Intersect the live worker queue with this caller's eligible transfers.
// Only relative positions in that intersection may leave this module.
function visibleSlots(center, items) {
  const eligible = center.waitingTransfers(items);
  const slots = [];
  for (const [index, entry] of queue.entries()) {
    const item = eligible.get(entry.signal);
    if (item && !entry.signal.aborted) slots.push({ index, item });
  }
  return slots;
}

export function numberWaitingTransfers(center, items) {
  visibleSlots(center, items).forEach(({ item }, i) => { item.queuePosition = i + 1; });
}

export function prioritizeTransfer(center, items, id) {
  const slots = visibleSlots(center, items);
  const position = slots.findIndex(slot => slot.item.id === id);
  if (position <= 0) return false;
  // Move whole entries, including abort listeners, without handing out a
  // worker or shifting hidden, paused or non-transfer work by even one slot.
  const selected = queue[slots[position].index];
  for (let i = position; i > 0; i--) {
    queue[slots[i].index] = queue[slots[i - 1].index];
  }
  queue[slots[0].index] = selected;
  return true;
}

/**
 * Create + start an operation. Returns immediately.
 * @param {object} opts {services, kind, instanceId, run({signal,progress})}
 */
export function runOperation({ services, kind, instanceId = null, run, writeCompanion = null, remoteFile = false, queuedPack = null }) {
  if (!services?.operations) {
    throw new OperationQueueError("OPERATIONS_UNAVAILABLE", "runtime operations service is unavailable");
  }
  const { active: a, queued, pending: p } = capacity();
  if (a + queued + p + parked >= MAX_ACTIVE + MAX_QUEUE) {
    throw new OperationQueueError("OPERATION_QUEUE_FULL", "操作队列已满，请稍后重试");
  }
  let op;
  try {
    op = services.operations.create({ kind, instanceId, ...(writeCompanion ? { writeCompanion } : {}) });
  } catch (e) {
    throw e;
  }
  pending += 1;
  services.operations.start(op, async ({ signal, progress, beginCommit, commitWarning }) => {
    pending = Math.max(0, pending - 1);
    const task = transferFor(signal);
    if (task) {
      task.status = 'waiting';
      task.hasFile = remoteFile;
      if (kind === "import.commit" && queuedPack) {
        task.hasFile = true;
        task.beginPack(queuedPack.files, queuedPack.label);
      }
    }
    await acquire(signal);
    let held = true;
    let parkedHere = false;
    if (task) {
      // Release the source slot after all of a paused file's streams drain.
      // Its original operation stays counted against the admission limit.
      task.worker = {
        park() { held = false; parkedHere = true; parked++; release(); },
        async rejoin() {
          task.status = 'waiting';
          // Rejoining entries count against the queue, not both bounds.
          parkedHere = false;
          parked--;
          await acquire(signal);
          held = true;
        },
      };
    }
    try {
      // A batch pause may have arrived before this operation acquired a
      // source slot. Park before any preparation, download or side effect.
      if (task?.pause) {
        try { await task.waitWhilePaused(); }
        catch (error) {
          if (signal.aborted) throw new OperationQueueError("CANCELLED", "操作已取消");
          throw error;
        }
      }
      // A slot may have been granted just before cancellation, after its
      // queue listener was detached but before the continuation ran.
      if (signal?.aborted) throw new OperationQueueError("CANCELLED", "操作已取消");
      if (task) task.status = 'preparing';
      return await withMetadataCleanup(signal, () => run({
        signal, progress, operationId: op.id, beginCommit, commitWarning,
      }));
    } finally {
      if (task) task.worker = null;
      if (held) release();
      else if (parkedHere) parked--;
    }
  });
  return op;
}
