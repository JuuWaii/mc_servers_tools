import { active, MAX_MODS } from "../client-pack/compare";
import type { ExpectedMod } from "../client-pack/verify";
import {
  createDownloadBatch, DownloadError, MAX_BATCH_BYTES, mergeTargets,
  type DownloadBatch, type DownloadOptions, type DownloadProgress,
} from "./engine";
import { CheckpointError, readCheckpoint, writeCheckpoint, type CheckpointRef } from "./checkpoint";
import { downloadZip, writeZipFile } from "./mergeSave";
import { storedZip } from "./zip";

type Status = "ready" | "choosing" | "restoring" | "checking" | "receiving" | "stopping" | "paused" | "writing" |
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
  localCount: number;
  localBytes: number;
  verified: number;
  current?: DownloadProgress;
  problem?: string;
  recheck?: boolean;
  canPauseWrite?: boolean;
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
  copies?: ReadonlyMap<string, File>, progress?: CheckpointRef,
) {
  if (!/^[a-f0-9]{64}$/.test(version) || (output !== "file" && output !== "browser")) {
    throw new DownloadError("请重新打开原始清单。");
  }
  const { groups, total, count } = capture(selection);
  if (output === "browser" && total > MAX_BATCH_BYTES) {
    throw new DownloadError("普通下载最多 128 MiB，请选择保存位置或逐批保存。");
  }
  // Capture the user's local-only projects before any picker or asynchronous
  // read. A changed file never widens the set of authorized remote requests.
  const local = new Map<string, File>();
  let networkBytes = total;
  if (copies) for (const group of groups) for (const mod of group) {
    if (!copies.has(mod.project)) continue;
    const file = copies.get(mod.project);
    if (!(file instanceof File) || !/^.+\.jar$/i.test(file.name) || file.size !== mod.size) {
      throw new DownloadError("已有文件发生变化，请重新核对本机模组。");
    }
    local.set(mod.project, file);
    networkBytes -= mod.size;
  }
  const planned = networkBytes;
  const saved = progress && { ...progress };
  if (saved) {
    // The only permitted remote requests belong to the saved batch and
    // those after it. A missing earlier JAR is never an implicit GET.
    const prior = groups.slice(0, saved.index).flat();
    if (!(saved.file instanceof File) || !Number.isSafeInteger(saved.index) || !groups[saved.index] ||
        !/^[a-f0-9]{64}$/.test(saved.seal) || !Number.isSafeInteger(saved.received) || saved.received < 1 ||
        saved.received > groups[saved.index]!.reduce((n, m) => n + m.size, 0) ||
        prior.length !== local.size || prior.some(mod => !local.has(mod.project))) {
      throw new DownloadError("请先核对进度文件和此前各批的模组 ZIP。");
    }
    networkBytes -= saved.received;
  }
  const filename = "BlockIsle-mods-" + version.slice(0, 12);
  const life = new AbortController();
  const { signal } = life;
  const listeners = new Set<() => void>();
  let options = { ...initial };
  let index = 0, written = 0, bytes = 0, network = 0;
  let localCount = 0, localBytes = 0;
  let batch: DownloadBatch | undefined;
  let transfer: AbortController | undefined;
  let decide: ((action: Decision) => void) | undefined;
  let view: SequenceView = { status: "ready", index, groups: groups.length, count, total, received: 0, transferred: 0, localCount, localBytes, verified: 0 };
  let archive: Blob | undefined;
  let rescue: Blob | undefined;
  let closed = false;
  let pauseAfterWrite = false;
  let checkpointing = false;

  function publish(status: Status, current?: DownloadProgress, problem?: string, recheck = false, canPauseWrite = false) {
    if (closed) return;
    view = { status, index, groups: groups.length, count, total, received: bytes + (current?.receivedBytes ?? 0),
      transferred: network + (current?.transferredBytes ?? 0), verified: written + (current?.verified ?? 0),
      localCount, localBytes, current, problem, recheck, canPauseWrite, rescue: rescue ? batch?.snapshot().verified : undefined };
    for (const changed of listeners) changed();
  }

  async function wait(progress: DownloadProgress, message?: string, recheck = false) {
    active(signal);
    const pending = new Promise<Decision>(resolve => { decide = resolve; });
    publish("paused", progress, message, recheck);
    const choice = await pending;
    active(signal);
    return choice;
  }

  async function prepare(current: DownloadBatch) {
    if (!local.size) return true;
    for (;;) {
      active(signal);
      const state = current.snapshot();
      const files = state.items.flatMap(({ mod, local: verified }) => {
        const file = local.get(mod.project);
        return file && !verified ? [file] : [];
      });
      if (!files.length) return true;
      const attempt = transfer = new AbortController();
      publish("checking", state);
      let message: string | undefined;
      try {
        const { added, bytes } = await current.addLocal(files, attempt.signal, undefined, local);
        localCount += added;
        localBytes += bytes;
      } catch {
        active(signal);
        message = "无法读取已有模组。请检查文件是否可用。";
      } finally {
        transfer = undefined;
      }
      active(signal);
      const checked = current.snapshot();
      if (attempt.signal.aborted) {
        if (await wait(checked, undefined, true) === "keep") return false;
        continue;
      }
      const missing = checked.items.find(item => local.has(item.mod.project) && !item.local);
      if (!missing) return true;
      const choice = await wait(checked,
        (message ?? "已有模组与清单不再匹配。") + "本批尚未联网。请重新核对，或放弃本次组包后重新选择。", true);
      if (choice === "keep") return false;
    }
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

  async function restore(current: DownloadBatch, reference: CheckpointRef) {
    publish("restoring");
    // Do not retain a second in-memory batch while processing earlier ZIPs.
    // Read the selected file again, and bind it to the exact consented plan.
    const result = await readCheckpoint(reference.file, { versionId: version, mods: groups.flat(), dependencies: {} }, signal);
    active(signal);
    if (result.seal !== reference.seal || result.index !== index || result.groups.length !== groups.length ||
        result.groups.some((group, i) => group.length !== groups[i]!.length ||
          group.some((mod, j) => mod.project !== groups[i]![j]!.project))) {
      throw new DownloadError("进度文件与刚才核对的内容不同。请重新打开原进度文件。");
    }
    await current.restore(result.pieces, signal);
    active(signal);
    if (current.snapshot().receivedBytes !== reference.received) throw new DownloadError("本批数据已变化，请重新打开进度文件。");
  }

  async function assemble(append: (part: Blob) => Promise<void>) {
    const zip = storedZip();
    for (index = 0; index < groups.length; index++) {
      active(signal);
      const current = batch = createDownloadBatch(groups[index]!);
      if (saved?.index === index) await restore(current, saved);
      active(signal);
      let proceed = await prepare(current) &&
        (current.snapshot().verified === groups[index]!.length || await fill(current));
      active(signal);
      const finished = current.snapshot();
      publish("writing", finished, undefined, false, proceed && index + 1 < groups.length);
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
      // An in-flight ZIP write cannot be interrupted without discarding
      // its entire staging file. Pause at this boundary, before the next GET.
      if (pauseAfterWrite) {
        pauseAfterWrite = false;
        proceed = await wait(finished) !== "keep";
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
      else publish("failed", undefined, error instanceof DownloadError || error instanceof CheckpointError ? error.message : "未能生成 ZIP，请改为逐批保存。");
    } finally {
      batch?.dispose();
      batch = undefined;
      decide = undefined;
    }
  }

  // A checkpoint records the original selection and only this batch's
  // bodies. The ZIP writer still owns all preceding groups. Neither a failed
  // export nor a cancelled browser download may release that staging file.
  async function checkpoint() {
    if (closed || signal.aborted || checkpointing || !batch || !decide || view.status !== "paused" ||
        !view.current?.items.some(item => item.bytes && item.status !== "verified")) return;
    checkpointing = true;
    try {
      const pieces = await batch.savePieces(signal);
      const blob = await writeCheckpoint(version, groups, index, pieces, signal);
      active(signal);
      return { blob, name: filename + "-batch-" + (index + 1) + ".biresume" };
    } finally { checkpointing = false; }
  }

  function choose(action: Exclude<Decision, "cancel">, next?: DownloadOptions) {
    if (closed || checkpointing || view.status !== "paused" || !decide || !["resume", "full", "keep"].includes(action)) return false;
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
    start, choose, cancel, checkpoint, localPlanned: local.size, networkBytes, planned,
    snapshot: () => view,
    subscribe(listener: () => void) {
      if (!closed) listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    pause() {
      if (closed || signal.aborted) return;
      if (view.status === "writing" && view.canPauseWrite) {
        pauseAfterWrite = true;
        publish("stopping", view.current);
        return;
      }
      if ((view.status !== "receiving" && view.status !== "checking") || !transfer) return;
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
