import type { ApiClient } from "../../api/client";
import { archiveLimit, invalidArchive } from "../../api/backup-response";

type BackupControl =
  | { state: "ready"; pause: () => void }
  | { state: "paused"; resume: () => void }
  | { state: "pausing" | "checking" };

export type BackupProgress = {
  control?: BackupControl;
  received: number;
  total: number | null;
  finishing: boolean;
  reconnect?: { attempt: number; delay: number };
  resumedFrom?: number;
};

export type ExportControls = {
  signal: AbortSignal;
  update: (progress: BackupProgress) => void;
  browser?: boolean;
};

const blockSize = 1024 * 1024;
const retryAfter = [1, 3];
const magic = [0x1f, 0x8b, 0x08];

// Digest the compressed representation. Memory is bounded to one chunk of
// unfinished data and 32 bytes per completed MiB (64 KiB at the archive limit).
class PrefixDigest {
  private readonly block = new Uint8Array(blockSize);
  private readonly digests = new Uint8Array(32 * archiveLimit / blockSize);
  private used = 0;
  private completed = 0;

  private async digestBlock() {
    const result = await crypto.subtle.digest("SHA-256", this.block.subarray(0, this.used));
    this.digests.set(new Uint8Array(result), this.completed);
  }

  async append(chunk: Uint8Array, signal: AbortSignal) {
    let from = 0;
    while (from < chunk.length) {
      const size = Math.min(chunk.length - from, blockSize - this.used);
      this.block.set(chunk.subarray(from, from + size), this.used);
      this.used += size;
      from += size;
      if (this.used === blockSize) {
        await this.digestBlock();
        signal.throwIfAborted();
        this.completed += 32;
        this.used = 0;
      }
    }
  }

  async checkpoint() {
    // A retry in the middle of a block must not seal that block. Further
    // bytes still belong to it if another network failure follows.
    if (this.used) await this.digestBlock();
    const bytes = this.digests.subarray(0, this.completed + (this.used ? 32 : 0));
    const root = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return Array.from(root, byte => byte.toString(16).padStart(2, "0")).join("");
  }
}

// Some network stacks can signal clean EOF on a broken chunked response.
// Verify the gzip checksum where native streaming decompression is available.
// Drain to a counter only. Never retain another, expanded copy of the world.
class GzipCheck {
  private readonly writer: WritableStreamDefaultWriter<BufferSource>;
  private readonly verified: Promise<boolean>;

  constructor() {
    const inflater = new DecompressionStream("gzip");
    let expanded = 0;
    this.verified = inflater.readable.pipeTo(new WritableStream({
      write(bytes) {
        expanded += bytes.byteLength;
        if (expanded > 8 * 1024 ** 3 + 128 * 1024 ** 2) throw invalidArchive();
      },
    })).then(() => true, () => false);
    this.writer = inflater.writable.getWriter();
  }

  async append(bytes: Uint8Array, signal: AbortSignal) {
    // Limit the output burst even when a server sends a very compressible
    // world in one large fetch chunk.
    for (let from = 0; from < bytes.length; from += 16 * 1024) {
      signal.throwIfAborted();
      const chunk = bytes.subarray(from, from + 16 * 1024);
      try { await this.writer.write(chunk as Uint8Array<ArrayBuffer>); }
      catch { throw invalidArchive(); }
    }
  }

  async finish() {
    try { await this.writer.close(); }
    catch { throw invalidArchive(); }
    if (!await this.verified) throw invalidArchive();
  }

  cancel() {
    void this.writer.abort().catch(() => {});
  }
}

function wait(seconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, seconds * 1000);
    function cancel() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", cancel, { once: true });
  });
}

function interrupted(error: unknown) {
  return error instanceof TypeError ||
    (error instanceof DOMException && (error.name === "NetworkError" || error.name === "TimeoutError"));
}

