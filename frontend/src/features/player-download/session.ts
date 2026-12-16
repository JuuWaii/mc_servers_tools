import { CheckpointError, readCheckpoint, writeCheckpoint, type CheckpointRef } from "./checkpoint";
import { createDownloadBatch, DownloadError, willReorderDownloads, type DownloadBatch, type DownloadOptions, type DownloadProgress } from "./engine";
import { createMeter, pending, type Reading } from "./meter";
import { active } from "../client-pack/compare";
import type { ExpectedMod, PlayerManifest } from "../client-pack/verify";

export type SessionView = DownloadProgress & {
  reading: Reading;
  phase: "active" | "ready" | "stopped" | "finished" | "saving" | "exporting" | "matching";
  issue: string;
  fullRun: boolean;
  extendedRun: boolean;
  reordered: boolean;
  archiveCheck?: { index: number; total: number };
  localResult?: Awaited<ReturnType<DownloadBatch["addLocal"]>>;
};

// One user gesture, one batch. Keep the request lifetime independent of
// React effects and the verified buffers outside of rendered state.
export function startBatch(files: ExpectedMod[], options: DownloadOptions, localFiles?: readonly File[]) {
  const batch = session(createDownloadBatch(files, options), localFiles === undefined ? "network" : "local", options);
  // An empty local pass prepares a batch with no reusable JARs. A player
  // still has to explicitly authorize any network requests for that batch.
  if (localFiles?.length) void batch.addLocal(localFiles);
  return batch;
}

export async function openProgress(file: File, manifest: PlayerManifest, signal: AbortSignal): Promise<Run> {
  const { groups, index, pieces, seal } = await readCheckpoint(file, manifest, signal);
  const batch = createDownloadBatch(groups[index]!);
  try {
    await batch.restore(pieces, signal);
    active(signal);
    const restored = session(batch, "restored");
    const reference = Object.freeze({ file, index, seal, received: restored.restored });
    return { groups, index, batch: restored, continuation: { reference, initial: restored.get() } };
  } catch (error) {
    batch.dispose();
    throw error;
  }
}

function session(batch: DownloadBatch, start: "network" | "local" | "restored", initialOptions?: DownloadOptions) {
  let closed = false;
  let current: AbortController | undefined;
  const first = batch.snapshot();
  const restored = start === "restored" ? first.receivedBytes : 0;
  let archiveCheck: SessionView["archiveCheck"];
  let localResult: SessionView["localResult"];
  // Keep only the latest successful group of file handles. A real click
  // starts a new local verification. Never carry any parsed ZIP or JAR bytes
  // to the next batch, or persist file references in .biresume.
  let archives: readonly File[] = [];
  let fromStart = false;
  let extended = false;
  let reordered = false;
  let view: SessionView = { ...first,
    phase: start === "network" ? "active" : start === "local" ? "ready" : first.verified === first.items.length ? "finished" : "stopped",
    issue: "", reading: pending, fullRun: false, extendedRun: false, reordered: false };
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
    // Until a replacement body arrives, the previous bytes remain saved
    // but will not count towards the size of this run's full responses.
    const remaining = fromStart || progress.sourceBusy || progress.failed || progress.items.some(row => row.autoRetry === "waiting")
      ? null : progress.totalBytes - progress.receivedBytes;
    const reading = measure?.(progress.transferredBytes, remaining) ?? pending;
    if (progress === view && reading.bytesPerSecond === view.reading.bytesPerSecond &&
        reading.secondsLeft === view.reading.secondsLeft) return;
    view = { ...progress, phase, issue, reading, localResult, archiveCheck: phase === "matching" ? archiveCheck : undefined,
      fullRun: fromStart && phase === "active", extendedRun: extended && phase === "active",
      reordered: reordered && phase === "active" };
    for (const fn of listeners) fn();
  }
  async function run(options?: DownloadOptions, mode: "resume" | "full" = "resume") {
    if (closed || current) return;
    const controller = current = new AbortController();
    localResult = undefined;
    fromStart = mode === "full";
    extended = options?.extendedWait === true;
    reordered = willReorderDownloads(view.items, options, mode);
    measure = createMeter(view.transferredBytes);
    // The last few reads before a stall may have fallen inside the 100 ms
    // report interval. Sample the actual byte counts before aging the rate.
    tick = setInterval(() => {
      if (current === controller && view.phase === "active") update("active");
    }, 1000);
    update("active");
    try {
      const result = await batch.run(controller.signal, p => update("active", p), options, mode);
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
  async function addLocal(files: readonly File[]) {
    if (closed || current || !files.length || view.verified === view.items.length) return;
    const controller = current = new AbortController();
    const before = view.phase;
    localResult = undefined;
    archiveCheck = undefined;
    update("matching");
    try {
      const selected = Object.freeze(files.slice());
      const result = await batch.addLocal(selected, controller.signal, (index, total) => {
        if (closed || current !== controller || controller.signal.aborted) return;
        archiveCheck = { index, total };
        update("matching");
      });
      if (closed) return;
      if (result.archive) archives = selected;
      localResult = result;
      const snapshot = batch.snapshot();
      update(snapshot.verified === snapshot.items.length ? "finished" : before, snapshot);
      return result;
    } catch (error) {
      if (!closed) update(before, batch.snapshot(), controller.signal.aborted ? "已取消本机核对，原有进度已保留。"
        : error instanceof DownloadError ? error.message : "无法核对本机文件，请重新选择 JAR 或方屿模组 ZIP。");
    } finally { current = undefined; }
  }
  if (start === "network") void run(initialOptions);
  return {
    restored,
    get: () => view,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    resume: run,
    addLocal,
    get archives() { return archives; },
    prioritize: (project: string) =>
      !closed && view.phase === "active" && !view.sourceBusy && !!current && !current.signal.aborted && batch.prioritize(project),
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
      archives = [];
      stopMeter();
      current?.abort();
      listeners.clear();
      batch.dispose();
    },
  };
}

export type Session = ReturnType<typeof startBatch>;
export type Run = {
  batch: Session;
  index: number;
  groups: ExpectedMod[][];
  // Local to this page only. Never included in a checkpoint or ZIP.
  assembly?: ReadonlyMap<string, File>;
  // Offered only for this exact, unmodified restored view. A normal resume,
  // a local match or any other batch action invalidates the hand-off.
  continuation?: { reference: CheckpointRef; initial: SessionView };
};
