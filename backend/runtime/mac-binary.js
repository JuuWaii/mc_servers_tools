// A read-only Mach-O preflight for hosts without Xcode's lipo. Neither a
// version probe nor a signature check is safe to use as a CPU compatibility
// test if that probe first launches the Intel executable.
import fs from 'node:fs';

const CPU = new Map([[0x0100000c, 'arm64'], [0x01000007, 'x86_64']]);
const FAT = new Map([[0xcafebabe, 20], [0xcafebabf, 32], [0xbebafeca, 20], [0xbfbafeca, 32]]);

function thin(header) {
  const magic = header.readUInt32BE();
  if (magic === 0xcffaedfe) return header.readUInt32LE(4);
  if (magic === 0xfeedfacf) return header.readUInt32BE(4);
  if ([0xcefaedfe, 0xfeedface].includes(magic)) return 0;
  return null;
}

// null = not Mach-O (e.g. a development script), [] = malformed or no
// supported CPU. Read bounded headers only, including each declared slice.
export function macArchitectures(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return [];
    const read = (offset, length) => {
      const buf = Buffer.alloc(length);
      return fs.readSync(fd, buf, 0, length, offset) === length ? buf : null;
    };
    return inspectHeaders(stat.size, read);
  } finally {
    fs.closeSync(fd);
  }
}

// Accept an already bounded, CRC-checked archive payload. Never write the
// library to disk or ask the system loader to resolve it.
export function macBufferArchitectures(buffer) {
  return inspectHeaders(buffer.length, (offset, length) =>
    offset <= buffer.length - length ? buffer.subarray(offset, offset + length) : null);
}

function inspectHeaders(size, read) {
  const header = read(0, 8);
  if (!header) return [];
  const magic = header.readUInt32BE();
  const stride = FAT.get(magic);
  if (!stride) {
    const cpu = thin(header);
    if (cpu === null) return null;
    return size >= 32 && CPU.has(cpu) ? [CPU.get(cpu)] : [];
  }
  const little = magic === 0xbebafeca || magic === 0xbfbafeca;
  const u32 = (buf, at) => little ? buf.readUInt32LE(at) : buf.readUInt32BE(at);
  const word = (buf, at) => stride === 20 ? u32(buf, at)
    : Number(little ? buf.readBigUInt64LE(at) : buf.readBigUInt64BE(at));
  const count = u32(header, 4);
  if (count < 1 || count > 32) return [];
  const table = read(8, stride * count);
  if (!table) return [];
  const result = new Set();
  for (let i = 0; i < table.length; i += stride) {
    const cpu = u32(table, i);
    if (!CPU.has(cpu)) continue;
    const offset = word(table, i + 8);
    const length = word(table, i + (stride === 20 ? 12 : 16));
    if (offset < 8 + table.length || length < 32 || offset + length > size) return [];
    const part = read(offset, 8);
    if (!part || thin(part) !== cpu) return [];
    result.add(CPU.get(cpu));
  }
  return [...result];
}
