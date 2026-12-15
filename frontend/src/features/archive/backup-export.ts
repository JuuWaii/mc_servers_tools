import { ApiError } from "../../api/errors";
import type { ApiClient } from "../../api/client";

type BackupRequest = { instanceId: string; backupId: string };
type NativeReply = { state: "saved" | "cancelled" | "error"; reason?: string };
type BackupHost = Window & { webkit?: { messageHandlers?: {
  saveBackupArchive?: { postMessage(request: BackupRequest): Promise<NativeReply> };
} } };

const SAVE_ERRORS: Record<string, string> = {
  BACKUP_SAVE_BUSY: "当前已有保存窗口或其他桌面操作正在进行。",
  BACKUP_DAEMON_UNAVAILABLE: "无法连接本机后台，请重新打开控制台后再试。",
  BACKUP_DESTINATION_EXISTS: "该位置已有同名文件，请换一个文件名。",
  BACKUP_DESTINATION_UNAVAILABLE: "无法写入所选位置，请选择可写的文件夹。",
  BACKUP_SAVE_INSUFFICIENT_SPACE: "所选位置的可用空间不足。",
  BACKUP_UNAVAILABLE: "当前备份无法下载，请刷新备份列表后再试。",
  BACKUP_RESPONSE_INVALID: "后台响应未通过备份文件校验。",
  BACKUP_TRANSFER_FAILED: "备份传输未完成，请重试。",
};

export type BackupProgress = {
  received: number;
  total: number | null;
  finishing: boolean;
};

type ExportControls = {
  signal: AbortSignal;
  update: (progress: BackupProgress) => void;
  browser?: boolean;
};

interface FilePickerWindow extends Window {
  showSaveFilePicker?: (options: {
    suggestedName: string;
    types: { description: string; accept: Record<string, string[]> }[];
    excludeAcceptAllOption: boolean;
  }) => Promise<FileSystemFileHandle>;
}

export class BackupDestinationError extends Error {}

function startBrowserDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  try {
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}

async function chooseTarget(filename: string) {
  const host = window as FilePickerWindow;
  if (!host.isSecureContext || host.top !== host || typeof host.showSaveFilePicker !== "function") return null;
  try {
    const handle = await host.showSaveFilePicker({
      suggestedName: filename,
      types: [{ description: "方屿世界备份", accept: { "application/gzip": [".gz"] } }],
      excludeAcceptAllOption: true,
    });
    if (!handle.name.toLowerCase().endsWith(".tar.gz")) throw new BackupDestinationError("请保留备份文件的 .tar.gz 扩展名。");
    return handle;
  } catch (error) {
    if (error instanceof BackupDestinationError) throw error;
    if (error instanceof DOMException && error.name === "AbortError") return "cancelled" as const;
    throw new BackupDestinationError("无法打开文件选择窗口，请尝试浏览器下载。");
  }
}

async function emptyTarget(file: FileSystemFileHandle, original?: number) {
  try {
    const { size, lastModified } = await file.getFile();
    if (size !== 0 || (original != null && original !== lastModified)) {
      throw new BackupDestinationError(original == null ? SAVE_ERRORS.BACKUP_DESTINATION_EXISTS! : "目标文件已经变化，已停止保存。");
    }
    return lastModified;
  } catch (error) {
    if (error instanceof BackupDestinationError) throw error;
    throw new BackupDestinationError("无法核对目标文件，请另选保存位置。");
  }
}

// The server streams gzip without a known wire size. Keep one reader and
// propagate write backpressure instead of retaining an array of received chunks.
function measuredArchive(body: ReadableStream<Uint8Array>, total: number | null, controls: ExportControls) {
  let count = 0;
  let sentAt = -Infinity;
  const magic = [0x1f, 0x8b, 0x08];
  const invalid = () => new ApiError({ status: 200, code: "BACKUP_RESPONSE_INVALID", message: "备份文件不完整或格式错误，请刷新备份后重试。" });
  const stream = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, output) {
      if (count + chunk.byteLength > (total ?? 2 * 1024 ** 3)) throw invalid();
      for (let i = 0; i < chunk.byteLength && count + i < magic.length; i++) {
        if (chunk[i] !== magic[count + i]) throw invalid();
      }
      count += chunk.byteLength;
      output.enqueue(chunk);
      const now = performance.now();
      if (now - sentAt >= 200) {
        controls.update({ received: count, total, finishing: false });
        sentAt = now;
      }
    },
    flush() {
      if (count < 18 || (total !== null && count !== total)) throw invalid();
    },
  }), { signal: controls.signal });
  return { stream, received: () => count };
}

export async function exportBackup(api: ApiClient, instanceId: string, backupId: string,
  controls: ExportControls): Promise<"saved" | "cancelled" | "browser"> {
  const bridge = (window as BackupHost).webkit?.messageHandlers?.saveBackupArchive;
  if (typeof bridge?.postMessage === "function") {
    const result = await bridge.postMessage({ instanceId, backupId });
    if (result?.state === "saved" || result?.state === "cancelled") return result.state;
    throw new Error(SAVE_ERRORS[result?.reason ?? ""] ?? "未能保存备份，请重新选择保存位置后再试。");
  }

  const { signal, update } = controls;
  const filename = `mc001-backup-${backupId}.tar.gz`;
  const handle = controls.browser ? null : await chooseTarget(filename);
  if (handle === "cancelled" || signal.aborted) return "cancelled";

  let writer: FileSystemWritableFileStream | undefined;
  let writing = false;
  try {
    let original: number | undefined;
    if (handle) {
      original = await emptyTarget(handle);
      signal.throwIfAborted();
      writing = true;
      const options = { keepExistingData: false, mode: "exclusive" };
      writer = await handle.createWritable(options);
      writing = false;
    }
    signal.throwIfAborted();
    update({ received: 0, total: null, finishing: false });
    const { body, total } = await api.openBackupArchive(instanceId, backupId, signal);
    const { stream, received } = measuredArchive(body, total, controls);
    if (writer && handle) {
      // Publish only after the reader completed and the target is still empty.
      await stream.pipeTo(writer, { signal, preventClose: true, preventAbort: true });
      await emptyTarget(handle, original);
      signal.throwIfAborted();
      update({ received: received(), total, finishing: true });
      writing = true;
      await writer.close();
      writer = undefined;
      return "saved";
    }
    const blob = await new Response(stream, { headers: { "Content-Type": "application/gzip" } }).blob();
    signal.throwIfAborted();
    update({ received: received(), total, finishing: true });
    startBrowserDownload(blob, filename);
    return "browser";
  } catch (error) {
    if (signal.aborted) return "cancelled";
    if (error instanceof ApiError || error instanceof BackupDestinationError) throw error;
    if (error instanceof DOMException && error.name === "QuotaExceededError") throw new BackupDestinationError(SAVE_ERRORS.BACKUP_SAVE_INSUFFICIENT_SPACE!);
    if (writing || error instanceof DOMException && ["NotAllowedError", "NoModificationAllowedError"].includes(error.name)) {
      throw new BackupDestinationError("写入未完成，请检查目标文件夹的权限和可用空间。");
    }
    throw new Error("备份下载未完成，请检查连接和可用空间后重试。");
  } finally {
    if (writer) await writer.abort().catch(() => {});
  }
}
