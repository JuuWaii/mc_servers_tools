import { setTimeout as delay } from "node:timers/promises";

const phases = ["queued", "running", "pack-download", "pack-inspect", "download", "downloading",
  "overrides", "installing", "committing"];
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const code = value => typeof value === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : "UNKNOWN";

// Poll only the original submission. Never log the lookup key, operation ID,
// server error text, file names or URLs. Attempts alone do not count as progress.
export async function watchMarketplace({
  instanceId = null, read, note = () => {}, now = Date.now, sleep = delay,
  receiptMs = 30_000, idleMs = 10 * 60_000, limitMs = 90 * 60_000,
}) {
  const kind = instanceId === null ? "import.commit" : "components.install";
  const start = now();
  let advanced = start, reported = start, peak = [-1, 0, 0], lastPhase, id, failures = 0;
  function fail(reason) {
    throw Object.assign(new Error(reason), { code: reason });
  }
  for (;;) {
    if (now() - start >= limitMs) fail("INSTALL_TIME_LIMIT");
    if (!id && now() - start >= receiptMs) fail("INSTALL_RECEIPT_TIMEOUT");
    if (id && now() - advanced >= idleMs) fail("INSTALL_STALLED");
    let op;
    try {
      op = await read();
      failures = 0;
    } catch (error) {
      const transient = error instanceof TypeError || error.name === "TimeoutError" || error.status >= 500;
      if (!id && error.status === 404) {
        await sleep(500);
        continue;
      }
      if (!transient || ++failures >= 3) fail("INSTALL_LOOKUP_FAILED");
      await sleep(1000 * failures);
      continue;
    }
    if (!op && !id) {
      await sleep(500);
      continue;
    }
    if (!op?.id || (id && op.id !== id) || op.kind !== kind || (op.instanceId ?? null) !== instanceId) {
      fail("INSTALL_TARGET_MISMATCH");
    }
    id = op.id;
    const p = op.progress ?? {};
    const phase = phases.includes(p.phase) ? p.phase : op.state === "committing" ? "committing" : "running";
    const files = kind === "import.commit" && phase === "download";
    const bytes = count(p.bytes) ?? (files ? undefined : count(p.done));
    const current = [phases.indexOf(phase), files ? count(p.done) ?? 0 : 0, bytes ?? 0];
    if (current[0] > peak[0] || (current[0] === peak[0] && (current[1] > peak[1] ||
        (current[1] === peak[1] && current[2] > peak[2])))) {
      peak = current;
      advanced = now();
    }
    const active = ["queued", "running", "committing"].includes(op.state);
    if (!active || phase !== lastPhase || now() - reported >= 30_000) {
      note({ kind, phase, elapsedMs: now() - start, attempt: count(p.attempt),
        ...(files ? { filesDone: count(p.done), filesTotal: count(p.total),
          currentBytes: bytes, currentTotalBytes: count(p.fileTotalBytes) }
          : ["pack-download", "download", "downloading"].includes(phase) ? { bytes, totalBytes: count(p.total) } : {}) });
      lastPhase = phase;
      reported = now();
    }
    if (op.state === "succeeded") return op;
    if (op.state === "failed") fail("INSTALL_FAILED_" + code(op.error?.code));
    if (op.state === "cancelled") fail("INSTALL_CANCELLED");
    if (!active) fail("INSTALL_STATE_UNKNOWN");
    await sleep(1000);
  }
}
