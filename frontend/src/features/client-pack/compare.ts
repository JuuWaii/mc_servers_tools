import type { ClientPlan } from "../../api/client-pack";
import {
  check, ComparisonError, FORMAT, INTEGRITY, KIT_PREFIX_BYTES, MAX_KIT, MAX_MRPACK, readIndex, startsKit,
} from "./archive-reader";

export interface PackFile {
  version: string;
  client: "required" | "optional";
  size: number;
}

export interface PackChange {
  project: string;
  title: string;
  kind: "added" | "removed" | "updated" | "requirement";
  before?: PackFile;
  after?: PackFile;
}

export interface PackDiff {
  identical: boolean;
  previousVersionId: string;
  currentVersionId: string;
  before: Record<string, string>;
  after: Record<string, string>;
  downloadBytes: number;
  unchanged: number;
  changes: PackChange[];
}

export const MAX_MODS = 512;
const CURRENT = "当前客户端方案不完整，请重新核对后再比较。";
const ID = /^[A-Za-z0-9]{8}$/;
const SHA512 = /^[a-f0-9]{128}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const CDN = /^https:\/\/cdn\.modrinth\.com\/data\/([A-Za-z0-9]{8})\/versions\/([A-Za-z0-9]{8})\/([^/?#\s\\]+\.jar)$/i;

export function active(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException("已取消。", "AbortError");
}

// Reject immediately even while the browser is reading or computing a digest.
// Never surface browser I/O errors containing a filename or the abort reason.
function pending<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new DOMException("已取消。", "AbortError"));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    task.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

export async function digestHex(algorithm: "SHA-256" | "SHA-512", data: BufferSource, signal: AbortSignal) {
  active(signal);
  const hash = await pending(crypto.subtle.digest(algorithm, data), signal);
  active(signal);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function readLocalFile(file: Blob, signal: AbortSignal): Promise<ArrayBuffer> {
  active(signal);
  if (typeof file.arrayBuffer === "function") return pending(file.arrayBuffer(), signal);
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const stop = () => reader.abort();
    reader.onload = () => {
      if (reader.result && typeof reader.result !== "string") resolve(reader.result);
      else reject(new Error(FORMAT));
    };
    reader.onerror = reader.onabort = () => reject(new Error(FORMAT));
    reader.onloadend = () => signal.removeEventListener("abort", stop);
    reader.readAsArrayBuffer(file);
    signal.addEventListener("abort", stop, { once: true });
  });
}

// Bound container depth and cardinality before JSON.parse, including inputs
// with valid CRCs but millions of tiny elements. Brackets in URLs are data.
function parseIndex(data: Uint8Array): unknown {
  let quoted = false, depth = 0, commas = 0;
  for (let i = 0; i < data.length; i++) {
    const byte = data[i];
    if (quoted && byte === 92) i++;
    else if (byte === 34) quoted = !quoted;
    else if (!quoted) {
      if (byte === 91 || byte === 123) check(++depth <= 4);
      if (byte === 93 || byte === 125) check(--depth >= 0);
      if (byte === 44) check(++commas <= 6 + 7 * MAX_MODS);
    }
  }
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  const index: unknown = JSON.parse(text);
  // The original is compact JSON. This also rejects duplicate object keys.
  check(JSON.stringify(index) === text);
  return index;
}

