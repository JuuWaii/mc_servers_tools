// Worker only. yauzl reads the central directory and selected local headers
// from a pinned descriptor or an already bounded, in-memory nested archive.
// There is no path lookup, extraction, class loading or network resolution here.
import { readSync } from 'node:fs';
import { crc32, inflateRawSync } from 'node:zlib';
import yauzl from 'yauzl';

const MiB = 1024 ** 2;
const descriptor = 'fabric.mod.json';
const utf8 = new TextDecoder('utf-8', { fatal: true });

function check(value) {
  if (!value) throw new Error('Unreadable mod metadata');
}

function charge(budget, key, n) {
  check(Number.isSafeInteger(n) && n >= 0 && n <= budget[key]);
  budget[key] -= n;
}

// A single accounting domain for every top-level file and all descendants.
// read includes ZIP directories, comments, headers, payloads and failed reads.
export function scanBudget() {
  return { read: 192 * MiB, compressed: 80 * MiB, metadata: 8 * MiB,
    nestedBytes: 64 * MiB, entries: 300_000, children: 1024, nodes: 200_000 };
}

class Reader extends yauzl.RandomAccessReader {
  constructor(source, size, budget) {
    super();
    this.source = source;
    this.size = size;
    this.budget = budget;
  }

  copy(buffer, offset, length, position) {
    check(Number.isSafeInteger(position) && position >= 0 && position <= this.size - length);
    charge(this.budget, 'read', length);
    if (Buffer.isBuffer(this.source)) return this.source.copy(buffer, offset, position, position + length);
    return readSync(this.source, buffer, offset, length, position);
  }

  read(buffer, offset, length, position, cb) {
    let n;
    try { n = this.copy(buffer, offset, length, position); }
    catch (error) { return cb(error); }
    cb(null, n, buffer);
  }
}

// Charge the claimed size before decompressing and enforce it independently
// in zlib. The directory, local name, compressed stream and CRC must agree.
async function payload(zip, entry, directoryStart, nested) {
  const { compressedSize, uncompressedSize, compressionMethod, generalPurposeBitFlag } = entry;
  const kind = (entry.externalFileAttributes >>> 16) & 0o170000;
  const limit = nested ? 16 * MiB : 256 * 1024;
  check((!kind || kind === 0o100000) && !(entry.externalFileAttributes & 0x10) &&
    (compressionMethod === 0 || compressionMethod === 8) && !entry.isEncrypted() &&
    compressedSize > 0 && compressedSize <= limit + 65536 && uncompressedSize > 0 && uncompressedSize <= limit);
  charge(zip.reader.budget, 'compressed', compressedSize);
  charge(zip.reader.budget, nested ? 'nestedBytes' : 'metadata', uncompressedSize);
  const header = await zip.readLocalFileHeaderPromise(entry);
  check(header.fileName.equals(entry.fileNameRaw) && header.compressionMethod === compressionMethod &&
    header.generalPurposeBitFlag === generalPurposeBitFlag && header.fileDataStart + compressedSize <= directoryStart);
  if (!(generalPurposeBitFlag & 8)) {
    check(header.crc32 === entry.crc32 && header.uncompressedSize === uncompressedSize && header.compressedSize === compressedSize);
  }
  let data = Buffer.allocUnsafe(compressedSize);
  check(zip.reader.copy(data, 0, data.length, header.fileDataStart) === data.length);
  if (compressionMethod === 8) {
    const result = inflateRawSync(data, { maxOutputLength: uncompressedSize, info: true });
    check(result.engine.bytesWritten === compressedSize);
    data = result.buffer;
  }
  check(data.length === uncompressedSize && crc32(data) === entry.crc32);
  return data;
}

// Bound object expansion before JSON.parse. A tiny descriptor can otherwise
// turn into tens of thousands of arrays, even in ignored custom metadata.
function readRecord(bytes, nested, budget) {
  const text = utf8.decode(bytes);
  let depth = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted && c === '\\') { i++; continue; }
    if (c === '"') quoted = !quoted;
    if (quoted) continue;
    if (c === '{' || c === '[') {
      check(++depth <= 64);
      charge(budget, 'nodes', 1);
    } else if (c === '}' || c === ']') depth--;
    else if (c === ',' || c === ':') charge(budget, 'nodes', 1);
  }
  const record = JSON.parse(text);
  check(record?.schemaVersion === 1 && typeof record.id === 'string' && /^[a-z][a-z0-9_-]{1,63}$/.test(record.id) &&
    typeof record.version === 'string' && record.version.trim().length > 0 && record.version.length <= 128 &&
    (record.environment === undefined || (typeof record.environment === 'string' &&
      ['', '*', 'server', 'client'].includes(record.environment.toLowerCase()))));
  // JSON.parse creates own data properties even for "__proto__". Never merge
  // untrusted properties into the scan context or use them for bookkeeping.
  record.__nested = nested;
  return record;
}

function nestedName(name) {
  return typeof name === 'string' && name.length <= 512 && name.endsWith('.jar') &&
    !/[\\:\x00-\x1f\x7f]/.test(name) && name.split('/').every(p => p && p !== '.' && p !== '..');
}

export async function inspectFabricJar(source, size, scan, depth = 0) {
  const reader = new Reader(source, size, scan.budget);
  const zip = await yauzl.fromRandomAccessReaderPromise(reader, size, { autoClose: false, strictFileNames: true });
  try {
    const directoryStart = zip.readEntryCursor;
    check(zip.entryCount <= 50_000 && directoryStart < size);
    charge(scan.budget, 'entries', zip.entryCount);
    const relevant = new Map();
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      if (name !== descriptor && !name.endsWith('.jar')) continue;
      check(relevant.size < 512 && !relevant.has(name) && name.length <= 512 &&
        entry.fileNameRaw.equals(Buffer.from(name, 'utf8')));
      relevant.set(name, entry);
    }
    const main = relevant.get(descriptor);
    if (!main) return false;
    const record = readRecord(await payload(zip, main, directoryStart, false), depth !== 0, scan.budget);
    scan.records.push(record);
    // Fabric Loader checks the parent's environment before visiting its jars.
    if (record.environment?.toLowerCase() === 'client' || record.jars === undefined) return true;
    if (!Array.isArray(record.jars) || record.jars.length > 256 || (depth >= 3 && record.jars.length)) {
      scan.complete = false;
      return true;
    }
    const seen = new Set();
    for (const declared of record.jars) {
      if (!scan.budget.children) { scan.complete = false; break; }
      const name = declared?.file;
      if (!nestedName(name) || !relevant.has(name)) {
        scan.complete = false;
        continue;
      }
      if (seen.has(name)) continue;
      seen.add(name);
      try {
        charge(scan.budget, 'children', 1);
        const data = await payload(zip, relevant.get(name), directoryStart, true);
        // A plain Java library without fabric.mod.json supplies no mod id.
        await inspectFabricJar(data, data.length, scan, depth + 1);
      } catch {
        scan.complete = false;
      }
    }
    return true;
  } finally {
    zip.close();
  }
}
