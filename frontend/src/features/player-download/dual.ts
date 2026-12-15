import { active } from "../client-pack/compare";
import { updateCrc } from "./zip";
import {
  AttemptError, DownloadError, busySource, checkResponse, extendedSeconds, interruptible, network,
  requestFile, resumableTag, type Throttled, wrongSize,
} from "./cdn";
import type { DownloadItem } from "./engine";

export const MIN_DUAL_BYTES = 4 * 1024 * 1024;
// A checkpoint may carry exactly one hole. The second run always starts
// halfway through the declared file, never at a user-supplied offset.
export function validTail(size: number, received: number, tail: number, tagged: boolean) {
  if (tail === 0) return true;
  const middle = Math.floor(size / 2);
  return tagged && size >= MIN_DUAL_BYTES && Number.isSafeInteger(tail) &&
    tail > 0 && tail <= size - middle && tail <= received && received - tail < middle;
}

export type SecondLane = () => "start" | "serial" | "closed";
type BufferState = { data: Uint8Array<ArrayBuffer>; tag: string; crc: number; tailBytes?: number };
type Transfer = DownloadItem & { url: string; transferred: number; buffered?: number };
const mismatch = "无法核对双路分段或文件标识。请关闭「大文件双路」后重试。";

// A single bounded Range is CORS-safelisted. Never send a token, If-Range,
// ETag, referrer or multipart request. Require a strong common ETag for
// parallel assembly, plus exact byte offsets and final manifest verification.
function checkPart(response: Response, from: number, end: number, total: number, expected?: string) {
  const h = response.headers;
  const tag = h.get("etag");
  const encoding = h.get("content-encoding");
  if (response.status !== 206 || !tag || !resumableTag(tag) || (expected !== undefined && tag !== expected) ||
      h.get("content-range") !== "bytes " + from + "-" + (end - 1) + "/" + total ||
      (h.has("content-length") && h.get("content-length") !== String(end - from)) ||
      /^multipart\//i.test(h.get("content-type") ?? "") || (encoding && encoding.toLowerCase() !== "identity")) {
    throw new DownloadError(mismatch);
  }
  return tag;
}

// A pair is only created on an empty row. The first response already passed
// the common CORS and HTTP checks. A 200 is handled by the single stream path.
export async function readPair(
  row: Transfer, first: Response, middle: number, lane: SecondLane, extended: boolean,
  parent: AbortSignal, report: (force: boolean) => void, throttled: Throttled,
  keep: (prefix: BufferState) => void,
) {
  const { size } = row.mod;
  const child = new AbortController();
  const { signal } = child;
  const stop = () => child.abort();
  const head = first.body!;
  const deadlines = extended ? extendedSeconds : { response: 30, body: 60 };
  let prefix: BufferState;
  let timeout: "body" | "response" | undefined;
  try {
    const tag = checkPart(first, 0, middle, size);
    active(parent);
    prefix = { data: new Uint8Array(size), tag, crc: 0 };
  } catch (error) {
    void head.cancel().catch(() => {});
    throw error;
  }

  // Each lane has its own idle deadline. A healthy peer cannot keep a
  // stalled one alive. Only the event which stopped the pair reports failure.
  async function read(from: number, end: number, initial?: Response) {
    let reply = initial;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let offset = from;
    let done = false;
    let reading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (stage: "response" | "body") => {
      clearTimeout(timer);
      timer = setTimeout(() => { timeout ??= stage; stop(); }, deadlines[stage] * 1000);
    };
    try {
      active(signal);
      if (!reply) {
        if (lane() === "closed") throw new AttemptError(busySource, false);
        arm("response");
        reply = await requestFile(row.url, signal, "bytes=" + from + "-" + (end - 1));
        active(signal);
        checkResponse(reply, row.url, throttled);
        checkPart(reply, from, end, size, prefix.tag);
      }
      reader = reply.body!.getReader();
      for (;;) {
        active(signal);
        arm("body");
        reading = true;
        const part = await interruptible(reader.read(), signal);
        reading = false;
        active(signal);
        if (part.done) { done = true; break; }
        const bytes = part.value;
        if (!ArrayBuffer.isView(bytes) || !bytes.byteLength || bytes.byteLength !== bytes.length) throw new DownloadError(wrongSize);
        row.transferred += bytes.length;
        if (bytes.length > end - offset) throw new DownloadError(wrongSize);
        prefix.data.set(bytes, offset);
        offset += bytes.length;
        if (initial) {
          prefix.crc = updateCrc(prefix.crc, bytes);
          row.bytes = offset;
        } else row.buffered = offset - from;
        report(false);
      }
      if (offset !== end) throw new DownloadError(wrongSize);
      report(true);
    } catch (error) {
      if (timeout) throw new AttemptError(timeout === "response"
        ? "等待分段响应超时（" + deadlines.response + " 秒）。"
        : "接收分段超时，" + deadlines.body + " 秒内没有新数据。", timeout === "body", timeout);
      if (error instanceof DownloadError) throw error;
      throw new AttemptError(network, reading);
    } finally {
      clearTimeout(timer);
      if (!done) void (reader ?? reply?.body)?.cancel().catch(() => {});
      reader?.releaseLock();
    }
  }

  const jobs: Promise<void>[] = [];
  // CRC follows file order. Until the gap is filled, count both runs for
  // progress but keep the second out of the CRC and mark its exact length.
  function settleParts() {
    const tail = row.buffered ?? 0;
    if (tail && row.bytes === middle) {
      prefix.crc = updateCrc(prefix.crc, prefix.data.subarray(middle, middle + tail));
    } else if (tail) prefix.tailBytes = tail;
    row.bytes += tail;
    delete row.buffered;
  }

  parent.addEventListener("abort", stop, { once: true });
  try {
    const parallel = lane() === "start";
    row.dual = parallel ? "parallel" : "serial";
    jobs.push(read(0, middle, first));
    if (!parallel) await jobs[0];
    jobs.push(read(middle, size));
    report(true);
    await Promise.all(jobs);
    active(parent);
    settleParts();
    if (row.bytes !== size) throw new DownloadError(wrongSize);
    return prefix;
  } catch (error) {
    stop();
    await Promise.allSettled(jobs);
    const resumable = error instanceof AttemptError || parent.aborted;
    if (resumable) settleParts();
    if (resumable && row.bytes > 0 && row.bytes < size) {
      keep(prefix);
    } else row.bytes = 0;
    delete row.dual;
    active(parent);
    if (error instanceof AttemptError) throw new AttemptError(error.message, error.interruptedBody && row.bytes > 0, error.timeout);
    throw error;
  } finally {
    delete row.buffered;
    parent.removeEventListener("abort", stop);
  }
}
