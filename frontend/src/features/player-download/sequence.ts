import { active, MAX_MODS } from "../client-pack/compare";
import type { ExpectedMod } from "../client-pack/verify";
import {
  createDownloadBatch, DownloadError, MAX_BATCH_BYTES, mergeTargets,
  type DownloadBatch, type DownloadOptions, type DownloadProgress,
} from "./engine";
import { downloadZip, writeZipFile } from "./mergeSave";
import { storedZip } from "./zip";

type Status = "ready" | "choosing" | "receiving" | "stopping" | "paused" | "writing" |
  "closing" | "saved" | "download" | "cancelled" | "failed";
type Decision = "resume" | "full" | "keep" | "cancel";
export interface SequenceView {
  status: Status;
  index: number;
  groups: number;
  count: number;
  total: number;
  received: number;
  transferred: number;
  verified: number;
  current?: DownloadProgress;
  problem?: string;
  rescue?: number;
}

function capture(input: readonly (readonly ExpectedMod[])[]) {
  if (!Array.isArray(input) || input.length < 2 || input.length > MAX_MODS) {
    throw new DownloadError("请先选择至少两批模组。");
  }
  // Check all projects, versions, names and hashes across batch boundaries
  // before asking for a filename or opening the very first request.
  const selected: ExpectedMod[] = [];
  for (const items of input) {
    if (!Array.isArray(items) || !items.length || items.length > MAX_MODS - selected.length) {
      throw new DownloadError("请检查每一批的模组选择。");
    }
    selected.push(...items);
  }
  const targets = mergeTargets(selected);
  let index = 0;
  const groups = input.map(group => {
    const slice = targets.slice(index, index + group.length);
    index += group.length;
    if (slice.reduce((sum, mod) => sum + mod.size, 0) > MAX_BATCH_BYTES) {
      throw new DownloadError("单批超过 128 MiB，请重新选择模组。");
    }
    return slice;
  });
  return { groups, total: targets.reduce((sum, mod) => sum + mod.size, 0), count: targets.length };
}

