import { active, digestHex, MAX_MODS, readLocalFile } from "../client-pack/compare";
import type { ExpectedMod, PlayerManifest } from "../client-pack/verify";
import { MAX_BATCH_BYTES } from "./engine";
import { validTail } from "./dual";
import { BATCH_TARGETS, type BatchTarget, planBatches } from "./selection";

export type SavedPiece = { project: string; blob: Blob; tagHash: string | null; tailBytes?: number };
// A local reference for a second, bounded read when its batch is reached.
// The seal pins the plan and every body digest, never a filesystem path.
export type CheckpointRef = Readonly<{ file: File; seal: string; index: number; received: number }>;
export type RestoredPiece = { project: string; bytes: Uint8Array<ArrayBuffer>; tagHash: string | null; tailBytes?: number };

const messages = {
  FORMAT: "下载进度文件格式或大小不符。请选择方屿保存的 .biresume 文件，每批最多 128 MiB。",
  VERSION: "当前工具不支持这个进度文件版本，请使用新版方屿玩家下载工具。",
  MANIFEST: "这份进度属于另一份客户端清单。请先打开保存进度时使用的原清单。",
  INTEGRITY: "下载进度或文件内容未通过校验，请重新选择原进度文件或重新下载。",
  EMPTY: "本批还没有可保存的下载内容。",
  CRYPTO: "浏览器无法校验下载进度。请通过 HTTPS、本机地址或新版浏览器打开工具。",
  IO: "无法读写下载进度，请检查文件是否可用并重试。",
};

export class CheckpointError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = "CheckpointError";
  }
}

// .biresume v1–v3, little-endian. No strings other than the magic and the
// selected public project IDs. All digests are binary.
//   52-byte header: magic[8], version/count/batch/pieces (u16), total (u32), manifest[32].
//   v3: high two bits of batch select a smaller target (1=64, 2=32, 3=8 MiB).
//   Low 14 bits contain the zero-based batch index. Row flags follow v2.
//   112 bytes per selection: project[8], length/flags (u32), tag SHA-256[32], data SHA-512[64].
//   SHA-256[32] over header + table, then nonempty bodies in selection order.
// Bit 0 marks a tag. In v2 the upper bits count bytes starting at floor(size/2)
// packed after the prefix. The gap is never serialized. Emit v1 whenever every
// piece is contiguous, including older checkpoints and fully assembled files.
// A record without data must be zero after its ID. Only the manifest can
// authenticate a completed file. A prefix digest detects corruption only.
const MAGIC = "BIRESUME";
const HEADER = 52, ROW = 112, SEAL = 32;
const CHUNK = 1024 * 1024;
const hex256 = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const unpack = (hex: string) => Uint8Array.from(hex.match(/../g)!, pair => parseInt(pair, 16));
const hex = (raw: Uint8Array) => Array.from(raw, byte => byte.toString(16).padStart(2, "0")).join("");

function check(ok: unknown, code: keyof typeof messages = "FORMAT"): asserts ok {
  if (!ok) throw new CheckpointError(code);
}

async function checked<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  active(signal);
  check(typeof globalThis.crypto?.subtle?.digest === "function", "CRYPTO");
  try {
    const result = await run();
    active(signal);
    return result;
  } catch (error) {
    active(signal);
    throw error instanceof CheckpointError ? error : new CheckpointError("IO");
  }
}

// Fill one owned allocation. Return exactly the bytes submitted to Web Crypto
// without reading the file again or keeping a second copy of the batch.
async function readBytes(source: Blob, offset: number, length: number, signal: AbortSignal) {
  active(signal);
  check(length > 0 && length <= MAX_BATCH_BYTES && length <= source.size - offset);
  const bytes = new Uint8Array(length);
  for (let pos = 0; pos < length; pos += CHUNK) {
    const count = Math.min(CHUNK, length - pos);
    const part = source.slice(offset + pos, offset + pos + count);
    check(part.size === count);
    const data = await readLocalFile(part, signal);
    active(signal);
    check(data.byteLength === count);
    bytes.set(new Uint8Array(data), pos);
  }
  return bytes;
}

