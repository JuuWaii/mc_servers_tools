import { active, digestHex, MAX_MODS, readLocalFile } from "../client-pack/compare";
import { DownloadError } from "./cdn";
import { updateCrc } from "./zip";

// Only jarZip's fixed ZIP32 layout. Read the directory once (at most 36 KiB)
// and compare every local header before exposing any candidate body offsets.
const NAME = "mods/00000000-00000000.jar".length;
const LOCAL = 30 + NAME;
const CENTRAL = 46 + NAME;
const END = 22;

export type LocalEntry = { project: string; version: string; offset: number; size: number; crc: number };

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid mod ZIP");
}

async function header(file: File, offset: number, length: number, signal: AbortSignal) {
  active(signal);
  const part = file.slice(offset, offset + length);
  check(part.size === length);
  const data = await readLocalFile(part, signal);
  active(signal);
  check(data.byteLength === length);
  return new DataView(data);
}

export async function readLocalDirectory(
  file: File, maxBytes: number, signal: AbortSignal, maxJarBytes = maxBytes,
): Promise<LocalEntry[]> {
  const length = file.size;
  check(Number.isSafeInteger(length) && length >= LOCAL + 1 + CENTRAL + END &&
    length <= maxBytes + MAX_MODS * (LOCAL + CENTRAL) + END);
  const end = await header(file, length - END, END, signal);
  const count = end.getUint16(8, true);
  const start = length - END - count * CENTRAL;
  const bodyBytes = start - count * LOCAL;
  check(end.getUint32(0, true) === 0x06054b50 && end.getUint32(4, true) === 0 &&
    count >= 1 && count <= MAX_MODS && end.getUint16(10, true) === count &&
    end.getUint32(12, true) === count * CENTRAL && end.getUint32(16, true) === start &&
    end.getUint16(20, true) === 0 && bodyBytes >= count && bodyBytes <= maxBytes && bodyBytes <= count * maxJarBytes);

  const directory = await header(file, start, count * CENTRAL, signal);
  const projects = new Set<string>(), versions = new Set<string>(), paths = new Set<string>();
  const entries: LocalEntry[] = [];
  let cursor = 0;
  for (let at = 0; at < directory.byteLength; at += CENTRAL) {
    // Derive the next position from contiguous, positive-length stored
    // entries. Never seek to a local offset supplied by a directory record.
    const offset = cursor + LOCAL;
    const size = directory.getUint32(at + 20, true);
    check(size > 0 && size <= maxJarBytes && offset + size <= start && directory.getUint32(at, true) === 0x02014b50 &&
      directory.getUint16(at + 4, true) === 20 && directory.getUint32(at + 42, true) === cursor);
    for (let i = 32; i < 42; i++) check(directory.getUint8(at + i) === 0);
    const name = String.fromCharCode(...new Uint8Array(directory.buffer, at + 46, NAME));
    const match = /^mods\/([a-zA-Z0-9]{8})-([a-zA-Z0-9]{8})\.jar$/.exec(name);
    check(match);
    const project = match[1]!, version = match[2]!;
    check(!projects.has(project) && !versions.has(version) && !paths.has(name.toLowerCase()));
    projects.add(project);
    versions.add(version);
    paths.add(name.toLowerCase());

    const local = await header(file, cursor, LOCAL, signal);
    check(local.getUint32(0, true) === 0x04034b50 && local.getUint32(4, true) === 20 &&
      local.getUint32(8, true) === 0 && local.getUint16(12, true) === 0x21 &&
      local.getUint32(22, true) === size && local.getUint32(26, true) === NAME);
    for (let i = 4; i < 30; i++) check(local.getUint8(i) === directory.getUint8(at + i + 2));
    for (let i = 0; i < NAME; i++) check(local.getUint8(30 + i) === directory.getUint8(at + 46 + i));
    entries.push({ project, version, offset, size, crc: local.getUint32(14, true) });
    cursor = offset + size;
  }
  check(cursor === start);
  return entries;
}

// Copy into private storage before hashing. Neither the selected File nor
// its name is retained by the ZIP, even if the file on disk changes later.
export async function localJar(file: File, size: number, signal: AbortSignal, entry?: LocalEntry) {
  if (typeof globalThis.crypto?.subtle?.digest !== "function") {
    throw new DownloadError("浏览器无法安全校验文件。请在新版浏览器中打开工具。");
  }
  try {
    const data = new Uint8Array(size);
    const offset = entry?.offset ?? 0;
    let crc = 0;
    const block = 1024 ** 2;
    for (let pos = 0; pos < size; pos += block) {
      active(signal);
      const end = Math.min(size, pos + block);
      const part = !entry && size <= block ? file : file.slice(offset + pos, offset + end);
      if (part.size !== end - pos) throw new Error();
      const bytes = await readLocalFile(part, signal);
      active(signal);
      if (bytes.byteLength !== end - pos) throw new Error();
      data.set(new Uint8Array(bytes), pos);
      crc = updateCrc(crc, data.subarray(pos, end));
    }
    if (entry && crc !== entry.crc) throw new Error();
    const hash = await digestHex("SHA-512", data, signal);
    active(signal);
    return { data, crc, hash };
  } catch {
    active(signal);
    if (entry) throw new DownloadError("模组 ZIP 中的文件无法读取或校验失败。请重新保存模组 ZIP，或单独选择 JAR 文件。");
    throw new DownloadError("无法读取或校验所选 JAR。请检查文件是否可用，再重新选择。");
  }
}
