// Match only the fixed layouts emitted by client-pack/archive.js and
// kit.js. No ZIP extraction, decompression, file URLs or document parsing.
export const MAX_MRPACK = 4 * 1024 ** 2;
export const MAX_KIT = 8 * 1024 ** 2;
export const FORMAT = "仅支持方屿原样导出的 .mrpack 客户端包（最大 4 MiB）或 .zip 玩家套件（最大 8 MiB）。请重新获取原文件，不要重新压缩。";
export const INTEGRITY = "方屿客户端包或玩家套件未通过校验。文件可能已损坏或被修改，请重新获取原始导出文件。";
export class ComparisonError extends Error {}

export function check(ok: unknown, message = FORMAT): asserts ok {
  if (!ok) throw new ComparisonError(message);
}

const INDEX = "modrinth.index.json";
const GUIDE = "README.txt";
const PACK = "BlockIsle-client-000000000000.mrpack";
const CHECKER = "BlockIsle-Check.html";
const KIT = [GUIDE, PACK, CHECKER, "SHA256SUMS"];
const MOD_KIT = [GUIDE, PACK, CHECKER, "BlockIsle-Mods.html", "SHA256SUMS"];
const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let value = byte;
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value;
});

function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]!) & 255]!;
  return (crc ^ 0xffffffff) >>> 0;
}

// Only a kit can exceed 4 MiB. Read just its first header before allowing
// the larger allocation, then validate it again from the actual file bytes.
export const KIT_PREFIX_BYTES = 30 + GUIDE.length;
export function startsKit(buffer: ArrayBuffer) {
  if (buffer.byteLength < KIT_PREFIX_BYTES) return false;
  const view = new DataView(buffer);
  return view.getUint32(0, true) === 0x04034b50 && view.getUint32(26, true) === GUIDE.length &&
    String.fromCharCode(...new Uint8Array(buffer, 30, GUIDE.length)) === GUIDE;
}

type Bytes = Uint8Array<ArrayBuffer>;

function stored(bytes: Bytes, layout: readonly string[]) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at: number) => view.getUint16(at, true);
  const u32 = (at: number) => view.getUint32(at, true);
  const end = bytes.length - 22;
  const directorySize = layout.reduce((size, name) => size + 46 + name.length, 0);
  const directory = end - directorySize;
  check(directory > 0 && u32(end) === 0x06054b50 && u32(end + 4) === 0 &&
    u16(end + 8) === layout.length && u16(end + 10) === layout.length &&
    u32(end + 12) === directorySize && u32(end + 16) === directory && u16(end + 20) === 0);

  // Walk the two records in lockstep. Never seek to an offset supplied by
  // the archive. Each stored body must end exactly where the next record starts.
  let local = 0, central = directory;
  const entries = layout.map(template => {
    const start = local + 30 + template.length;
    check(start < directory && u32(local) === 0x04034b50 && u32(local + 4) === 20 &&
      u32(local + 8) === 0 && u16(local + 12) === 0x21 && u32(local + 26) === template.length);
    const size = u32(local + 18);
    check(size > 0 && size <= directory - start && size === u32(local + 22));
    if (template === PACK) check(size <= MAX_MRPACK);
    const name = String.fromCharCode(...bytes.subarray(local + 30, start));
    check(template === PACK ? /^BlockIsle-client-[a-f0-9]{12}\.mrpack$/.test(name) : name === template);
    check(u32(central) === 0x02014b50 && u16(central + 4) === 20 && u32(central + 42) === local);
    for (let i = 4; i < 30; i++) check(bytes[local + i] === bytes[central + i + 2]);
    for (let i = 32; i < 42; i++) check(bytes[central + i] === 0);
    for (let i = 0; i < name.length; i++) check(bytes[central + 46 + i] === bytes[local + 30 + i]);
    const data = bytes.subarray(start, start + size);
    check(crc32(data) === u32(local + 14), INTEGRITY);
    local = start + size;
    central += 46 + name.length;
    return { name, data };
  });
  check(local === directory);
  return entries;
}

export async function readIndex(buffer: ArrayBuffer, sha256: (bytes: Bytes) => Promise<string>) {
  const bytes = new Uint8Array(buffer);
  if (!startsKit(buffer)) {
    check(bytes.length <= MAX_MRPACK);
    return { data: stored(bytes, [INDEX])[0]!.data };
  }

  check(bytes.length <= MAX_KIT);
  // startsKit guarantees at least 40 bytes. Use the entry count only to
  // select a layout. The complete directory and both counts must match it.
  const withMods = new DataView(buffer).getUint16(bytes.length - 12, true) === MOD_KIT.length;
  const entries = stored(bytes, withMods ? MOD_KIT : KIT);
  const guide = entries[0]!, pack = entries[1]!, sums = entries.at(-1)!;
  // Never open or parse either document. Only the manifest can be a ZIP.
  check(guide.data.length <= 16 * 1024 && !guide.data.includes(0));
  for (const page of entries.slice(2, -1)) {
    check(!page.data.includes(0) && (!withMods || page.data.length <= 1024 ** 2));
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(guide.data);
  const references = text.match(/BlockIsle-client-[a-f0-9]{12}\.mrpack/g);
  check(references?.length === 1 && references[0] === pack.name && !/[<>]/.test(text), INTEGRITY);
  // Compare the complete ASCII checksums file, including order and line endings.
  let expected = "";
  for (const entry of entries.slice(0, -1)) {
    expected += await sha256(entry.data) + "  " + entry.name + "\n";
  }
  check(sums.data.length === expected.length &&
    sums.data.every((byte, i) => byte === expected.charCodeAt(i)), INTEGRITY);

  // Exactly one level: an inner kit or arbitrary ZIP cannot be a manifest.
  return { data: stored(pack.data, [INDEX])[0]!.data, kitName: pack.name };
}