// Rebuild all groups, including completed and future ones, using the original
// planner. Its normal omission of unknown or oversized items must fail here.
function canonicalTarget(mods: ExpectedMod[], selected: ReadonlySet<string>, groups: ExpectedMod[][]) {
  // Encode the largest target yielding the same groups. Keep v1/v2 whenever
  // possible. A file cannot define arbitrary groups or a new byte limit.
  return BATCH_TARGETS.find(target => {
    const plan = planBatches(mods, selected, target);
    return groups.length === plan.groups.length && groups.every((group, i) => group.length === plan.groups[i]!.length);
  });
}

function selection(mods: ExpectedMod[], projects: string[], index: number, target: BatchTarget) {
  const selected = new Set(projects);
  check(selected.size === projects.length && projects.every(id => typeof id === "string" && /^[A-Za-z0-9]{8}$/.test(id)));
  const { groups } = planBatches(mods, selected, target);
  const ordered = groups.flat();
  check(ordered.length === projects.length && Number.isInteger(index) && index >= 0 && index < groups.length);
  const positions = new Map<string, number>();
  ordered.forEach((mod, i) => {
    check(mod.project === projects[i] && Number.isSafeInteger(mod.size) && mod.size > 0 &&
      typeof mod.sha512 === "string" && /^[a-f0-9]{128}$/.test(mod.sha512));
    positions.set(mod.project, i);
  });
  return { groups, ordered, positions, current: new Set(groups[index]!.map(mod => mod.project)) };
}

function checkPiece(mod: ExpectedMod, length: number, tag: string | null, tailBytes: number) {
  check(Number.isSafeInteger(length) && length > 0 && length <= mod.size);
  check(tag === null || (length < mod.size && hex256(tag)));
  check(validTail(mod.size, length, tailBytes, tag !== null));
}

export async function writeCheckpoint(
  versionId: string, groups: ExpectedMod[][], index: number, pieces: SavedPiece[], signal: AbortSignal,
): Promise<Blob> {
  return checked(signal, async () => {
    check(hex256(versionId) && Array.isArray(groups) && groups.length > 0 && groups.length <= MAX_MODS);
    const mods: ExpectedMod[] = [];
    for (const group of groups) {
      check(Array.isArray(group) && group.length > 0 && group.length <= MAX_MODS - mods.length);
      mods.push(...group);
    }
    const projects = mods.map(mod => mod.project);
    const target = canonicalTarget(mods, new Set(projects), groups);
    check(target !== undefined);
    const planned = selection(mods, projects, index, target);
    const targetCode = BATCH_TARGETS.indexOf(target);
    check(Array.isArray(pieces) && pieces.length <= planned.current.size);
    check(pieces.length > 0, "EMPTY");
    const table = new Uint8Array(HEADER + ROW * projects.length);
    const view = new DataView(table.buffer);
    const encoder = new TextEncoder();
    table.set(encoder.encode(MAGIC));
    view.setUint16(8, targetCode ? 3 : 1, true);
    view.setUint16(10, projects.length, true);
    view.setUint16(12, index | (targetCode << 14), true);
    view.setUint16(14, pieces.length, true);
    table.set(unpack(versionId), 20);
    projects.forEach((id, i) => table.set(encoder.encode(id), HEADER + i * ROW));

    // Snapshot the immutable Blobs and all comparison values before any await.
    let previous = -1, received = 0;
    const entries = pieces.map(({ project, blob, tagHash, tailBytes = 0 }) => {
      const pos = planned.positions.get(project);
      check(pos !== undefined && pos > previous && planned.current.has(project) && blob instanceof Blob);
      previous = pos;
      const mod = mods[pos]!;
      checkPiece(mod, blob.size, tagHash, tailBytes);
      if (tailBytes && !targetCode) view.setUint16(8, 2, true);
      received += blob.size;
      check(received <= MAX_BATCH_BYTES);
      const at = HEADER + pos * ROW;
      view.setUint32(at + 8, blob.size, true);
      if (tagHash !== null) {
        view.setUint32(at + 12, 1 + tailBytes * 2, true);
        table.set(unpack(tagHash), at + 16);
      }
      return { at, blob, expected: blob.size === mod.size ? mod.sha512 : null };
    });
    const total = table.length + SEAL + received;
    view.setUint32(16, total, true);
    for (const { at, blob, expected } of entries) {
      const digest = await digestHex("SHA-512", await readBytes(blob, 0, blob.size, signal), signal);
      check(expected === null || digest === expected, "INTEGRITY");
      table.set(unpack(digest), at + 48);
    }
    const seal = unpack(await digestHex("SHA-256", table, signal));
    const result = new Blob([table, seal, ...entries.map(entry => entry.blob)], { type: "application/octet-stream" });
    check(result.size === total);
    return result;
  });
}

