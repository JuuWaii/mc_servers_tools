// Worker only. yauzl reads the central directory and selected local headers
// from a pinned descriptor or an already bounded, in-memory nested archive.
// There is no path lookup, extraction, class loading or network resolution here.
import { readSync } from 'node:fs';
import { crc32, inflateRawSync } from 'node:zlib';
import yauzl from 'yauzl';

const MiB = 1024 ** 2;

export function check(value) {
  if (!value) throw new Error('Unreadable component metadata');
}

export function charge(budget, key, n) {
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

// Only selected root descriptors and explicitly requested embedded archives
// may be read. The parser cannot supply a filesystem path or a ZIP offset.
export async function inspectArchive(source, size, budget, wanted, inspect) {
  const reader = new Reader(source, size, budget);
  const zip = await yauzl.fromRandomAccessReaderPromise(reader, size, { autoClose: false, strictFileNames: true });
  try {
    const directoryStart = zip.readEntryCursor;
    check(zip.entryCount <= 50_000 && directoryStart < size);
    charge(budget, 'entries', zip.entryCount);
    const relevant = new Map();
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      if (!wanted(name)) {
        // A Unicode extra field must not be able to hide a higher-priority
        // descriptor whose raw name would be used by the Java loader.
        if (entry.extraFields.some(field => field.id === 0x7075)) check(!wanted(entry.fileNameRaw.toString('utf8')));
        continue;
      }
      check(relevant.size < 512 && !relevant.has(name) && name.length <= 512 &&
        entry.fileNameRaw.equals(Buffer.from(name, 'utf8')));
      relevant.set(name, entry);
    }
    return await inspect(relevant, (entry, nested = false) => payload(zip, entry, directoryStart, nested));
  } finally {
    zip.close();
  }
}
