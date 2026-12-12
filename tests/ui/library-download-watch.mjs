import { setTimeout as delay } from 'node:timers/promises';

// Observe the accepted operation, never submit another one. The independent UI and
// byte-level checks in global-library-downloads still have to pass after success.
export async function watchDownload({
  receipt, kind, instanceId = null, read, note, now = Date.now, sleep = delay,
  limitMs = 90 * 60_000, idleMs = 10 * 60_000,
}) {
  const start = now();
  const id = receipt?.id;
  let changed = start;
  let peak = 0;
  let lastStage;
  let lastNote = start;
  let last;
  let failures = 0;
  let op = receipt;
  for (;;) {
    if (!id || op?.id !== id || kind !== op.kind || (op.instanceId ?? null) !== instanceId) {
      throw new Error(`Unrelated operation, expected ${kind} ${id ?? '(missing id)'}`);
    }
    const { phase, bytes, done, total, attempt } = op.progress ?? {};
    const current = bytes ?? done ?? 0;
    const stage = [op.state, phase, attempt].join('/');
    const elapsedMs = now() - start;
    last = { id, kind, state: op.state, phase, current, total, attempt, elapsedMs, code: op.error?.code };
    if (stage !== lastStage || now() - lastNote >= 30_000) {
      note('operation', last);
      lastNote = now();
    }
    if (op.state === 'succeeded') return op.result;
    if (!['queued', 'running', 'committing'].includes(op.state)) {
      throw new Error(`Download did not succeed: ${JSON.stringify(last)}`);
    }
    if (stage !== lastStage || current > peak) changed = now();
    lastStage = stage;
    peak = Math.max(peak, current);
    if (elapsedMs >= limitMs || now() - changed >= idleMs) {
      throw new Error(`${elapsedMs >= limitMs ? 'Overall limit' : 'No progress'}: ${JSON.stringify(last)}`);
    }
    await sleep(1000 * 2 ** failures);
    try {
      op = await read(id);
      failures = 0;
    } catch (error) {
      if (!(error instanceof TypeError || error.name === 'TimeoutError' || error.status >= 500) || ++failures >= 3) {
        throw new Error(`Cannot read operation (${error.status ?? error.name}): ${JSON.stringify(last)}`);
      }
    }
  }
}
