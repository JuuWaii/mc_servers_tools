// Bounded per-instance log ring buffer (lines + seq), used by the HTTP log
// endpoints and SSE, with optional rotating disk persistence.
import fs from 'node:fs';
import path from 'node:path';

const DISK_WRITE_BUFFER_BYTES = 64 * 1024;
export const MAX_LOG_LINE_BYTES = 8 * 1024;
export const MAX_LOG_BUFFER_BYTES = 8 * 1024 * 1024;
const TRUNCATED = ' [truncated]';
// Synchronous scratch space. Buffer.write stops before an incomplete UTF-8
// character, and toString creates a detached string even for a short prefix.
const scratchPrefix = Buffer.allocUnsafe(MAX_LOG_LINE_BYTES);

function truncate(text, budget) {
  const suffix = budget < TRUNCATED.length ? '' : TRUNCATED;
  const written = scratchPrefix.write(text, 0, budget - suffix.length, 'utf8');
  return { text: scratchPrefix.toString('utf8', 0, written) + suffix, bytes: written + suffix.length };
}

class FramedLine {
  constructor(text, overflow = false, detach = false) {
    // Count the decoded payload once, including any UTF-8 replacement characters.
    const bytes = overflow ? 0 : Buffer.byteLength(text);
    this.truncated = overflow || bytes > MAX_LOG_LINE_BYTES;
    if (this.truncated) {
      const prefix = truncate(text, MAX_LOG_LINE_BYTES);
      this.text = prefix.text;
      this.bytes = prefix.bytes;
    } else {
      // Direct callers can pass a slice of a very large string. The stream
      // framer already decodes each line separately and skips this copy.
      if (detach) scratchPrefix.write(text, 0, bytes, 'utf8');
      this.text = detach ? scratchPrefix.toString('utf8', 0, bytes) : text;
      this.bytes = bytes;
    }
  }
}

function normalizeLine(value) {
  if (value instanceof FramedLine) return value;
  const { text, truncated } = typeof value === 'string' ? { text: value } : value;
  return new FramedLine(text, truncated || text.length > MAX_LOG_LINE_BYTES, true);
}

/** Scan delimiters in the original bytes. Only an incomplete line needs a
 * copy across chunks. Never retain a slice referencing an entire chunk. */
export class LogLineFramer {
  #tail = Buffer.allocUnsafe(MAX_LOG_LINE_BYTES + 1); // extra byte for CRLF
  #used = 0;
  #overflow = false;

  get hasPendingLine() { return this.#used > 0; }

  read(chunk) {
    const input = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const lines = [];
    let start = 0;
    while (start < input.length) {
      const newline = input.indexOf(0x0a, start);
      const end = newline < 0 ? input.length : newline;
      let source = input;
      let from = start;
      let to = end;
      if (this.#used || newline < 0) {
        const count = Math.min(end - start, this.#tail.length - this.#used);
        if (count) input.copy(this.#tail, this.#used, start, start + count);
        this.#used += count;
        if (count < end - start) this.#overflow = true;
        if (newline < 0) break;
        source = this.#tail;
        from = 0;
        to = this.#used;
      }
      if (!this.#overflow && to > from && source[to - 1] === 0x0d) to -= 1;
      if (to > from) {
        const overflow = this.#overflow || to - from > MAX_LOG_LINE_BYTES;
        // Any partial codepoint at the cap is inside the suffix's reserved space.
        lines.push(new FramedLine(source.toString('utf8', from, Math.min(to, from + MAX_LOG_LINE_BYTES)), overflow));
      }
      this.#used = 0;
      this.#overflow = false;
      start = end + 1;
    }
    return lines;
  }
}

export class LogBuffer {
  #observers = new Set();
  #slots = [];
  #sizes = [];
  #head = 0;
  #count = 0;
  #bytes = 0;

  constructor({ capacity = 2000 } = {}) {
    if (!Number.isSafeInteger(capacity) || capacity < 0) throw new RangeError('Invalid log capacity');
    this.capacity = capacity;
    this.seq = 0;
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

  /** Observe only new entries while a console command is awaiting its reply. */
  observe(listener) {
    this.#observers.add(listener);
    return () => this.#observers.delete(listener);
  }

  append(stream, text, tsMs = Date.now()) {
    return this.appendBatch(stream, [text], tsMs)[0];
  }

  appendBatch(stream, texts, tsMs = Date.now()) {
    const lines = texts.map(normalizeLine);
    this.writeDisk(stream, lines, tsMs);
    for (let i = 0; i < lines.length; i++) {
      const entry = this.#push(stream, lines[i], tsMs);
      lines[i] = entry;
      if (this.#observers.size) for (const listener of this.#observers) listener(entry);
    }
    return lines;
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
    for (const line of texts) {
      if (textBudget < 0) {
        this.disk.dropped += 1;
        continue;
      }
      const { text, bytes: textBytes } = line.bytes > textBudget ? truncate(line.text, textBudget) : line;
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

  #push(stream, { text, truncated, bytes }, tsMs) {
    if (truncated) this.truncated += 1;
    const line = { seq: ++this.seq, tsMs, stream, line: text, ...(truncated ? { truncated } : {}) };
    if (this.capacity === 0) {
      this.dropped += 1;
      return line;
    }
    while (this.#count && (this.#count >= this.capacity || this.#bytes + bytes > MAX_LOG_BUFFER_BYTES)) {
      this.#bytes -= this.#sizes[this.#head];
      this.#slots[this.#head] = undefined;
      this.#head = (this.#head + 1) % this.capacity;
      this.#count -= 1;
      this.dropped += 1;
    }
    const index = (this.#head + this.#count) % this.capacity;
    this.#slots[index] = line;
    this.#sizes[index] = bytes;
    this.#bytes += bytes;
    this.#count += 1;
    return line;
  }

  get lines() { return this.since(); }

  since(cursor = 0) {
    const count = Math.min(this.#count, this.seq - Math.floor(cursor));
    if (!(count > 0)) return [];
    const start = (this.#head + this.#count - count) % this.capacity;
    const end = start + count;
    if (end <= this.capacity) return this.#slots.slice(start, end);
    return this.#slots.slice(start).concat(this.#slots.slice(0, end - this.capacity));
  }

  info() {
    return {
      firstSeq: this.seq - this.#count + 1,
      bytes: this.#bytes,
      maxBytes: MAX_LOG_BUFFER_BYTES,
      lastSeq: this.seq,
      dropped: this.dropped,
      truncated: this.truncated,
      disk: this.disk
        ? { file: 'console.log', bytes: this.disk.bytes, maxBytes: this.disk.maxBytes, maxFiles: this.disk.maxFiles, errors: this.disk.errors, dropped: this.disk.dropped }
        : null,
    };
  }
}
