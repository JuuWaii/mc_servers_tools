// Bounded per-instance log ring buffer (lines + seq), used by the HTTP log
// endpoints and SSE, with optional rotating disk persistence.
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const DISK_WRITE_BUFFER_BYTES = 64 * 1024;
export const MAX_LOG_LINE_BYTES = 8 * 1024;
const TRUNCATED = ' [truncated]';

function utf8Prefix(text, budget) {
  if (Buffer.byteLength(text) <= budget) return text;
  let offset = 0;
  for (const char of text) {
    budget -= Buffer.byteLength(char);
    if (budget < 0) break;
    offset += char.length;
  }
  return text.slice(0, offset);
}

function truncate(text, budget) {
  return budget < TRUNCATED.length
    ? utf8Prefix(text, budget)
    : utf8Prefix(text, budget - TRUNCATED.length) + TRUNCATED;
}

function normalizeLine(value) {
  const { text, truncated } = typeof value === 'string' ? { text: value } : value;
  return truncated || Buffer.byteLength(text) > MAX_LOG_LINE_BYTES
    ? { text: truncate(text, MAX_LOG_LINE_BYTES), truncated: true }
    : { text };
}

/** One bounded prefix per stream. Discard the remainder of an overlong line
 * until its delimiter so the suffix cannot appear as a new logical line. */
export class LogLineFramer {
  #decoder = new StringDecoder('utf8');
  #tail = '';
  #bytes = 0;
  #overflow = false;

  read(chunk) {
    const text = this.#decoder.write(chunk);
    const lines = [];
    let start = 0;
    while (start < text.length) {
      const newline = text.indexOf('\n', start);
      const end = newline < 0 ? text.length : newline;
      if (!this.#overflow) {
        // One extra byte lets an exact-size CRLF line keep its CR delimiter.
        const fragment = text.slice(start, end);
        const prefix = utf8Prefix(fragment, MAX_LOG_LINE_BYTES + 1 - this.#bytes);
        this.#tail += prefix;
        this.#bytes += Buffer.byteLength(prefix);
        this.#overflow = prefix.length < fragment.length;
      }
      if (newline < 0) break;
      const complete = !this.#overflow && this.#tail.endsWith('\r') ? this.#tail.slice(0, -1) : this.#tail;
      if (complete) lines.push({ text: complete, truncated: this.#overflow || Buffer.byteLength(complete) > MAX_LOG_LINE_BYTES });
      this.#tail = '';
      this.#bytes = 0;
      this.#overflow = false;
      start = end + 1;
    }
    return lines;
  }
}

export class LogBuffer {
  constructor({ capacity = 2000 } = {}) {
    this.capacity = capacity;
    this.seq = 0;
    this.lines = [];
    this.dropped = 0;
    this.truncated = 0;
    this.disk = null;
  }

  /** Enable disk persistence with a 5 MiB active file and three archives by default. */
  enableDisk(file, { maxBytes = 5 * 1024 * 1024, maxFiles = 3 } = {}) {
    this.disk = { file, maxBytes, maxFiles, bytes: 0, errors: 0, dropped: 0 };
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      this.disk.bytes = fs.existsSync(file) ? fs.statSync(file).size : 0;
    } catch {
      this.disk.errors += 1;
    }
  }

  rotateIfNeeded(nextBytes) {
    if (!this.disk) return;
    if (this.disk.bytes + nextBytes <= this.disk.maxBytes) return;
    try {
      for (let i = this.disk.maxFiles - 1; i >= 1; i--) {
        const from = `${this.disk.file}.${i}`;
        const to = `${this.disk.file}.${i + 1}`;
        if (fs.existsSync(from)) fs.renameSync(from, to);
      }
      if (fs.existsSync(this.disk.file)) fs.renameSync(this.disk.file, `${this.disk.file}.1`);
      this.disk.bytes = 0;
    } catch {
      this.disk.errors += 1;
    }
  }

  append(stream, text, tsMs = Date.now()) {
    return this.appendBatch(stream, [text], tsMs)[0];
  }

  appendBatch(stream, texts, tsMs = Date.now()) {
    const lines = texts.map(normalizeLine);
    this.writeDisk(stream, lines, tsMs);
    return lines.map((line) => this.push(stream, line, tsMs));
  }

  writeDisk(stream, texts, tsMs) {
    if (!this.disk || texts.length === 0) return;
    const prefix = `${new Date(tsMs).toISOString()} [${stream}] `;
    const framingBytes = Buffer.byteLength(prefix) + 1;
    const scratch = this.disk.scratch ??= Buffer.allocUnsafe(DISK_WRITE_BUFFER_BYTES);
    let pendingLines = 0;
    let pendingBytes = 0;
    const write = (buffer, count) => {
      try {
        fs.appendFileSync(this.disk.file, buffer, { mode: 0o600 });
        this.disk.bytes += buffer.length;
      } catch {
        this.disk.errors += count;
      }
    };
    const flush = () => {
      if (pendingBytes === 0) return;
      write(scratch.subarray(0, pendingBytes), pendingLines);
      pendingBytes = 0;
      pendingLines = 0;
    };
    const textBudget = this.disk.maxBytes - framingBytes;
    for (const { text: line } of texts) {
      if (textBudget < 0) {
        this.disk.dropped += 1;
        continue;
      }
      const text = Buffer.byteLength(line) > textBudget ? truncate(line, textBudget) : line;
      const textBytes = Buffer.byteLength(text);
      const bytes = textBytes + framingBytes;
      if (this.disk.bytes + pendingBytes + bytes > this.disk.maxBytes) {
        flush();
        this.rotateIfNeeded(bytes);
        if (this.disk.bytes + bytes > this.disk.maxBytes) {
          this.disk.dropped += 1;
          continue;
        }
      }
      if (pendingBytes + bytes > scratch.length) flush();
      if (bytes > scratch.length) {
        this.disk.dropped += 1;
        continue;
      }
      scratch.write(prefix, pendingBytes, framingBytes - 1, 'utf8');
      scratch.write(text, pendingBytes + framingBytes - 1, textBytes, 'utf8');
      pendingBytes += bytes;
      scratch[pendingBytes - 1] = 0x0a;
      pendingLines += 1;
    }
    flush();
  }

  push(stream, { text, truncated }, tsMs) {
    if (truncated) this.truncated += 1;
    const line = { seq: ++this.seq, tsMs, stream, line: text, ...(truncated ? { truncated } : {}) };
    this.lines.push(line);
    if (this.lines.length > this.capacity) {
      this.lines.shift();
      this.dropped += 1;
    }
    return line;
  }

  since(cursor = 0) {
    return this.lines.filter((l) => l.seq > cursor);
  }

  info() {
    return {
      firstSeq: this.lines.length ? this.lines[0].seq : this.seq + 1,
      lastSeq: this.seq,
      dropped: this.dropped,
      truncated: this.truncated,
      disk: this.disk
        ? { file: 'console.log', bytes: this.disk.bytes, maxBytes: this.disk.maxBytes, maxFiles: this.disk.maxFiles, errors: this.disk.errors, dropped: this.disk.dropped }
        : null,
    };
  }
}
