import { active, digestHex, MAX_MODS } from "../client-pack/compare";
import type { RestoredPiece, SavedPiece } from "./checkpoint";
import type { ExpectedMod } from "../client-pack/verify";
import { localJar, readLocalDirectory, type LocalEntry } from "./localArchive";
import {
  AttemptError, DownloadError, RangeRejected, busySource, checkResponse, extendedSeconds, interruptible, network, requestFile,
  resumableTag, type Throttled, wrongRange, wrongSize,
} from "./cdn";
import { canPair, readPair, validTail, type SecondLane } from "./dual";
import { jarZip, updateCrc, type StoredJar } from "./zip";

export const MAX_BATCH_BYTES = 128 * 1024 ** 2;
const MAX_LOCAL_READ = 2 * MAX_BATCH_BYTES;
export const MAX_LOCAL_ARCHIVES = 8;
export const MAX_JOINED_BYTES = MAX_BATCH_BYTES * MAX_LOCAL_ARCHIVES;
const readLimit = "一次最多核对 256 MiB 本地文件。请分次选择。";
type ReportArchive = (index: number, total: number) => void;
export { DownloadError, extendedSeconds } from "./cdn";
export { canPair, MIN_DUAL_BYTES } from "./dual";
export type DownloadOptions = {
  connections: 1 | 2 | 4;
  retryInterrupted: boolean;
  extendedWait?: boolean;
  largeFirst?: boolean;
  dual?: boolean;
};

export interface DownloadItem {
  mod: ExpectedMod;
  status: "queued" | "downloading" | "verifying" | "verified" | "failed";
  bytes: number;
  /** Verified against the manifest from a local selection in this session. */
  local?: boolean;
  /** Actual delivery of an optional two-part request, including split checkpoints. */
  dual?: "parallel" | "serial" | "single" | "rejected";
  /** This file declined parallel ranges. Limited to this in-memory selection. */
  singleOnly?: boolean;
  /** Bytes from the midpoint, included in bytes. Persisted only while there is a gap. */
  tailBytes?: number;
  /** Bytes kept from earlier attempts once this attempt actually appends a 206 body. */
  resumedBytes?: number;
  /** The CDN answered this attempt's Range with a full 200. */
  restarted?: boolean;
  /** An explicitly requested full GET has begun replacing an earlier prefix. */
  fullRestarted?: boolean;
  autoRetry?: "waiting" | "attempted";
  /** Only when this failed attempt reached the engine's own network deadline. */
  timeout?: "response" | "body";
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
  /** Next unassigned file in this run. An automatic retry can still go first. */
  nextProject?: string;
  /** The CDN stopped admission for this run. In-flight files can still finish. */
  sourceBusy?: 429 | 503;
  /** Latest explicit Retry-After deadline (Unix milliseconds), never a timer. */
  retryAtMs?: number;
}

export interface DownloadBatch {
  snapshot(): DownloadProgress;
  /** Verify loose JARs or 1–8 saved mod ZIPs. Report the 1-based start of each ZIP only for multi-ZIP selections. */
  addLocal(files: readonly File[], signal: AbortSignal, reportArchive?: ReportArchive,
    matched?: ReadonlyMap<string, File>):
    Promise<{ added: number; skipped: number; bytes: number; archive?: true; archives?: number }>;
  /** Restore only into a fresh batch. This does not grant permission to run. */
  restore(pieces: RestoredPiece[], signal: AbortSignal): Promise<void>;
  savePieces(signal: AbortSignal): Promise<SavedPiece[]>;
  /** Explicit user action only. Overrides last for this run, which skips verified files. */
  run(signal: AbortSignal, onProgress?: (progress: DownloadProgress) => void, options?: DownloadOptions,
    mode?: "resume" | "full", retryLimit?: number): Promise<DownloadProgress>;
  /** Resize this run only. Never starts a run or changes its retry policy. */
  setConnections(n: DownloadOptions["connections"]): boolean;
  /** Move a waiting file to the front without opening or interrupting a GET. */
  prioritize(project: string): boolean;
  /** Pass immutable verified records to a private, ordered ZIP writer. */
  appendVerified(signal: AbortSignal, append: (jar: Readonly<StoredJar>) => Promise<void>): Promise<void>;
  zip(signal: AbortSignal): Promise<Blob>;
  dispose(): void;
}

