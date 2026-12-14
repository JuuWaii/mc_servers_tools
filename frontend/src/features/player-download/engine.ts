import { active, digestHex, MAX_MODS } from "../client-pack/compare";
import type { RestoredPiece, SavedPiece } from "./checkpoint";
import type { ExpectedMod } from "../client-pack/verify";
import { jarZip, updateCrc, type StoredJar } from "./zip";

export const MAX_BATCH_BYTES = 128 * 1024 ** 2;
export class DownloadError extends Error {}

export interface DownloadItem {
  mod: ExpectedMod;
  status: "queued" | "downloading" | "verifying" | "verified" | "failed";
  bytes: number;
  /** Bytes kept from earlier runs once this attempt actually appends a 206 body. */
  resumedBytes?: number;
  /** The CDN answered this attempt's Range with a full 200. */
  restarted?: boolean;
  error?: string;
}

export interface DownloadProgress {
  items: DownloadItem[];
  receivedBytes: number;
  /** Body bytes read since batch creation, including discarded and repeated bytes. */
  transferredBytes: number;
  totalBytes: number;
  verified: number;
  failed: number;
}

export interface DownloadBatch {
  snapshot(): DownloadProgress;
  /** Restore only into a fresh batch. This does not grant permission to run. */
  restore(pieces: RestoredPiece[], signal: AbortSignal): Promise<void>;
  savePieces(signal: AbortSignal): Promise<SavedPiece[]>;
  /** Explicit user action only. A second run skips every verified file. */
  run(signal: AbortSignal, onProgress?: (progress: DownloadProgress) => void): Promise<DownloadProgress>;
  zip(signal: AbortSignal): Promise<Blob>;
  dispose(): void;
}

const invalid = "模组信息无效或重复，请重新选择方屿导出的客户端包。";
const tooLarge = "每个文件和每批总计最多 128 MiB。请减少选择，超大的文件可到 Modrinth 版本页手动下载。";
const wrongSize = "文件大小与清单不符，请核对版本或向服主索取新清单。";
const wrongRange = "无法核对续传范围或文件已变化。";
const network = "连接中断或浏览器无法读取官方文件。请检查网络后重试，或到 Modrinth 版本页下载。";
const id = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9]{8}$/.test(s);
type Prefix = { data: Uint8Array<ArrayBuffer>; crc: number } &
  ({ tag: string | null; tagHash?: never } | { tagHash: string | null; tag?: never });
type Row = DownloadItem & { url: string; transferred: number; prefix?: Prefix; jar?: StoredJar };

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
    rows.push({ mod, url, status: "queued", bytes: 0, transferred: 0 });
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

// A hidden/absent ETag is allowed only on both sides of a splice. Never
// forward opaque header values to the CDN or expose them in progress events.
function resumableTag(tag: string | null) {
  return tag === null || (tag.length <= 256 && /^"[\x21\x23-\x7e]*"$/.test(tag));
}