// A single in-flight export owns the reader, the retry budget and the file
// writer. There are no persisted partials. Pull only when the sink is ready.
export async function openArchiveStream(api: ApiClient, instanceId: string, backupId: string,
  { signal, update }: ExportControls) {
  const initial = await api.openBackupArchive(instanceId, backupId, signal);
  let gzip: GzipCheck | undefined;
  try {
    if (typeof DecompressionStream === "function") gzip = new GzipCheck();
  } catch {
    await initial.body.cancel().catch(() => {});
    throw invalidArchive();
  }
  let reader = initial.body.getReader();
  let total = initial.total;
  let count = 0;
  let attempts = 0;
  let resumedFrom = 0;
  let sentAt = -Infinity;
  const digest = initial.resumable && globalThis.isSecureContext && globalThis.crypto?.subtle ? new PrefixDigest() : null;
  const operation = new AbortController();
  const local = operation.signal;

  let ended = false;
  let automatic = false;
  let manual: BackupControl | undefined;
  let wake: (() => void) | undefined;

  function canPause() {
    return !!digest && !!gzip && !ended && !automatic && !manual && !local.aborted &&
      count > resumedFrom && (total === null || count < total);
  }

  function progress(reconnect?: BackupProgress["reconnect"]) {
    const current = reader;
    const control = manual ?? (canPause() ? { state: "ready" as const, pause: () => {
      if (current !== reader || !canPause()) return;
      // Release the backend's storage lock instead of leaving a response
      // open. An already accepted chunk finishes hashing before we stop.
      manual = { state: "pausing" };
      void current.cancel().catch(() => {});
      progress();
    } } : undefined);
    update({ received: count, total, finishing: false, ...(resumedFrom && { resumedFrom }),
      ...(reconnect && { reconnect }), ...(control && { control }) });
  }

  async function openSuffix() {
    local.throwIfAborted();
    if (!digest || !count) throw invalidArchive();
    const sha256 = await digest.checkpoint();
    local.throwIfAborted();
    const next = await api.openBackupArchive(instanceId, backupId, local, { offset: count, sha256 });
    reader = next.body.getReader();
    if (local.aborted) {
      await reader.cancel().catch(() => {});
      local.throwIfAborted();
    }
    if (!next.resumable || (next.total !== null && total !== null && next.total !== total)) throw invalidArchive();
    total ??= next.total;
    resumedFrom = count;
    sentAt = -Infinity;
  }

  async function reconnect(error: unknown) {
    const delay = retryAfter[attempts];
    if (!digest || !count || delay === undefined || !interrupted(error)) throw error;
    automatic = true;
    reader.releaseLock();
    attempts++;
    progress({ attempt: attempts, delay });
    await wait(delay, local);
    progress({ attempt: attempts, delay: 0 });
    await openSuffix();
    automatic = false;
    progress();
  }

  async function waitForContinue() {
    reader.releaseLock();
    await new Promise<void>(resolve => {
      wake = resolve;
      manual = { state: "paused", resume: () => {
        if (wake !== resolve || local.aborted) return;
        wake = undefined;
        manual = { state: "checking" };
        resolve();
        progress();
      } };
      progress();
    });
    await openSuffix();
    manual = undefined;
    progress();
  }

  function stop() {
    ended = true;
    wake?.();
    wake = undefined;
    manual = undefined;
    signal.removeEventListener("abort", stop);
    operation.abort();
    gzip?.cancel();
    void reader.cancel().catch(() => {});
  }

  const stream = new ReadableStream<Uint8Array>({
    start() {
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
    },
    async pull(controller) {
      try {
        local.throwIfAborted();
        let chunk;
        while (!chunk) {
          if (manual) {
            await waitForContinue();
            local.throwIfAborted();
            continue;
          }
          try {
            const next = await reader.read();
            // Cancelling the current reader resolves a pending read with
            // done=true. Never publish this intentional EOF as a backup.
            if (!next.done || !manual) chunk = next;
          } catch (error) {
            local.throwIfAborted();
            if (manual && interrupted(error)) continue;
            // Deliberately retry only a broken response body. Header, policy,
            // checksum, writer and picker errors are terminal.
            await reconnect(error);
            local.throwIfAborted();
          }
        }
        local.throwIfAborted();
        if (chunk.done) {
          ended = true;
          if (count < 18 || (total !== null && count !== total)) throw invalidArchive();
          await gzip?.finish();
          local.throwIfAborted();
          signal.removeEventListener("abort", stop);
          reader.releaseLock();
          controller.close();
          return;
        }
        const bytes = chunk.value;
        if (count + bytes.byteLength > (total ?? archiveLimit)) throw invalidArchive();
        for (let i = 0; i < bytes.length && count + i < magic.length; i++) {
          if (bytes[i] !== magic[count + i]) throw invalidArchive();
        }
        if (gzip) {
          await gzip.append(bytes, local);
          local.throwIfAborted();
        }
        if (digest && (gzip || attempts < retryAfter.length)) {
          await digest.append(bytes, local);
          local.throwIfAborted();
        }
        count += bytes.byteLength;
        controller.enqueue(bytes);
        const now = performance.now();
        if (now - sentAt >= 200) {
          progress();
          sentAt = now;
        }
      } catch (error) {
        stop();
        throw error;
      }
    },
    cancel: stop,
  }, { highWaterMark: 0 });

  return {
    stream,
    finish: () => update({ received: count, total, finishing: true, ...(resumedFrom && { resumedFrom }) }),
  };
}