function record(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function dependencies(value: unknown, mods: number, message: string): Record<string, string> {
  check(value && typeof value === "object" && !Array.isArray(value), message);
  const keys = Object.keys(value);
  check(keys.length === 1 || keys.length === 2, message);
  const loader = keys.find(key => key !== "minecraft");
  check(record(value, loader === undefined ? ["minecraft"] : ["minecraft", loader]) &&
    typeof value.minecraft === "string" && /^\d{1,4}\.\d{1,4}(?:\.\d{1,4})?$/.test(value.minecraft), message);
  const result: Record<string, string> = { minecraft: value.minecraft };
  if (loader !== undefined) {
    const version = value[loader];
    check(["fabric-loader", "forge", "neoforge"].includes(loader) && typeof version === "string" &&
      version.length <= 40 && /^\d{1,4}(?:\.\d{1,5}){1,4}(?:[-+][a-zA-Z0-9.]+)?$/.test(version), message);
    result[loader] = version;
  } else check(mods === 0, message);
  return result;
}

interface Mod {
  title: string;
  sha512: string;
  file: PackFile;
}

function inventory(message: string) {
  const mods = new Map<string, Mod>();
  const versions = new Set<string>();
  function add(project: string, version: string, title: string, sha512: string, size: unknown, client: unknown) {
    check(ID.test(project) && ID.test(version) && !mods.has(project) && !versions.has(version) &&
      SHA512.test(sha512) && typeof size === "number" && Number.isSafeInteger(size) && size > 0 &&
      size <= 512 * 1024 * 1024 && (client === "required" || client === "optional"), message);
    versions.add(version);
    mods.set(project, { title, sha512, file: { version, size, client } });
  }
  return { mods, add };
}

function previousPlan(index: unknown) {
  check(record(index, ["formatVersion", "game", "name", "versionId", "dependencies", "files"]) &&
    index.formatVersion === 1 && index.game === "minecraft" && typeof index.versionId === "string" &&
    SHA256.test(index.versionId) && Array.isArray(index.files) && index.files.length <= MAX_MODS);
  const before = dependencies(index.dependencies, index.files.length, FORMAT);
  check(index.name === "BlockIsle " + before.minecraft);
  const { mods, add } = inventory(FORMAT);
  for (const row of index.files) {
    check(record(row, ["path", "hashes", "env", "downloads", "fileSize"]) &&
      record(row.hashes, ["sha1", "sha512"]) && typeof row.hashes.sha1 === "string" &&
      /^[a-f0-9]{40}$/.test(row.hashes.sha1) && typeof row.hashes.sha512 === "string" &&
      record(row.env, ["client", "server"]) &&
      (row.env.server === "required" || row.env.server === "optional" || row.env.server === "unsupported") &&
      Array.isArray(row.downloads) && row.downloads.length === 1);
    const url: unknown = row.downloads[0];
    check(typeof url === "string" && url.length <= 1024);
    const match = CDN.exec(url);
    check(match && new URL(url).href === url);
    const project = match[1]!, version = match[2]!;
    const filename = decodeURIComponent(match[3]!);
    check(/^[\p{L}\p{N}_+ .()\[\]-]{1,200}\.jar$/iu.test(filename) &&
      !filename.startsWith(".") && !filename.includes("..") && row.path === "mods/" + project + "-" + version + ".jar");
    add(project, version, filename, row.hashes.sha512, row.fileSize, row.env.client);
  }
  return { before, mods, versionId: index.versionId, content: JSON.stringify({ dependencies: index.dependencies, files: index.files }) };
}

function currentPlan(plan: ClientPlan) {
  check(plan?.ready === true && typeof plan.versionId === "string" && SHA256.test(plan.versionId) &&
    Array.isArray(plan.mods) && plan.mods.length <= MAX_MODS, CURRENT);
  const after = dependencies(plan.dependencies, plan.mods.length, CURRENT);
  const { mods, add } = inventory(CURRENT);
  for (const item of plan.mods) {
    const mod: typeof item & { project?: string; sha512?: string; size?: number } = item;
    check(mod && mod.project != null && mod.sha512 != null && mod.size != null,
      "当前后台缺少模组对比信息，请升级方屿后台后重新核对客户端。");
    check(typeof mod.project === "string" && typeof mod.version === "string" && typeof mod.sha512 === "string" &&
      typeof mod.title === "string" && mod.title.trim() && mod.title.length <= 100 && !/[\p{Cc}\p{Cf}]/u.test(mod.title), CURRENT);
    add(mod.project, mod.version, mod.title, mod.sha512, mod.size, mod.client);
  }
  return { after, mods, versionId: plan.versionId };
}

function diff(previous: Awaited<ReturnType<typeof readCheckedArchive>>, current: ReturnType<typeof currentPlan>): PackDiff {
  const { before } = previous, { after } = current;
  const changes: PackChange[] = [];
  let unchanged = 0, downloadBytes = 0;
  const projects = new Set([...previous.mods.keys(), ...current.mods.keys()]);
  for (const project of [...projects].sort()) {
    const old = previous.mods.get(project), next = current.mods.get(project);
    if (!next) {
      changes.push({ project, title: project, kind: "removed", before: old!.file });
      continue;
    }
    const { title, file } = next;
    if (!old) {
      changes.push({ project, title, kind: "added", after: file });
    } else if (old.file.version !== file.version || old.sha512 !== next.sha512 || old.file.size !== file.size) {
      changes.push({ project, title, kind: "updated", before: old.file, after: file });
    } else if (old.file.client !== file.client) {
      changes.push({ project, title, kind: "requirement", before: old.file, after: file });
      continue;
    } else {
      unchanged++;
      continue;
    }
    downloadBytes += file.size;
  }
  return {
    identical: !changes.length && JSON.stringify(before) === JSON.stringify(after),
    previousVersionId: previous.versionId, currentVersionId: current.versionId,
    before, after, downloadBytes, unchanged, changes,
  };
}

// Share only validated metadata with the local checker. The original JSON,
// download URLs and local filenames stay out of both public result types.
export async function readCheckedArchive(previous: File, signal: AbortSignal) {
  try {
    active(signal);
    const size = previous.size;
    check(Number.isSafeInteger(size) && size > 0 && size <= MAX_KIT);
    check(globalThis.crypto?.subtle, "浏览器无法校验旧包，请使用本机、HTTPS 或桌面应用。");
    if (size > MAX_MRPACK) {
      const header = await readLocalFile(previous.slice(0, KIT_PREFIX_BYTES), signal);
      active(signal);
      check(startsKit(header));
    }
    const buffer = await readLocalFile(previous, signal);
    active(signal);
    check(buffer.byteLength === size);
    const { data, kitName } = await readIndex(buffer, bytes => digestHex("SHA-256", bytes, signal));
    active(signal);
    const { before, mods, versionId, content } = previousPlan(parseIndex(data));
    const hash = await digestHex("SHA-256", new TextEncoder().encode(content), signal);
    check(hash === versionId && (!kitName || kitName === "BlockIsle-client-" + hash.slice(0, 12) + ".mrpack"), INTEGRITY);
    return { before, mods, versionId, isKit: kitName !== undefined };
  } catch (error) {
    active(signal);
    if (error instanceof ComparisonError) throw error;
    throw new ComparisonError(FORMAT);
  }
}

// CRC and versionId establish internal consistency only. The old archive is
// never an authority for a title, a download location or an installation.
export async function comparePlayerPack(previous: File, current: ClientPlan, signal: AbortSignal): Promise<PackDiff> {
  try {
    active(signal);
    const next = currentPlan(current);
    const old = await readCheckedArchive(previous, signal);
    active(signal);
    return diff(old, next);
  } catch (error) {
    active(signal);
    if (error instanceof ComparisonError) throw error;
    throw new Error(FORMAT);
  }
}
