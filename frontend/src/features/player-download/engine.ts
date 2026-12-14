import { active, digestHex, MAX_MODS } from "../client-pack/compare";
import type { ExpectedMod } from "../client-pack/verify";
import { jarZip, updateCrc, type StoredJar } from "./zip";

export const MAX_BATCH_BYTES = 128 * 1024 ** 2;
export class DownloadError extends Error {}

export interface DownloadItem {
  mod: ExpectedMod;
  status: "queued" | "downloading" | "verifying" | "verified" | "failed";
  bytes: number;
  error?: string;
}

export interface DownloadProgress {
  items: DownloadItem[];
  receivedBytes: number;
  totalBytes: number;
  verified: number;
  failed: number;
}

export interface DownloadBatch {
  snapshot(): DownloadProgress;
  /** Explicit user action only. A second run skips every verified file. */
  run(signal: AbortSignal, onProgress?: (progress: DownloadProgress) => void): Promise<DownloadProgress>;
  zip(signal: AbortSignal): Promise<Blob>;
  dispose(): void;
}

const invalid = "模组信息无效或重复，请重新选择方屿导出的客户端包。";
const tooLarge = "每个文件和每批总计最多 128 MiB。请减少选择，超大的文件可到 Modrinth 版本页手动下载。";
const wrongSize = "文件大小与清单不符，已丢弃。请核对版本或向服主索取新清单。";
const network = "连接中断或浏览器无法读取官方文件。请检查网络后重试，或到 Modrinth 版本页下载。";
const id = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9]{8}$/.test(s);
type Row = DownloadItem & { url: string; jar?: StoredJar };

export function modrinthVersionPage({ project, version }: Pick<ExpectedMod, "project" | "version">) {
  if (!id(project) || !id(version)) throw new DownloadError(invalid);
  return "https://modrinth.com/mod/" + project + "/version/" + version;
}

// Snapshot the six fields of readPlayerManifest before the first GET. title is
// the already decoded CDN leaf. Never resolve a URL or path from the caller.
function plan(mods: readonly ExpectedMod[]): Row[] {
  if (!Array.isArray(mods) || !mods.length || mods.length > MAX_MODS) throw new DownloadError(invalid);
  const projects = new Set<string>(), versions = new Set<string>();
  const hashes = new Set<string>(), paths = new Set<string>();
  const rows: Row[] = [];
  let total = 0;
  for (let i = 0; i < mods.length; i++) {
    const input = mods[i];
    if (!input || typeof input !== "object" || Object.keys(input).length !== 6) throw new DownloadError(invalid);
    const { project, version, title, client, size, sha512 } = input;
    if (!id(project) || !id(version) || (client !== "required" && client !== "optional") ||
        typeof title !== "string" || !/^[\p{L}\p{N}_+ .()\[\]-]{1,200}\.jar$/iu.test(title) ||
        title.startsWith(".") || title.includes("..") || !Number.isSafeInteger(size) || size < 1 ||
        typeof sha512 !== "string" || !/^[a-f0-9]{128}$/.test(sha512)) throw new DownloadError(invalid);
    const url = "https://cdn.modrinth.com/data/" + project + "/versions/" + version + "/" + encodeURIComponent(title);
    const path = (project + "-" + version).toLowerCase();
    if (url.length > 1024 || new URL(url).href !== url || paths.has(path) ||
        projects.has(project) || versions.has(version) || hashes.has(sha512)) throw new DownloadError(invalid);
    if (size > MAX_BATCH_BYTES - total) throw new DownloadError(tooLarge);
    total += size;
    paths.add(path);
    projects.add(project);
    versions.add(version);
    hashes.add(sha512);
    const mod = Object.freeze({ project, version, title, client, size, sha512 });
    rows.push({ mod, url, status: "queued", bytes: 0 });
  }
  return rows;
}

// Abort even if the browser hasn't yet settled the fetch/read. Remove listeners
// on each read instead of accumulating pending Promise.race handlers per chunk.
function interruptible<T>(pending: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new DOMException("已取消。", "AbortError"));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