const invalid = "模组信息无效或重复，请重新选择方屿导出的客户端包。";
const tooLarge = "每个文件和每批总计最多 128 MiB。请减少选择，超大的文件可到 Modrinth 版本页手动下载。";
const busyBatch = "已有一批模组正在处理，请等它结束或先取消。";
const id = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9]{8}$/.test(s);
type Prefix = { data: Uint8Array<ArrayBuffer>; crc: number; tailBytes?: number } &
  ({ tag: string | null; tagHash?: never } | { tagHash: string | null; tag?: never });
type Row = DownloadItem & { url: string; transferred: number; buffered?: number; prefix?: Prefix; jar?: StoredJar };

export function modrinthVersionPage({ project, version }: Pick<ExpectedMod, "project" | "version">) {
  if (!id(project) || !id(version)) throw new DownloadError(invalid);
  return "https://modrinth.com/mod/" + project + "/version/" + version;
}

// Snapshot the six fields of readPlayerManifest before the first GET. title is
// the already decoded CDN leaf. Never resolve a URL or path from the caller.
function plan(mods: readonly ExpectedMod[], merging = false): Row[] {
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
    if (size > MAX_BATCH_BYTES || (!merging && size > MAX_BATCH_BYTES - total)) throw new DownloadError(tooLarge);
    if (merging && size > MAX_JOINED_BYTES - total) throw new DownloadError("合并后的模组合计最多 1 GiB。请减少勾选数量。");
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

async function selectBuffer(row: Row, response: Response, signal: AbortSignal, from: number, end: number): Promise<Prefix> {
  const { headers, status } = response;
  const { size } = row.mod;
  const encoding = headers.get("content-encoding");
  if ((encoding !== null && encoding.toLowerCase() !== "identity") ||
      /^multipart\//i.test(headers.get("content-type") ?? "")) throw new DownloadError(wrongRange);
  const length = headers.get("content-length");
  const range = headers.get("content-range");
  const tag = headers.get("etag");
  if (status === 206) {
    const expected = "bytes " + from + "-" + (end - 1) + "/" + size;
    if (!row.prefix || !row.bytes || range !== expected || !resumableTag(tag) || (row.prefix.tailBytes && !tag) ||
        (row.prefix.tagHash === undefined ? tag !== row.prefix.tag : await tagDigest(tag, signal) !== row.prefix.tagHash)) {
      throw new DownloadError(wrongRange);
    }
    if (length !== null && length !== String(end - from)) throw new DownloadError(wrongSize);
    active(signal);
    return row.prefix;
  }
  if (range !== null) throw new DownloadError(wrongRange);
  if (length !== null && length !== String(size)) throw new DownloadError(wrongSize);
  // Reuse the allocation for a 200, but keep its new CRC and tag separate
  // until the caller commits to overwriting the old bytes.
  return { data: row.prefix?.data ?? new Uint8Array(size), crc: 0, tag };
}

function discard(row: Row) {
  row.bytes = 0;
  delete row.dual;
  delete row.prefix;
  delete row.resumedBytes;
  delete row.restarted;
}

async function receive(row: Row, full: boolean, extendedWait: boolean, parent: AbortSignal, report: (force: boolean) => void,
  throttled: Throttled, lane: SecondLane, pair: boolean): Promise<StoredJar> {
  const { url, mod } = row;
  const middle = Math.floor(mod.size / 2);
  const offset = row.bytes;
  const ranged = !full && offset > 0;
  let replacing = full && offset > 0;
  const responseSeconds = extendedWait ? extendedSeconds.response : 30;
  const bodySeconds = extendedWait ? extendedSeconds.body : 60;
  const local = new AbortController();
  const stop = () => local.abort();
  const { signal } = local;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timeout: DownloadItem["timeout"];
  const arm = (seconds: number, stage?: DownloadItem["timeout"]) => {
    clearTimeout(timer);
    timer = setTimeout(() => { timeout = stage; stop(); }, seconds * 1000);
  };
  let response: Response | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let ended = false;
  let pairing = false;
  let transient = true;
  let reading = false;
  let advanced = false;
  active(parent);
  parent.addEventListener("abort", stop, { once: true });
  try {
    let current: Prefix;
    // One request normally suffices. A saved pair can have exactly one hole.
    // Validate the hole first. A spare connection can fetch the suffix in parallel.
    for (;;) {
      const tail = ranged ? row.prefix?.tailBytes ?? 0 : 0;
      const from = ranged ? row.bytes - tail : 0;
      const end = tail || pair ? middle : mod.size;
      const range = tail || pair ? "bytes=" + from + "-" + (end - 1) : ranged ? "bytes=" + from + "-" : undefined;
      active(signal);
      arm(responseSeconds, "response");
      response = await requestFile(url, signal, range);
      active(signal);
      transient = false;
      try { checkResponse(response, url, throttled); }
      catch (error) { transient = error instanceof AttemptError; throw error; }
      if (full && response.status !== 200) throw new DownloadError("下载源未返回完整文件，请稍后重试或检查 Modrinth 版本页。");
      if (pair && response.status === 206) {
        let saved: Prefix | undefined;
        if (tail) {
          // Authenticate the gap against the saved tag or its checkpoint
          // digest before admitting a second request or modifying either run.
          arm(60);
          try { saved = await selectBuffer(row, response, signal, from, end); }
          catch (error) {
            if (error instanceof DownloadError) throw new RangeRejected(error.message);
            throw error;
          }
          active(signal);
          delete row.prefix;
        }
        clearTimeout(timer);
        // The pair owns both streams and both deadlines until it has stopped.
        pairing = true;
        current = await readPair(row, response, middle, lane, extendedWait, signal, report, throttled,
          prefix => { row.prefix = prefix; }, saved);
        pairing = false;
        ended = true;
        break;
      }

      if (pair) row.dual = "single";
      // Checking a restored ETag may hash locally. Its time is not network wait.
      arm(60);
      current = await selectBuffer(row, response, signal, from, end);
      const prefix = current;
      const partial = response.status === 206;
      const limit = partial ? end : mod.size;
      let cursor = partial ? from : 0;
      if (ranged && !partial) replacing = true;
      if (!replacing) row.prefix = prefix;
      const { data } = prefix;
      reader = response.body!.getReader();
      for (;;) {
        transient = true;
        active(signal);
        arm(bodySeconds, "body");
        reading = true;
        const { value, done } = await interruptible(reader.read(), signal);
        active(signal);
        reading = false;
        transient = false;
        if (done) { ended = true; break; }
        if (!ArrayBuffer.isView(value) || !value.byteLength || value.byteLength !== value.length) {
          throw new DownloadError(wrongSize);
        }
        row.transferred += value.byteLength;
        if (value.byteLength > limit - cursor) throw new DownloadError(wrongSize);
        // A 200 can replace an earlier checkpoint only after its first write.
        const firstFull = replacing && !advanced;
        data.set(value, cursor);
        prefix.crc = updateCrc(prefix.crc, data.subarray(cursor, cursor + value.byteLength));
        cursor += value.byteLength;
        row.bytes = cursor + (prefix.tailBytes ?? 0);
        if (prefix.tailBytes && cursor === middle) {
          prefix.crc = updateCrc(prefix.crc, data.subarray(middle, row.bytes));
          delete prefix.tailBytes;
        }
        if (firstFull) {
          row.prefix = prefix;
          delete row.resumedBytes;
          if (full) row.fullRestarted = true;
          else row.restarted = true;
        }
        const firstSuffix = partial && !advanced;
        advanced = true;
        if (firstSuffix) row.resumedBytes = offset;
        report(firstSuffix || firstFull);
      }
      if (cursor !== limit) throw new DownloadError(wrongSize);
      if (!partial || !tail || row.bytes === mod.size) break;
      // Both runs are now a single prefix. Do not admit a second GET if a
      // peer closed the CDN or the user paused while the first was in flight.
      reader.releaseLock();
      reader = undefined;
      response = undefined;
      ended = false;
      advanced = false;
      transient = true;
      report(true);
      active(signal);
      if (lane() === "closed") throw new AttemptError(busySource, false);
    }
    const { data, crc } = current;
    if (row.bytes !== mod.size) throw new DownloadError(wrongSize);
    row.status = "verifying";
    report(true);
    arm(60);
    const digest = await digestHex("SHA-512", data, signal);
    active(signal);
    if (digest !== mod.sha512) {
      throw new DownloadError("SHA-512 校验未通过，请核对来源和版本或联系服主。");
    }
    return { project: mod.project, version: mod.version, crc, blob: new Blob([data]) };
  } catch (error) {
    if (pairing) throw error;
    if (pair && error instanceof RangeRejected) { discard(row); active(parent); throw error; }
    // A failed full GET before the first write leaves the old prefix intact.
    // After a write only an interrupted, strictly incomplete body can survive.
    const keep = (replacing && !advanced) ||
      ((transient || (signal.aborted && !(error instanceof DownloadError))) && row.bytes > 0 && row.bytes < mod.size &&
        row.prefix && (row.prefix.tagHash !== undefined || resumableTag(row.prefix.tag)));
    const restart = !keep && (offset > 0 || response?.ok || response?.status === 416);
    if (!keep) discard(row);
    active(parent);
    const reason = !signal.aborted ? error instanceof DownloadError ? error.message : network
      : timeout === "response" ? "等待" + (ranged ? "续传" : "下载源") + "响应超时（" + responseSeconds + " 秒）。"
      : timeout === "body" ? "接收文件超时，" + bodySeconds + " 秒内没有新数据。"
      : "文件校验超时，请稍后重试。";
    // A prefix from an earlier run alone never authorizes another GET.
    // Require progress on this validated body followed by a failed read.
    throw new AttemptError(reason + (restart ? "已丢弃未核验的数据，下次将从头下载。" : ""),
      !!keep && reading && advanced, timeout);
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
  for (const { project, bytes, tagHash, tailBytes = 0 } of pieces) {
    active(signal);
    while (cursor < rows.length && rows[cursor]!.mod.project !== project) cursor++;
    const row = rows[cursor++];
    if (!row || !(bytes instanceof Uint8Array) || !bytes.length || bytes.length > row.mod.size ||
        !validTail(row.mod.size, bytes.length, tailBytes, tagHash !== null) ||
        (tagHash !== null && (typeof tagHash !== "string" || !/^[a-f0-9]{64}$/.test(tagHash)))) {
      throw new DownloadError(invalidProgress);
    }
    // Take a private copy before hashing. Restored partial buffers can never
    // be packaged until the entire file passes the manifest's SHA-512.
    const content = new Uint8Array(row.mod.size);
    const head = bytes.length - tailBytes;
    content.set(bytes.subarray(0, head));
    if (tailBytes) content.set(bytes.subarray(head), Math.floor(row.mod.size / 2));
    row.bytes = bytes.length;
    const crc = updateCrc(0, content.subarray(0, head));
    if (row.bytes < row.mod.size) {
      row.prefix = { data: content, crc, tagHash, ...(tailBytes && { tailBytes }) };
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
      const tail = prefix.tailBytes ?? 0;
      const parts = [prefix.data.subarray(0, bytes - tail)];
      if (tail) {
        const middle = Math.floor(mod.size / 2);
        parts.push(prefix.data.subarray(middle, middle + tail));
      }
      pieces.push({ project: mod.project, tagHash, blob: new Blob(parts), ...(tail && { tailBytes: tail }) });
    }
  }
  if (!pieces.length) throw new DownloadError("还没有可保存的进度。");
  return pieces;
}

// The larger aggregate limit only applies to a serial local export.
// A download, restored progress or ordinary ZIP still uses the batch cap.
export function mergeTargets(mods: readonly ExpectedMod[]) {
  return plan(mods, true).map(row => row.mod);
}

function verifiedLocal({ mod, url, transferred }: Row, { crc, data }: Awaited<ReturnType<typeof localJar>>): Row {
  const jar = { project: mod.project, version: mod.version, crc, blob: new Blob([data]) };
  return { mod, url, transferred, jar, local: true, bytes: mod.size, status: "verified" };
}

async function completeArchives(rows: Row[], files: File[], signal: AbortSignal, reportArchive?: ReportArchive) {
  const staged = rows.slice();
  const projects = new Map(rows.map(({ mod }, i) => [mod.project, i]));
  let added = 0, bytes = 0, count = 0, read = 0;
  // A merged ZIP can span many batches. Count every uncompressed body
  // against the same total as eight original ZIPs, but only read matches.
  let remaining = MAX_JOINED_BYTES;
  for (const [i, file] of files.entries()) {
    active(signal);
    if (files.length > 1 && reportArchive) {
      try { reportArchive(i + 1, files.length); }
      catch { throw new DownloadError("无法更新核对进度，请重新选择。"); }
      active(signal);
    }
    // Validate every directory, even if an earlier ZIP filled the batch.
    let entries: LocalEntry[];
    try {
      entries = await readLocalDirectory(file, remaining, signal, MAX_BATCH_BYTES);
      for (const entry of entries) remaining -= entry.size;
    } catch {
      active(signal);
      throw new DownloadError("请使用方屿保存的模组 ZIP（每份 1 至 512 个 JAR，单个 JAR 最多 128 MiB，所有 ZIP 的模组合计最多 1 GiB）。服主发来的玩家套件请在选择清单时打开。");
    }
    count += entries.length;
    for (const entry of entries) {
      active(signal);
      const index = projects.get(entry.project);
      if (index === undefined) continue;
      const row = staged[index]!;
      // A verified copy skips later bodies. Charge mismatches too, but keep
      // looking for a matching SHA-512 in the remaining ZIPs.
      if (row.jar || row.mod.version !== entry.version || row.mod.size !== entry.size) continue;
      if (entry.size > MAX_LOCAL_READ - read) throw new DownloadError(readLimit);
      read += entry.size;
      const result = await localJar(file, entry.size, signal, entry);
      active(signal);
      if (result.hash !== row.mod.sha512) continue;
      staged[index] = verifiedLocal(row, result);
      added++;
      bytes += entry.size;
    }
  }
  return { staged, summary: { added, skipped: count - added, bytes, archive: true as const,
    ...(files.length > 1 && { archives: files.length }) } };
}

async function completeLocal(rows: Row[], files: readonly File[], signal: AbortSignal, reportArchive?: ReportArchive,
  matched?: ReadonlyMap<string, File>) {
  if (!Array.isArray(files) || !files.length || files.length > MAX_MODS) {
    throw new DownloadError("请一次选择 1 至 512 个 JAR 文件。");
  }
  const count = files.length;
  const archives = files.filter(file => file instanceof File && /^.+\.zip$/i.test(file.name));
  if (archives.length) {
    if (matched || archives.length !== count || count > MAX_LOCAL_ARCHIVES || new Set(archives).size !== count) {
      throw new DownloadError("请单独选择 1 至 8 份不同的方屿模组 ZIP，或只选择 JAR 文件。");
    }
    return completeArchives(rows, archives, signal, reportArchive);
  }
  // plan() guarantees a unique digest. Keep the old rows, including all
  // prefixes, intact until every candidate has been checked successfully.
  const staged = rows.slice();
  const missing = new Map<number, Map<string, number>>();
  rows.forEach(({ mod, jar }, i) => {
    if (jar) return;
    const hashes = missing.get(mod.size) ?? new Map<string, number>();
    hashes.set(mod.sha512, i);
    missing.set(mod.size, hashes);
  });
  // Capture the selection and bound all candidate reads before touching
  // a file. Unrelated sizes and repeated references cost no read budget.
  const selected = new Map<File, number>();
  let planned = 0;
  for (let i = 0; i < count; i++) {
    const file = files[i];
    if (!(file instanceof File) || !/^.+\.jar$/i.test(file.name)) {
      throw new DownloadError("请只选择本机的 .jar 模组文件。");
    }
    const size = file.size;
    if (!Number.isSafeInteger(size) || size < 0) throw new DownloadError("文件大小无效，请重新选择。");
    if (!missing.has(size) || selected.has(file)) continue;
    if (size > MAX_LOCAL_READ - planned) throw new DownloadError(readLimit);
    planned += size;
    selected.set(file, size);
  }
  let added = 0, bytes = 0;
  for (const [file, size] of selected) {
    active(signal);
    const candidates = missing.get(size);
    if (!candidates?.size) continue;
    const result = await localJar(file, size, signal);
    active(signal);
    const index = candidates.get(result.hash);
    // Continuous assembly grants each local file permission for its
    // previously matched project only. Never replace an unrelated row.
    if (index === undefined || (matched && matched.get(rows[index]!.mod.project) !== file)) continue;
    staged[index] = verifiedLocal(rows[index]!, result);
    candidates.delete(result.hash);
    added++;
    bytes += size;
  }
  return { staged, summary: { added, skipped: count - added, bytes } };
}

function validConnections(n: unknown): n is DownloadOptions["connections"] {
  return n === 1 || n === 2 || n === 4;
}

function settings(options?: DownloadOptions): Required<DownloadOptions> {
  if (options && typeof options === "object" && !Array.isArray(options) &&
      Object.keys(options).every(key => key === "connections" || key === "retryInterrupted" || key === "extendedWait" || key === "largeFirst" || key === "dual") &&
      Object.hasOwn(options, "connections") && Object.hasOwn(options, "retryInterrupted")) {
    const { connections, retryInterrupted } = options;
    const extendedWait = Object.hasOwn(options, "extendedWait") ? options.extendedWait : undefined;
    const dual = Object.hasOwn(options, "dual") ? options.dual : undefined;
    const largeFirst = Object.hasOwn(options, "largeFirst") ? options.largeFirst : undefined;
    if (validConnections(connections) && typeof retryInterrupted === "boolean" &&
        (extendedWait === undefined || typeof extendedWait === "boolean") &&
        (dual === undefined || typeof dual === "boolean") &&
        (largeFirst === undefined || typeof largeFirst === "boolean")) {
      return { connections, retryInterrupted, extendedWait: extendedWait === true, largeFirst: largeFirst === true, dual: dual === true };
    }
  }
  return { connections: 2, retryInterrupted: false, extendedWait: false, largeFirst: false, dual: false };
}

function pendingBytes(item: DownloadItem, full: boolean) {
  return full ? item.mod.size : item.mod.size - item.bytes;
}

// Only a later, strictly larger request can change a stable descending order.
function changesOrder(items: readonly DownloadItem[], { largeFirst, connections }: Required<DownloadOptions>, full: boolean) {
  if (!largeFirst || connections === 1 || items.length <= connections) return false;
  let count = 0, previous = Infinity, changed = false;
  for (const item of items) {
    if (item.status === "verified") continue;
    const bytes = pendingBytes(item, full);
    if (bytes > previous) changed = true;
    previous = bytes;
    if (++count > connections && changed) return true;
  }
  return false;
}

/** Preview the effect on a pre-run snapshot with the options for that run. */
export function willReorderDownloads(items: readonly DownloadItem[], options?: DownloadOptions, mode: "resume" | "full" = "resume") {
  return changesOrder(items, settings(options), mode === "full");
}

// A delay never occupies a download lane. At most four such timers can be
// created per manual run. Waking idle workers does not itself authorize a GET.
function delayedRetry(row: Row) {
  let ready = false;
  let cancel!: () => void;
  const delay = new Promise<void>(resolve => {
    const timer = setTimeout(() => { ready = true; resolve(); }, 2000);
    cancel = () => { clearTimeout(timer); resolve(); };
  });
  return { row, delay, cancel, get ready() { return ready; } };
}

// Local verification and network runs share the page's batch permit.
let downloading = false;

export function createDownloadBatch(mods: readonly ExpectedMod[], options?: DownloadOptions): DownloadBatch {
  const defaults = settings(options);
  let rows = plan(mods);
  let fresh = true;
  let busy = false;
  let disposed = false;
  let running: AbortController | undefined;
  let resize: DownloadBatch["setConnections"] | undefined;
  let order: { next(): string | undefined; prioritize(project: string): boolean } | undefined;
  let sourceBusy: DownloadProgress["sourceBusy"];
  let retryAtMs: number | undefined;

  function snapshot(): DownloadProgress {
    let receivedBytes = 0, transferredBytes = 0, totalBytes = 0, verified = 0, failed = 0;
    const items = rows.map(({ mod, status, bytes: continuous, buffered = 0, dual, singleOnly, prefix, local, transferred, resumedBytes, restarted, fullRestarted, autoRetry, timeout, error }) => {
      const bytes = continuous + buffered;
      receivedBytes += bytes;
      transferredBytes += transferred;
      totalBytes += mod.size;
      if (status === "verified") verified++;
      if (status === "failed") failed++;
      return { mod, status, bytes, ...(dual && { dual }), ...(singleOnly && { singleOnly }),
        ...(prefix?.tailBytes ? { tailBytes: prefix.tailBytes } :
          status === "downloading" && (dual === "parallel" || dual === "serial") && { tailBytes: buffered }),
        ...(local && { local }), ...(resumedBytes && { resumedBytes }), ...(restarted && { restarted }),
        ...(fullRestarted && { fullRestarted }), ...(autoRetry && { autoRetry }), ...(timeout && { timeout }), ...(error && { error }) };
    });
    const nextProject = order?.next();
    return { items, receivedBytes, transferredBytes, totalBytes, verified, failed, ...(nextProject && { nextProject }),
      ...(sourceBusy && { sourceBusy }), ...(retryAtMs && { retryAtMs }) };
  }

  function ready(signal: AbortSignal) {
    active(signal);
    if (disposed) throw new DownloadError("已清空下载，请重新选择文件。");
    if (busy) throw new DownloadError("当前批次正在处理中，请稍候。");
  }

  return {
    snapshot,
    setConnections(n) {
      return validConnections(n) && !!resize && resize(n);
    },
    prioritize(project) {
      return order?.prioritize(project) ?? false;
    },
    async addLocal(files, signal, reportArchive, matched) {
      ready(signal);
      if (downloading) throw new DownloadError(busyBatch);
      const batch = new AbortController();
      const stop = () => batch.abort();
      signal.addEventListener("abort", stop, { once: true });
      busy = downloading = true;
      running = batch;
      try {
        const { staged, summary } = await completeLocal(rows, files, batch.signal, reportArchive, matched);
        active(batch.signal);
        if (summary.added) {
          rows = staged;
          fresh = false;
          // Keep the CDN deadline for other batches even after completing
          // this one without any further GETs.
          if (rows.every(row => row.jar)) sourceBusy = undefined;
        }
        return summary;
      } catch (error) {
        active(batch.signal);
        if (error instanceof DownloadError) throw error;
        throw new DownloadError("未能核对本地文件，请重新选择。");
      } finally {
        signal.removeEventListener("abort", stop);
        running = undefined;
        busy = downloading = false;
      }
    },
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
    async run(signal, onProgress, options, mode = "resume", retryLimit = 4) {
      ready(signal);
      const full = mode === "full";
      const config = options === undefined ? defaults : settings(options);
      const { connections, retryInterrupted, extendedWait } = config;
      if (downloading) throw new DownloadError(busyBatch);
      if (!globalThis.crypto?.subtle?.digest || typeof fetch !== "function" || typeof ReadableStream === "undefined") {
        throw new DownloadError("浏览器无法安全下载或校验文件。请在新版浏览器中打开工具。");
      }
      // Only this run's unassigned suffix can move. Keep rows in manifest
      // order for progress, checkpoints and ZIPs, even with a single lane.
      const queue = rows.filter(row => !row.jar);
      if (changesOrder(queue, config, full)) queue.sort((a, b) => pendingBytes(b, full) - pendingBytes(a, full));
      fresh = false;
      busy = downloading = true;
      // Even a request supplied at batch creation only applies to the first run.
      defaults.extendedWait = false;
      sourceBusy = retryAtMs = undefined;
      const batch = running = new AbortController();
      const stop = () => batch.abort();
      signal.addEventListener("abort", stop, { once: true });
      let callbackFailed = false;
      let cursor = 0, last = -Infinity;
      let limit = connections, workers = 0;
      let filling = false, reporting = false, returningSlot = false;
      const jobs: Promise<void>[] = [];
      // Consecutive batches share at most four automatic retries per click.
      let retriesLeft = !full && retryInterrupted && Number.isSafeInteger(retryLimit)
        ? Math.min(4, Math.max(0, retryLimit)) : 0;
      const waiting: ReturnType<typeof delayedRetry>[] = [];
      function stopRetries() {
        retriesLeft = 0;
        for (const pending of waiting) {
          pending.cancel();
          delete pending.row.autoRetry;
          if (!batch.signal.aborted) {
            pending.row.status = "failed";
            pending.row.error = busySource;
          }
        }
        waiting.length = 0;
      }
      batch.signal.addEventListener("abort", stopRetries, { once: true });
      function throttled(status: 429 | 503, deadline?: number) {
        // All requests share one origin. Close admission before freeing any
        // slot, including workers woken by cancelled backoffs.
        if (!sourceBusy || status === 429) sourceBusy = status;
        if (deadline && (!retryAtMs || deadline > retryAtMs)) retryAtMs = deadline;
        stopRetries();
      }
      function report(force: boolean) {
        if (!onProgress || batch.signal.aborted || (!force && performance.now() - last < 100)) return;
        last = performance.now();
        reporting = true;
        try { onProgress(snapshot()); }
        catch { callbackFailed = true; stop(); }
        reporting = false;
      }
      // Reserve each worker before it can synchronously report or fetch.
      function fill() {
        if (filling || running !== batch) return;
        filling = true;
        while (!batch.signal.aborted && !sourceBusy && workers < limit && (cursor < queue.length || waiting.length)) {
          workers++;
          jobs.push(worker());
        }
        filling = false;
      }
      async function worker() {
        // Retire excess workers only between files, after verification. The
        // synchronous decrement lets exactly the new limit keep taking work.
        while (!batch.signal.aborted && !sourceBusy && workers <= limit) {
          const next = waiting[0];
          if (!next?.ready && cursor >= queue.length) {
            if (!next) break;
            await next.delay;
            continue;
          }
          // Every worker rechecks the shared queue after waking. Only the
          // worker removing this row may start its one automatic attempt.
          // Filling a hole and appending a suffix use that same worker.
          const retry = next?.ready ? waiting.shift() : undefined;
          // Reserve before reporting so nextProject never points at a file
          // already shown as downloading, even in the admission callback.
          const row = retry ? retry.row : queue[cursor++]!;
          row.status = "downloading";
          delete row.dual;
          delete row.resumedBytes;
          delete row.restarted;
          if (retry) row.autoRetry = "attempted";
          else {
            report(true);
            // A listener can downshift at admission, before fetch. Leave
            // this file next in line if its slot is no longer available.
            if (batch.signal.aborted || workers > limit) {
              row.status = "queued";
              cursor--;
              workers--;
              // Correct the just-reported nextProject. Don't let an observer
              // re-open this same slot in a synchronous resize loop.
              returningSlot = true;
              report(true);
              returningSlot = false;
              return;
            }
          }
          // Use only a spare lane after reserving one per waiting file. Both
          // connections count against the live cap. A downshift before the
          // second GET drains the first half before asking for the rest.
          const pair = config.dual && !row.singleOnly && !retry && !full && canPair(row.mod.size, row.bytes, row.prefix?.tailBytes) &&
            workers + (queue.length - cursor) + waiting.length < limit;
          if (pair) workers++;
          const lane: SecondLane = () => sourceBusy || batch.signal.aborted ? "closed" : workers > limit ? "serial" : "start";
          try {
            const pending = receive(row, full, extendedWait, batch.signal, report, throttled, lane, pair);
            if (retry) report(true);
            const jar = await pending;
            active(batch.signal);
            row.jar = jar;
            delete row.prefix;
            row.status = "verified";
          } catch (error) {
            if (row.bytes === row.mod.size) discard(row);
            if (batch.signal.aborted) { row.status = "queued"; break; }
            if (error instanceof AttemptError && error.interruptedBody && !retry && retriesLeft > 0) {
              retriesLeft--;
              row.status = "queued";
              row.autoRetry = "waiting";
              waiting.push(delayedRetry(row));
            } else {
              if (pair && error instanceof RangeRejected) {
                // This is not an invitation to retry the request automatically. No
                // untrusted range survives, and siblings keep their own settings.
                discard(row);
                row.dual = "rejected";
                row.singleOnly = true;
                row.error = "无法核对双路分段或文件标识。已丢弃分段，重试时此文件将用单路从头下载。";
              } else row.error = error instanceof DownloadError ? error.message : network;
              if (error instanceof AttemptError && error.timeout) row.timeout = error.timeout;
              row.status = "failed";
            }
          } finally {
            if (pair) workers--;
          }
          report(true);
        }
        workers--;
      }
      try {
        for (const row of rows) {
          delete row.autoRetry;
          delete row.timeout;
          if (!row.jar) { row.status = "queued"; delete row.error; delete row.fullRestarted; }
        }
        const accepting = () => !batch.signal.aborted && !sourceBusy && workers > 0;
        order = {
          next: () => accepting() ? queue[cursor]?.mod.project : undefined,
          prioritize(project) {
            if (reporting || !accepting() || !id(project)) return false;
            // Projects are unique. Retries (even those marked queued) and
            // failed or in-flight requests all lie strictly before cursor.
            const index = queue.findIndex(row => row.mod.project === project);
            if (index <= cursor) return false;
            queue.splice(cursor, 0, ...queue.splice(index, 1));
            report(true);
            return true;
          },
        };
        resize = n => {
          if (returningSlot || !accepting()) return false;
          limit = n;
          // A callback can resize before the current GET is issued. Let that
          // worker go first and never re-enter the listener on the same stack.
          if (!filling && workers < limit) {
            if (reporting) queueMicrotask(fill);
            else fill();
          }
          return true;
        };
        fill();
        // An upshift can add workers while an earlier group is pending.
        while (jobs.length) await Promise.all(jobs.splice(0));
        if (callbackFailed) throw new DownloadError("无法更新下载进度，请重试。");
        active(batch.signal);
        return snapshot();
      } finally {
        batch.signal.removeEventListener("abort", stopRetries);
        signal.removeEventListener("abort", stop);
        order = undefined;
        resize = undefined;
        running = undefined;
        busy = downloading = false;
      }
    },
    async appendVerified(signal, append) {
      ready(signal);
      busy = true;
      try {
        for (const { jar } of rows) {
          if (!jar) continue;
          active(signal);
          await append(Object.freeze({ ...jar }));
          active(signal);
          if (disposed) throw new DOMException("已取消。", "AbortError");
        }
      } finally { busy = false; }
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
      sourceBusy = retryAtMs = undefined;
      rows.length = 0;
    },
  };
}
