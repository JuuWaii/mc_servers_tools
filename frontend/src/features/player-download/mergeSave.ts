import { active } from "../client-pack/compare";
import { DownloadError } from "./engine";
import type { MergePlan, MergeReport } from "./merge";

interface SaveWindow extends Window {
  showSaveFilePicker?: (options: {
    suggestedName: string;
    types: { description: string; accept: Record<string, string[]> }[];
    excludeAcceptAllOption: boolean;
  }) => Promise<FileSystemFileHandle>;
}

export function canPickMerge() {
  // The hosted tool's sandbox still exposes a picker that throws on use.
  // A locally opened file may also have an opaque origin, but can prompt.
  return window.isSecureContext && window.top === window &&
    (window.location.protocol === "file:" || (window.origin !== "null" && window.origin === window.location.origin)) &&
    typeof (window as SaveWindow).showSaveFilePicker === "function";
}

async function emptyTarget(handle: FileSystemFileHandle, expected?: number) {
  const { size, lastModified } = await handle.getFile();
  if (size !== 0 || !Number.isSafeInteger(lastModified) || (expected !== undefined && lastModified !== expected)) {
    throw new DownloadError(expected === undefined ? "目标已有内容，请换一个新文件名。" : "目标文件已经变化，已停止保存。");
  }
  return lastModified;
}

function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  try {
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}

type SaveOptions = {
  signal: AbortSignal;
  browser: boolean;
  report: MergeReport;
  committing: () => void;
};

// A directory listing never grants permission to write. Only the button
// that invokes this function opens a picker or starts a browser download.
export async function saveMerge(plan: MergePlan, version: string, { signal, browser, report, committing }: SaveOptions) {
  if (!/^[a-f0-9]{64}$/.test(version) || plan.missing.length) throw new DownloadError("请先核对清单和各批模组。");
  const filename = "BlockIsle-mods-" + version.slice(0, 12) + "-merged.zip";
  let writer: FileSystemWritableFileStream | undefined;
  let choosing = false;
  let closing = false;
  try {
    active(signal);
    if (browser) {
      const result = await plan.blob(signal, report);
      active(signal);
      committing();
      active(signal);
      download(result, filename);
      return "browser";
    }
    if (!canPickMerge()) throw new DownloadError("当前浏览器不支持选择保存位置。");
    choosing = true;
    const handle = await (window as SaveWindow).showSaveFilePicker!({
      suggestedName: filename, excludeAcceptAllOption: true,
      types: [{ description: "方屿模组 ZIP", accept: { "application/zip": [".zip"] } }],
    });
    choosing = false;
    active(signal);
    if (!/\.zip$/i.test(handle.name)) throw new DownloadError("请保留 .zip 扩展名并选择新文件。");
    const before = await emptyTarget(handle);
    active(signal);
    const options = { keepExistingData: false, mode: "exclusive" };
    const target = await handle.createWritable(options);
    writer = target;
    await plan.write(part => target.write(part), signal, report);
    await emptyTarget(handle, before);
    active(signal);
    committing();
    active(signal);
    closing = true;
    await target.close();
    writer = undefined;
    return "saved";
  } catch (error) {
    if ((!closing && signal.aborted) || (choosing && error instanceof DOMException && error.name === "AbortError")) {
      return "cancelled";
    }
    if (error instanceof DownloadError) throw error;
    if (error instanceof DOMException && error.name === "QuotaExceededError") {
      throw new DownloadError("目标空间不足，请腾出空间或换一个位置。");
    }
    throw new DownloadError(browser ? "浏览器未能保存合并文件，请检查下载权限。" :
      "无法保存合并文件，请检查目标文件夹权限、可用空间和文件是否被占用。");
  } finally {
    if (writer) await writer.abort().catch(() => {});
  }
}