// Only the explicit "continuous" action authorizes moving to another batch.
// No persisted manifest, checkpoint or automatic retry can enter this mode.
export function createSequence(
  selection: readonly (readonly ExpectedMod[])[], version: string, output: "file" | "browser", initial: DownloadOptions,
) {
  if (!/^[a-f0-9]{64}$/.test(version) || (output !== "file" && output !== "browser")) {
    throw new DownloadError("请重新打开原始清单。");
  }
  const { groups, total, count } = capture(selection);
  if (output === "browser" && total > MAX_BATCH_BYTES) {
    throw new DownloadError("普通下载最多 128 MiB，请选择保存位置或逐批保存。");
  }
  const filename = "BlockIsle-mods-" + version.slice(0, 12);
  const life = new AbortController();
  const { signal } = life;
  const listeners = new Set<() => void>();
  let options = { ...initial };
  let index = 0, written = 0, bytes = 0, network = 0;
  let batch: DownloadBatch | undefined;
  let transfer: AbortController | undefined;
  let decide: ((action: Decision) => void) | undefined;
  let view: SequenceView = { status: "ready", index, groups: groups.length, count, total, received: 0, transferred: 0, verified: 0 };
  let archive: Blob | undefined;
  let rescue: Blob | undefined;
  let closed = false;

  function publish(status: Status, current?: DownloadProgress, problem?: string) {
    if (closed) return;
    view = { status, index, groups: groups.length, count, total, received: bytes + (current?.receivedBytes ?? 0),
      transferred: network + (current?.transferredBytes ?? 0), verified: written + (current?.verified ?? 0),
      current, problem, rescue: rescue ? batch?.snapshot().verified : undefined };
    for (const changed of listeners) changed();
  }

  async function wait(progress: DownloadProgress, message?: string) {
    active(signal);
    const pending = new Promise<Decision>(resolve => { decide = resolve; });
    publish("paused", progress, message);
    const choice = await pending;
    active(signal);
    return choice;
  }

  // Receive into a single bounded batch. Pausing aborts only this attempt,
  // leaving the verified files, range prefixes and staged ZIP private.
  let retries = 4;
  async function fill(current: DownloadBatch) {
    let mode: "resume" | "full" = "resume";
    for (;;) {
      active(signal);
      const attempt = transfer = new AbortController();
      let problem: string | undefined;
      let result: DownloadProgress;
      try {
        publish("receiving", current.snapshot());
        result = await current.run(attempt.signal, progress => {
          if (!attempt.signal.aborted) publish("receiving", progress);
        }, options, mode, retries);
        retries -= result.items.filter(item => item.autoRetry === "attempted").length;
      } catch (error) {
        active(signal);
        result = current.snapshot();
        if (!attempt.signal.aborted) problem = error instanceof DownloadError ? error.message : "本批中断，请稍后重试。";
      } finally {
        transfer = undefined;
      }
      active(signal);
      if (!attempt.signal.aborted && !problem && !result.sourceBusy && result.verified === result.items.length) return true;
      const action = await wait(result, problem);
      if (action === "keep") return false;
      if (result.verified === result.items.length) return true;
      mode = action === "full" ? "full" : "resume";
    }
  }

  async function assemble(append: (part: Blob) => Promise<void>) {
    const zip = storedZip();
    for (index = 0; index < groups.length; index++) {
      active(signal);
      const current = batch = createDownloadBatch(groups[index]!);
      const proceed = await fill(current);
      active(signal);
      const finished = current.snapshot();
      publish("writing", finished);
      let size = 0, added = 0;
      await current.appendVerified(signal, async jar => {
        await append(zip.entry(jar));
        size += jar.blob.size;
        added++;
      });
      active(signal);
      if (added !== finished.verified || (proceed && added !== groups[index]!.length)) {
        throw new DownloadError("本批校验数量发生变化，已停止保存。");
      }
      bytes += size;
      written += added;
      network += finished.transferredBytes;
      if (!proceed || index === groups.length - 1) break;
      current.dispose();
      batch = undefined;
    }
    if (!written) throw new DownloadError("还没有通过校验的文件。");
    active(signal);
    await append(zip.finish());
  }

  async function start() {
    if (closed || view.status !== "ready") return;
    try {
      if (output === "file") {
        publish("choosing");
        const state = await writeZipFile(filename + ".zip", signal, assemble, () => publish("closing"),
          "无法写入 ZIP，请检查目标文件夹权限、剩余空间和文件是否被占用。");
        publish(state);
      } else {
        const parts: Blob[] = [];
        await assemble(async part => { parts.push(part); });
        active(signal);
        archive = new Blob(parts, { type: "application/zip" });
        publish("download");
      }
    } catch (error) {
      // A failed stream cannot publish the staged archive. Offer only
      // verified records still held by the current batch as a separate ZIP.
      if (!signal.aborted && batch?.snapshot().verified) {
        rescue = await batch.zip(signal).catch(() => undefined);
      }
      if (signal.aborted) publish("cancelled");
      else publish("failed", undefined, error instanceof DownloadError ? error.message : "未能生成 ZIP，请改为逐批保存。");
    } finally {
      batch?.dispose();
      batch = undefined;
      decide = undefined;
    }
  }

  function choose(action: Exclude<Decision, "cancel">, next?: DownloadOptions) {
    if (closed || view.status !== "paused" || !decide || !["resume", "full", "keep"].includes(action)) return false;
    if (action === "keep") {
      if (!view.verified) return false;
    } else {
      if ((view.current?.retryAtMs ?? 0) > Date.now()) return false;
      if (next) options = { ...next };
      retries = 4;
    }
    const apply = decide;
    decide = undefined;
    apply(action);
    return true;
  }

  function cancel() {
    if (view.status === "closing" || signal.aborted) return;
    life.abort();
    transfer?.abort();
    decide?.("cancel");
    decide = undefined;
  }

  return {
    start, choose, cancel,
    snapshot: () => view,
    subscribe(listener: () => void) {
      if (!closed) listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    pause() {
      if (closed || view.status !== "receiving" || !transfer) return;
      transfer.abort();
      publish("stopping", view.current);
    },
    setConnections(value: DownloadOptions["connections"]) {
      if (closed || view.status !== "receiving" || !batch?.setConnections(value)) return false;
      options = { ...options, connections: value };
      return true;
    },
    download() {
      if (closed || signal.aborted) return false;
      const blob = archive ?? rescue;
      if (!blob) return false;
      const suffix = rescue ? "-batch-" + (index + 1) : written === count ? "" : "-partial";
      downloadZip(blob, filename + suffix + ".zip");
      return true;
    },
    dispose() {
      closed = true;
      listeners.clear();
      cancel();
      archive = rescue = undefined;
      batch?.dispose();
    },
  };
}

export type Sequence = ReturnType<typeof createSequence>;
