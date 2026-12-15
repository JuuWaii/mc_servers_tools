import { CheckpointError, readCheckpoint, writeCheckpoint } from "./checkpoint";
import { createDownloadBatch, DownloadError, type DownloadBatch, type DownloadOptions, type DownloadProgress } from "./engine";
import { createMeter, pending, type Reading } from "./meter";
import { active } from "../client-pack/compare";
import type { ExpectedMod, PlayerManifest } from "../client-pack/verify";

export type SessionView = DownloadProgress & { reading: Reading; phase: "active" | "stopped" | "finished" | "saving" | "exporting"; issue: string };

// One user gesture, one batch. Keep the request lifetime independent of
// React effects and the verified buffers outside of rendered state.
export function startBatch(files: ExpectedMod[], options: DownloadOptions) {
  return session(createDownloadBatch(files, options), true);
}

export async function openProgress(file: File, manifest: PlayerManifest, signal: AbortSignal): Promise<Run> {
  const { groups, index, pieces } = await readCheckpoint(file, manifest, signal);
  const batch = createDownloadBatch(groups[index]!);
  try {
    await batch.restore(pieces, signal);
    active(signal);
    return { groups, index, batch: session(batch, false) };
  } catch (error) {
    batch.dispose();
    throw error;
  }
}

function session(batch: DownloadBatch, start: boolean) {
  let closed = false;
  let current: AbortController | undefined;
  const first = batch.snapshot();
  const restored = start ? 0 : first.receivedBytes;
  let view: SessionView = { ...first, phase: start ? "active" : first.verified === first.items.length ? "finished" : "stopped",
    issue: "", reading: pending };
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
    const remaining = progress.sourceBusy || progress.failed || progress.items.some(row => row.autoRetry === "waiting")
      ? null : progress.totalBytes - progress.receivedBytes;
    const reading = measure?.(progress.transferredBytes, remaining) ?? pending;
    if (progress === view && reading.bytesPerSecond === view.reading.bytesPerSecond &&
        reading.secondsLeft === view.reading.secondsLeft) return;
    view = { ...progress, phase, issue, reading };
    for (const fn of listeners) fn();
  }
  async function run(options?: DownloadOptions) {
    if (closed || current) return;
    const controller = current = new AbortController();
    measure = createMeter(view.transferredBytes);
    // A quiet stream has no callbacks. Let the speed reach zero even then.
    tick = setInterval(() => {
      if (current === controller && view.phase === "active") update("active", view);
    }, 1000);
    update("active");
    try {
      const result = await batch.run(controller.signal, p => update("active", p), options);
      update("finished", result);
    } catch (e) {
      if (!closed) update("stopped", batch.snapshot(), controller.signal.aborted ? ""
        : e instanceof DownloadError ? e.message : "下载已中断，请重新尝试。");
    } finally {
      current = undefined;
    }
  }
  async function save(phase: "saving" | "exporting", build: (signal: AbortSignal) => Promise<Blob>) {
    if (closed || current) return;
    const controller = current = new AbortController();
    const before = view.phase;
    update(phase);
    try {
      const file = await build(controller.signal);
      if (closed || controller.signal.aborted) return;
      update(before);
      return file;
    } catch (error) {
      if (!closed) update(before, batch.snapshot(), error instanceof DownloadError || error instanceof CheckpointError ? error.message
        : phase === "saving" ? "无法生成 ZIP。请清理浏览器内存后再试。" : "无法生成进度文件，请重试或先保存已通过的模组。");
    } finally { current = undefined; }
  }
  if (start) void run();
  return {
    restored,
    get: () => view,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    resume: run,
    setConnections: (count: DownloadOptions["connections"]) =>
      !closed && view.phase === "active" && !view.sourceBusy && !!current && !current.signal.aborted && batch.setConnections(count),
    stop: () => current?.abort(),
    async zip() {
      if (view.verified) return save("saving", signal => batch.zip(signal));
    },
    async checkpoint(version: string, groups: ExpectedMod[][], index: number) {
      if (!view.receivedBytes) return;
      return save("exporting", async signal =>
        writeCheckpoint(version, groups, index, await batch.savePieces(signal), signal));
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