async function receive(row: Row, parent: AbortSignal, report: (force: boolean) => void): Promise<StoredJar> {
  const { url, mod } = row;
  const local = new AbortController();
  const stop = () => local.abort();
  const { signal } = local;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(stop, ms);
  };
  let response: Response | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let ended = false;
  active(parent);
  parent.addEventListener("abort", stop, { once: true });
  arm(30_000);
  try {
    response = await interruptible(fetch(url, {
      method: "GET", mode: "cors", credentials: "omit", referrer: "", referrerPolicy: "no-referrer",
      redirect: "error", cache: "no-store", signal,
    }), signal);
    active(signal);
    if (response.redirected || response.url !== url || response.type !== "cors") throw new DownloadError(network);
    if (response.status === 429 || response.status === 503) throw new DownloadError("下载源繁忙，请稍后重试。");
    if (response.status !== 200 || !response.body || response.headers.has("content-range")) {
      throw new DownloadError("官方文件暂时不可用，请稍后重试或检查 Modrinth 版本页。");
    }
    const length = response.headers.get("content-length");
    if (length !== null && length !== String(mod.size)) throw new DownloadError(wrongSize);

    reader = response.body.getReader();
    const data = new Uint8Array(mod.size);
    let crc = 0;
    for (;;) {
      arm(60_000);
      const { value, done } = await interruptible(reader.read(), signal);
      active(signal);
      if (done) { ended = true; break; }
      if (!ArrayBuffer.isView(value) || !value.byteLength || value.byteLength !== value.length ||
          value.byteLength > mod.size - row.bytes) throw new DownloadError(wrongSize);
      data.set(value, row.bytes);
      crc = updateCrc(crc, data.subarray(row.bytes, row.bytes + value.byteLength));
      row.bytes += value.byteLength;
      report(false);
      active(signal);
    }
    if (row.bytes !== mod.size) throw new DownloadError(wrongSize);
    row.status = "verifying";
    report(true);
    arm(60_000);
    const digest = await digestHex("SHA-512", data, signal);
    active(signal);
    if (digest !== mod.sha512) {
      throw new DownloadError("SHA-512 校验未通过，已丢弃文件。请核对来源和版本或联系服主。");
    }
    return { project: mod.project, version: mod.version, crc, blob: new Blob([data]) };
  } catch (error) {
    active(parent);
    if (signal.aborted) throw new DownloadError("下载或校验超时，请检查网络后重试。");
    throw error instanceof DownloadError ? error : new DownloadError(network);
  } finally {
    clearTimeout(timer);
    parent.removeEventListener("abort", stop);
    if (!ended) {
      stop();
      const stream = reader ?? response?.body;
      void stream?.cancel().catch(() => {});
    }
    reader?.releaseLock();
  }
}

// Keep the two-request ceiling even if multiple controls submit different
// batches in the same page. There is no automatic queue of deferred actions.
let downloading = false;

export function createDownloadBatch(mods: readonly ExpectedMod[]): DownloadBatch {
  const rows = plan(mods);
  let busy = false;
  let disposed = false;
  let running: AbortController | undefined;

  function snapshot(): DownloadProgress {
    let receivedBytes = 0, totalBytes = 0, verified = 0, failed = 0;
    const items = rows.map(({ mod, status, bytes, error }) => {
      receivedBytes += bytes;
      totalBytes += mod.size;
      if (status === "verified") verified++;
      if (status === "failed") failed++;
      return { mod, status, bytes, ...(error && { error }) };
    });
    return { items, receivedBytes, totalBytes, verified, failed };
  }

  function ready(signal: AbortSignal) {
    active(signal);
    if (disposed) throw new DownloadError("已清空下载，请重新选择文件。");
    if (busy) throw new DownloadError("当前批次正在处理中，请稍候。");
  }

  return {
    snapshot,
    async run(signal, onProgress) {
      ready(signal);
      if (downloading) throw new DownloadError("已有一批模组正在下载，请等它结束或先取消。");
      if (!globalThis.crypto?.subtle?.digest || typeof fetch !== "function" || typeof ReadableStream === "undefined") {
        throw new DownloadError("浏览器无法安全下载或校验文件。请在新版浏览器中打开工具。");
      }
      busy = downloading = true;
      const batch = running = new AbortController();
      const stop = () => batch.abort();
      signal.addEventListener("abort", stop, { once: true });
      let callbackFailed = false;
      let cursor = 0, last = -Infinity;
      function report(force: boolean) {
        if (!onProgress || batch.signal.aborted || (!force && performance.now() - last < 100)) return;
        last = performance.now();
        try { onProgress(snapshot()); }
        catch { callbackFailed = true; stop(); }
      }
      async function worker() {
        while (!batch.signal.aborted && cursor < rows.length) {
          const row = rows[cursor++]!;
          if (row.jar) continue;
          row.status = "downloading";
          report(true);
          try {
            const jar = await receive(row, batch.signal, report);
            active(batch.signal);
            row.jar = jar;
            row.status = "verified";
          } catch (error) {
            row.bytes = 0;
            if (batch.signal.aborted) { row.status = "queued"; return; }
            row.error = error instanceof DownloadError ? error.message : network;
            row.status = "failed";
          }
          report(true);
        }
      }
      try {
        for (const row of rows) {
          if (!row.jar) { row.status = "queued"; delete row.error; }
        }
        await Promise.all([worker(), worker()]);
        if (callbackFailed) throw new DownloadError("无法更新下载进度，请重试。");
        active(batch.signal);
        return snapshot();
      } finally {
        signal.removeEventListener("abort", stop);
        running = undefined;
        busy = downloading = false;
      }
    },
    async zip(signal) {
      ready(signal);
      busy = true;
      try {
        await Promise.resolve();
        active(signal);
        if (disposed) throw new DOMException("已取消。", "AbortError");
        const verified = rows.flatMap(row => row.jar ? [row.jar] : []);
        if (!verified.length) throw new DownloadError("本批还没有校验通过的文件。");
        return jarZip(verified);
      } finally { busy = false; }
    },
    dispose() {
      disposed = true;
      running?.abort();
      rows.length = 0;
    },
  };
}
