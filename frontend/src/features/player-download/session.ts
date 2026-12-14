import { createDownloadBatch, DownloadError, type DownloadProgress } from "./engine";
import { createMeter, pending, type Reading } from "./meter";
import type { ExpectedMod } from "../client-pack/verify";

export type SessionView = DownloadProgress & { reading: Reading; phase: "active" | "stopped" | "finished" | "saving"; issue: string };

// One user gesture, one batch. Keep the request lifetime independent of
// React effects and the verified buffers outside of rendered state.
export function startBatch(files: ExpectedMod[]) {
  const batch = createDownloadBatch(files);
  let closed = false;
  let current: AbortController | undefined;
  let view: SessionView = { ...batch.snapshot(), phase: "active", issue: "", reading: pending };
  let tick: ReturnType<typeof setInterval> | undefined;
  let measure: ReturnType<typeof createMeter> | undefined;
  function stopMeter() {
    clearInterval(tick);
    tick = undefined;
    measure = undefined;
  }
  const listeners = new Set<() => void>();
  function update(phase: SessionView["phase"], progress = batch.snapshot(), issue = "") {
    if (closed) return;
    if (phase !== "active") stopMeter();
    const remaining = progress.failed ? null : progress.totalBytes - progress.receivedBytes;
    const reading = measure?.(progress.transferredBytes, remaining) ?? pending;
    if (progress === view && reading.bytesPerSecond === view.reading.bytesPerSecond &&
        reading.secondsLeft === view.reading.secondsLeft) return;
    view = { ...progress, phase, issue, reading };
    for (const fn of listeners) fn();
  }
  async function run() {
    if (closed || current) return;
    const controller = current = new AbortController();
    measure = createMeter(view.transferredBytes);
    // A quiet stream has no callbacks. Let the speed reach zero even then.
    tick = setInterval(() => {
      if (current === controller && view.phase === "active") update("active", view);
    }, 1000);
    update("active");
    try {
      const result = await batch.run(controller.signal, p => update("active", p));
      update("finished", result);
    } catch (e) {
      if (!closed) update("stopped", batch.snapshot(), controller.signal.aborted ? ""
        : e instanceof DownloadError ? e.message : "下载已中断，请重新尝试。");
    } finally {
      current = undefined;
    }
  }
  void run();
  return {
    get: () => view,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    resume: run,
    stop: () => current?.abort(),
    async zip() {
      if (closed || current || !view.verified) return;
      const controller = current = new AbortController();
      const before = view.phase;
      update("saving");
      try {
        const zip = await batch.zip(controller.signal);
        if (closed || controller.signal.aborted) return;
        update(before);
        return zip;
      } catch (e) {
        if (!closed) update(before, batch.snapshot(), e instanceof DownloadError ? e.message : "无法生成 ZIP。请清理浏览器内存后再试。");
      } finally { current = undefined; }
    },
    dispose() {
      closed = true;
      stopMeter();
      current?.abort();
      listeners.clear();
      batch.dispose();
    },
  };
}

export type Session = ReturnType<typeof startBatch>;
export type Run = { batch: Session; index: number; groups: ExpectedMod[][] };