async function selectBuffer(row: Row, response: Response, signal: AbortSignal): Promise<Prefix> {
  const { headers, status } = response;
  const { size } = row.mod;
  const encoding = headers.get("content-encoding");
  if ((encoding !== null && encoding.toLowerCase() !== "identity") ||
      /^multipart\//i.test(headers.get("content-type") ?? "")) throw new DownloadError(wrongRange);
  const length = headers.get("content-length");
  const range = headers.get("content-range");
  const tag = headers.get("etag");
  if (status === 206) {
    const expected = "bytes " + row.bytes + "-" + (size - 1) + "/" + size;
    if (!row.prefix || !row.bytes || range !== expected || !resumableTag(tag) ||
        (row.prefix.tagHash === undefined ? tag !== row.prefix.tag : await tagDigest(tag, signal) !== row.prefix.tagHash)) {
      throw new DownloadError(wrongRange);
    }
    if (length !== null && length !== String(size - row.bytes)) throw new DownloadError(wrongSize);
    active(signal);
    return row.prefix;
  }
  if (range !== null) throw new DownloadError(wrongRange);
  if (length !== null && length !== String(size)) throw new DownloadError(wrongSize);
  // A server ignoring Range has already supplied the one permitted full GET.
  // Reuse the allocation, but require a complete overwrite and start CRC anew.
  return { data: row.prefix?.data ?? new Uint8Array(size), crc: 0, tag };
}

function discard(row: Row) {
  row.bytes = 0;
  delete row.prefix;
  delete row.resumedBytes;
  delete row.restarted;
}

async function receive(row: Row, parent: AbortSignal, report: (force: boolean) => void): Promise<StoredJar> {
  const { url, mod } = row;
  const offset = row.bytes;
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
  let transient = true;
  active(parent);
  parent.addEventListener("abort", stop, { once: true });
  arm(30_000);
  try {
    response = await interruptible(fetch(url, {
      method: "GET", mode: "cors", credentials: "omit", referrer: "", referrerPolicy: "no-referrer",
      redirect: "error", cache: "no-store", signal,
      ...(offset > 0 && { headers: { Range: "bytes=" + offset + "-" } }),
    }), signal);
    active(signal);
    transient = false;
    if (response.redirected || response.url !== url || response.type !== "cors") throw new DownloadError(network);
    if (response.status === 408 || response.status === 429 || response.status >= 500) {
      transient = true;
      throw new DownloadError("下载源繁忙，请稍后重试。");
    }
    if (response.status === 416) throw new DownloadError(wrongRange);
    if ((response.status !== 200 && response.status !== 206) || !response.body) {
      throw new DownloadError("官方文件暂时不可用，请稍后重试或检查 Modrinth 版本页。");
    }

    const prefix = row.prefix = await selectBuffer(row, response, signal);
    const { data } = prefix;
    reader = response.body.getReader();
    if (offset && response.status === 200) {
      row.bytes = 0;
      row.restarted = true;
      report(true);
    }
    for (;;) {
      transient = true;
      active(signal);
      arm(60_000);
      const { value, done } = await interruptible(reader.read(), signal);
      active(signal);
      transient = false;
      if (done) { ended = true; break; }
      if (!ArrayBuffer.isView(value) || !value.byteLength || value.byteLength !== value.length) {
        throw new DownloadError(wrongSize);
      }
      row.transferred += value.byteLength;
      if (value.byteLength > mod.size - row.bytes) throw new DownloadError(wrongSize);
      data.set(value, row.bytes);
      prefix.crc = updateCrc(prefix.crc, data.subarray(row.bytes, row.bytes + value.byteLength));
      const firstSuffix = response.status === 206 && row.bytes === offset;
      row.bytes += value.byteLength;
      if (firstSuffix) row.resumedBytes = offset;
      report(firstSuffix);
    }
    if (row.bytes !== mod.size) throw new DownloadError(wrongSize);
    row.status = "verifying";
    report(true);
    arm(60_000);
    const digest = await digestHex("SHA-512", data, signal);
    active(signal);
    if (digest !== mod.sha512) {
      throw new DownloadError("SHA-512 校验未通过，请核对来源和版本或联系服主。");
    }
    return { project: mod.project, version: mod.version, crc: prefix.crc, blob: new Blob([data]) };
  } catch (error) {
    // Only an interrupted transport can keep a strictly incomplete prefix.
    // EOF mismatches, failed verification and invalid responses fail closed.
    const keep = (transient || (signal.aborted && !(error instanceof DownloadError))) && row.bytes > 0 && row.bytes < mod.size && row.prefix &&
      (row.prefix.tagHash !== undefined || resumableTag(row.prefix.tag));
    const restart = !keep && (offset > 0 || response?.ok || response?.status === 416);
    if (!keep) discard(row);
    active(parent);
    const reason = signal.aborted ? "下载或校验超时，请检查网络后重试。" :
      error instanceof DownloadError ? error.message : network;
    throw new DownloadError(reason + (restart ? "已丢弃未核验的数据，下次将从头下载。" : ""));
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

async function restoreRows(rows: Row[], pieces: RestoredPiece[], signal: AbortSignal) {
  const invalidProgress = "进度文件与本批模组不符。请检查清单或重新下载。";
  if (!Array.isArray(pieces) || !pieces.length || pieces.length > rows.length) throw new DownloadError(invalidProgress);
  let cursor = 0;
  for (const { project, bytes, tagHash } of pieces) {
    active(signal);
    while (cursor < rows.length && rows[cursor]!.mod.project !== project) cursor++;
    const row = rows[cursor++];
    if (!row || !(bytes instanceof Uint8Array) || !bytes.length || bytes.length > row.mod.size ||
        (tagHash !== null && (typeof tagHash !== "string" || !/^[a-f0-9]{64}$/.test(tagHash)))) {
      throw new DownloadError(invalidProgress);
    }
    // Take a private copy before hashing. Restored partial buffers can never
    // be packaged until the entire file passes the manifest's SHA-512.
    const content = new Uint8Array(row.mod.size);
    content.set(bytes);
    row.bytes = bytes.length;
    const crc = updateCrc(0, content.subarray(0, row.bytes));
    if (row.bytes < row.mod.size) {
      row.prefix = { data: content, crc, tagHash };
    } else {
      if (tagHash !== null || await digestHex("SHA-512", content, signal) !== row.mod.sha512) {
        throw new DownloadError(invalidProgress);
      }
      active(signal);
      row.jar = { project, version: row.mod.version, crc, blob: new Blob([content]) };
      row.status = "verified";
    }
  }
}

async function tagDigest(tag: string | null, signal: AbortSignal) {
  return tag === null ? null : digestHex("SHA-256", new TextEncoder().encode(tag), signal);
}

async function keepPieces(rows: Row[], signal: AbortSignal) {
  const pieces: SavedPiece[] = [];
  for (const { mod, jar, prefix, bytes } of rows) {
    active(signal);
    if (jar) {
      pieces.push({ project: mod.project, tagHash: null, blob: jar.blob });
    } else if (prefix && bytes > 0 && bytes < mod.size) {
      const tagHash = prefix.tagHash !== undefined ? prefix.tagHash : await tagDigest(prefix.tag, signal);
      pieces.push({ project: mod.project, tagHash, blob: new Blob([prefix.data.subarray(0, bytes)]) });
    }
  }
  if (!pieces.length) throw new DownloadError("还没有可保存的进度。");
  return pieces;
}

// Keep the two-request ceiling even if multiple controls submit different
// batches in the same page. There is no automatic queue of deferred actions.
let downloading = false;

export function createDownloadBatch(mods: readonly ExpectedMod[]): DownloadBatch {
  let rows = plan(mods);
  let fresh = true;
  let busy = false;
  let disposed = false;
  let running: AbortController | undefined;

  function snapshot(): DownloadProgress {
    let receivedBytes = 0, transferredBytes = 0, totalBytes = 0, verified = 0, failed = 0;
    const items = rows.map(({ mod, status, bytes, transferred, resumedBytes, restarted, error }) => {
      receivedBytes += bytes;
      transferredBytes += transferred;
      totalBytes += mod.size;
      if (status === "verified") verified++;
      if (status === "failed") failed++;
      return { mod, status, bytes, ...(resumedBytes && { resumedBytes }), ...(restarted && { restarted }),
        ...(error && { error }) };
    });
    return { items, receivedBytes, transferredBytes, totalBytes, verified, failed };
  }

  function ready(signal: AbortSignal) {
    active(signal);
    if (disposed) throw new DownloadError("已清空下载，请重新选择文件。");
    if (busy) throw new DownloadError("当前批次正在处理中，请稍候。");
  }

  return {
    snapshot,
    async restore(pieces, signal) {
      ready(signal);
      if (!fresh) throw new DownloadError("请先返回选择，再打开保存的进度。");
      busy = true;
      try {
        const staged = plan(rows.map(({ mod }) => mod));
        await restoreRows(staged, pieces, signal);
        active(signal);
        if (disposed) throw new DOMException("已取消。", "AbortError");
        rows = staged;
        fresh = false;
      } finally { busy = false; }
    },
    async savePieces(signal) {
      ready(signal);
      busy = true;
      try {
        const pieces = await keepPieces(rows, signal);
        active(signal);
        if (disposed) throw new DOMException("已取消。", "AbortError");
        return pieces;
      } finally { busy = false; }
    },
    async run(signal, onProgress) {
      ready(signal);
      if (downloading) throw new DownloadError("已有一批模组正在下载，请等它结束或先取消。");
      if (!globalThis.crypto?.subtle?.digest || typeof fetch !== "function" || typeof ReadableStream === "undefined") {
        throw new DownloadError("浏览器无法安全下载或校验文件。请在新版浏览器中打开工具。");
      }
      fresh = false;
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
          delete row.resumedBytes;
          delete row.restarted;
          report(true);
          try {
            const jar = await receive(row, batch.signal, report);
            active(batch.signal);
            row.jar = jar;
            delete row.prefix;
            row.status = "verified";
          } catch (error) {
            if (row.bytes === row.mod.size) discard(row);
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