export async function readCheckpoint(
  file: File, manifest: PlayerManifest, signal: AbortSignal,
): Promise<{ groups: ExpectedMod[][]; index: number; pieces: RestoredPiece[]; seal: string }> {
  return checked(signal, async () => {
    const size = file.size;
    check(/\.biresume$/i.test(file.name) && Number.isSafeInteger(size) && size > HEADER + ROW + SEAL &&
      size <= HEADER + ROW * MAX_MODS + SEAL + MAX_BATCH_BYTES);
    const { versionId, mods } = manifest;
    check(hex256(versionId) && Array.isArray(mods) && mods.length > 0 && mods.length <= MAX_MODS, "MANIFEST");
    const snapshot = mods.map(mod => ({ ...mod }));
    const header = await readBytes(file, 0, HEADER, signal);
    const view = new DataView(header.buffer);
    check(String.fromCharCode(...header.subarray(0, 8)) === MAGIC);
    const format = view.getUint16(8, true);
    check(format === 1 || format === 2 || format === 3, "VERSION");
    const count = view.getUint16(10, true), field = view.getUint16(12, true), numPieces = view.getUint16(14, true);
    const targetCode = field >>> 14;
    check((format === 3) === (targetCode !== 0));
    const index = field & 0x3fff;
    const target = BATCH_TARGETS[targetCode];
    check(target !== undefined);
    check(count > 0 && count <= MAX_MODS && index < count && numPieces > 0 && numPieces <= count);
    const start = HEADER + ROW * count + SEAL;
    check(view.getUint32(16, true) === size && size > start && size - start <= MAX_BATCH_BYTES);
    const table = new Uint8Array(start);
    table.set(header);
    table.set(await readBytes(file, HEADER, start - HEADER, signal), HEADER);
    const seal = hex(table.subarray(-SEAL));
    check(await digestHex("SHA-256", table.subarray(0, -SEAL), signal) === seal, "INTEGRITY");
    check(hex(header.subarray(20)) === versionId, "MANIFEST");

    const records = new DataView(table.buffer);
    const projects = Array.from({ length: count }, (_, i) => {
      const at = HEADER + i * ROW;
      return String.fromCharCode(...table.subarray(at, at + 8));
    });
    const { groups, ordered, current } = selection(snapshot, projects, index, target);
    if (format === 3) check(canonicalTarget(snapshot, new Set(projects), groups) === target);
    const entries = [];
    let offset = start;
    for (const [i, mod] of ordered.entries()) {
      const at = HEADER + i * ROW;
      const length = records.getUint32(at + 8, true);
      if (!length) {
        check(!table.subarray(at + 12, at + ROW).some(Boolean));
        continue;
      }
      const flag = records.getUint32(at + 12, true);
      const tag = table.subarray(at + 16, at + 48);
      const tailBytes = flag >>> 1;
      check(current.has(mod.project) && length <= size - offset);
      check((format !== 1 || !tailBytes) && ((flag & 1) || (flag === 0 && !tag.some(Boolean))));
      const tagHash = flag ? hex(tag) : null;
      checkPiece(mod, length, tagHash, tailBytes);
      const digest = hex(table.subarray(at + 48, at + ROW));
      check(length < mod.size || digest === mod.sha512, "INTEGRITY");
      entries.push({ project: mod.project, offset, length, tagHash, tailBytes, digest });
      offset += length;
    }
    check(entries.length === numPieces && offset === size);
    check(format !== 2 || entries.some(entry => entry.tailBytes > 0));
    const pieces: RestoredPiece[] = [];
    for (const entry of entries) {
      const bytes = await readBytes(file, entry.offset, entry.length, signal);
      check(await digestHex("SHA-512", bytes, signal) === entry.digest, "INTEGRITY");
      pieces.push({ project: entry.project, bytes, tagHash: entry.tagHash,
        ...(entry.tailBytes > 0 && { tailBytes: entry.tailBytes }) });
    }
    return { groups, index, pieces, seal };
  });
}
