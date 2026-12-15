import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes, webcrypto } from "node:crypto";
import { gzipSync } from "node:zlib";
import { ApiClient } from "../../api/client";
import { archiveLimit, resumeHeader } from "../../api/backup-response";
import { exportBackup, type BackupProgress } from "./backup-export";

const header = "X-BlockIsle-Backup-Resume";
const mib = 1024 * 1024;
const data = new Uint8Array(gzipSync(randomBytes(2 * mib + 300)));
const name = "mc001-backup-file.tar.gz";

function prefix(count: number) {
  const root = createHash("sha256");
  for (let i = 0; i < count; i += mib) {
    root.update(createHash("sha256").update(data.subarray(i, Math.min(i + mib, count))).digest());
  }
  return `v1 ${count} ${root.digest("hex")}`;
}

function reply(chunks: Uint8Array[], options: { ack?: string; size?: number; error?: unknown; hang?: boolean; cancel?: () => void } = {}) {
  let index = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (index < chunks.length) controller.enqueue(chunks[index++]!);
      else if (options.error) controller.error(options.error);
      else if (options.hang) return new Promise<void>(() => {});
      else controller.close();
    },
    cancel: options.cancel,
  }, { highWaterMark: 0 });
  return new Response(body, { headers: {
    "Content-Type": "application/gzip", "Content-Disposition": `attachment; filename="${name}"`,
    "Cache-Control": "no-store",
    ...(options.ack && { [header]: options.ack }),
    ...(options.size == null ? {} : { "Content-Length": String(options.size) }),
  } });
}

type Request = (ack: string | null, signal?: AbortSignal | null) => Response | Promise<Response>;
function start(requests: Request[], onReport?: (progress: BackupProgress, control: AbortController) => void) {
  const chunks: Uint8Array[] = [];
  const abort = vi.fn();
  const close = vi.fn();
  const target = new WritableStream<Uint8Array>({ write(chunk) { chunks.push(chunk); }, close, abort });
  const picker = vi.fn(async () => ({
    name, getFile: async () => ({ size: 0, lastModified: 4 }), createWritable: async () => target,
  }));
  vi.stubGlobal("showSaveFilePicker", picker);
  const control = new AbortController();
  const updates: BackupProgress[] = [];
  let count = 0;
  const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    const next = requests[count++];
    if (!next) throw new Error("unexpected extra request");
    expect(init?.cache).toBe("no-store");
    expect(init?.redirect).toBe("error");
    expect(init?.method).toBe("GET");
    const headers = new Headers(init?.headers);
    expect(headers.has("Range")).toBe(false);
    return next(headers.get(header), init?.signal);
  });
  const job = exportBackup(new ApiClient({ fetchImpl }), "i", "file", {
    signal: control.signal, update(info) { updates.push(info); onReport?.(info, control); },
  });
  return { job, chunks, control, updates, abort, close, fetchImpl, picker };
}

const interrupted = new TypeError("network connection closed");
const first: Request = () => reply([data.subarray(0, 20)], { ack: "v1", error: interrupted });

beforeEach(() => {
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("crypto", webcrypto);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function advance(transfer: ReturnType<typeof start>, delay: number) {
  await vi.waitFor(() => expect(transfer.updates.at(-1)?.reconnect?.delay).toBe(delay), { interval: 1 });
  await vi.advanceTimersByTimeAsync(delay * 1000);
}

async function pause(transfer: ReturnType<typeof start>) {
  await vi.waitFor(() => expect(transfer.updates.at(-1)?.control?.state).toBe("ready"), { interval: 2 });
  const ready = transfer.updates.at(-1)!.control!;
  if (ready.state !== "ready") throw new Error();
  ready.pause();
  ready.pause();
  await vi.waitFor(() => expect(transfer.updates.at(-1)?.control?.state).toBe("paused"), { interval: 2 });
  const stopped = transfer.updates.at(-1)!.control!;
  if (stopped.state !== "paused") throw new Error();
  return { pause: ready.pause, resume: stopped.resume };
}

describe("手动暂停世界备份", () => {
  it("立即断开请求，重复暂停后仍沿用同一写入目标，过期按钮不会触发新请求", async () => {
    const one = mib - 7, two = mib + 151;
    const closed = vi.fn(), calls: (string | null)[] = [];
    const t = start([
      ack => { calls.push(ack); return reply([data.slice(0, one)], { ack: "v1", hang: true, cancel: closed }); },
      ack => { calls.push(ack); return reply([data.slice(one, two)], { ack: ack!, hang: true, cancel: closed }); },
      ack => { calls.push(ack); return reply([data.slice(two)], { ack: ack!, size: data.length - two }); },
    ]);
    const a = await pause(t);
    expect(closed).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(calls).toEqual([null]);
    expect(t.close).not.toHaveBeenCalled();
    a.resume();
    a.resume();
    const b = await pause(t);
    expect(closed).toHaveBeenCalledTimes(2);
    a.pause();
    a.resume();
    expect(t.updates.at(-1)).toMatchObject({ received: two, control: { state: "paused" } });
    b.resume();
    await expect(t.job).resolves.toBe("saved");
    expect(calls).toEqual([null, prefix(one), prefix(two)]);
    expect(t.picker).toHaveBeenCalledOnce();
    expect(t.close).toHaveBeenCalledOnce();
    expect(t.abort).not.toHaveBeenCalled();
    expect(Buffer.concat(t.chunks).equals(data)).toBe(true);
    expect(t.updates.filter(p => p.control?.state === "checking").map(p => p.received)).toEqual([one, two]);
    expect(t.updates.every(p => !p.reconnect)).toBe(true);
    b.resume();
    b.pause();
    expect(t.fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("等待继续时取消会解除文件占用，不落成品也不再发请求", async () => {
    const t = start([() => reply([data.slice(0, 321)], { ack: "v1", hang: true })]);
    const pending = await pause(t);
    t.control.abort();
    pending.resume();
    await expect(t.job).resolves.toBe("cancelled");
    expect(t.close).not.toHaveBeenCalled();
    expect(t.abort).toHaveBeenCalledOnce();
    expect(t.fetchImpl).toHaveBeenCalledOnce();
  });

  it("继续时只接受已核对的后缀，拒绝旧后台或前缀不一致的完整响应", async () => {
    const t = start([
      () => reply([data.slice(0, 439)], { ack: "v1", hang: true }),
      () => reply([data], { ack: "v1" }),
    ]);
    const job = expect(t.job).rejects.toMatchObject({ code: "BACKUP_RESPONSE_INVALID" });
    (await pause(t)).resume();
    await job;
    expect(t.abort).toHaveBeenCalledOnce();
    expect(t.close).not.toHaveBeenCalled();
    expect(Buffer.concat(t.chunks)).toHaveLength(439);
    expect(t.fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("已自动重连两次后仍可手动暂停，继续也不会重置自动次数", async () => {
    const t = start([
      first,
      ack => reply([data.slice(20, 90)], { ack: ack!, error: interrupted }),
      ack => reply([data.slice(90, 303)], { ack: ack!, hang: true }),
      ack => { expect(ack).toBe(prefix(303)); return reply([data.slice(303, 804)], { ack: ack!, error: interrupted }); },
    ]);
    const job = expect(t.job).rejects.toThrow("备份下载未完成");
    await advance(t, 1);
    await advance(t, 3);
    await vi.waitFor(() => expect(t.updates.at(-1)?.received).toBe(303), { interval: 2 });
    (await pause(t)).resume();
    await job;
    expect(t.abort).toHaveBeenCalledOnce();
    expect(t.close).not.toHaveBeenCalled();
    expect(t.fetchImpl).toHaveBeenCalledTimes(4);
    expect(Buffer.concat(t.chunks)).toHaveLength(804);
  });

  it.each(["old", "no-crypto", "insecure", "no-gzip"])("条件不满足时不显示手动暂停 %s", async kind => {
    if (kind === "no-crypto") vi.stubGlobal("crypto", {});
    if (kind === "insecure") {
      vi.stubGlobal("isSecureContext", false);
      vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    }
    if (kind === "no-gzip") vi.stubGlobal("DecompressionStream", undefined);
    const t = start([() => reply([data.slice(0, 37), data.slice(37)], { ack: kind === "old" ? undefined : "v1" })]);
    await expect(t.job).resolves.toBe(kind === "insecure" ? "browser" : "saved");
    expect(t.updates.every(p => !p.control)).toBe(true);
  });
});

describe("流式世界备份续传", () => {
  it.each([[1, mib], [mib + 79, 2 * mib + 12]])("两次中断，按压缩字节核对整块和余块 %i / %i", async (one, two) => {
    const calls: (string | null)[] = [];
    const t = start([
      ack => { calls.push(ack); return reply([data.subarray(0, one)], { ack: "v1", error: interrupted }); },
      ack => { calls.push(ack); return reply([data.subarray(one, one + 17), data.subarray(one + 17, two)],
        { ack: prefix(one), size: data.length - one, error: new DOMException("interrupted", "NetworkError") }); },
      ack => { calls.push(ack); return reply([data.subarray(two)], { ack: prefix(two) }); },
    ]);
    await advance(t, 1);
    await advance(t, 3);
    await expect(t.job).resolves.toBe("saved");
    expect(calls).toEqual([null, prefix(one), prefix(two)]);
    expect(t.picker).toHaveBeenCalledOnce();
    expect(t.close).toHaveBeenCalledOnce();
    expect(t.abort).not.toHaveBeenCalled();
    expect(Buffer.concat(t.chunks).equals(data)).toBe(true);
    expect(t.updates.at(-1)).toEqual({ received: data.length, total: data.length, finishing: true, resumedFrom: two });
    expect(t.updates.every((p, index) => p.received >= (t.updates[index-1]?.received ?? 0))).toBe(true);
  });

  it("收到完整文件后连接中断，允许核对后返回空尾段", async () => {
    const t = start([
      () => reply([data], { ack: "v1", size: data.length, error: interrupted }),
      ack => reply([], { ack: ack!, size: 0 }),
    ]);
    await advance(t, 1);
    await expect(t.job).resolves.toBe("saved");
    expect(Buffer.concat(t.chunks).equals(data)).toBe(true);
  });

  it.each([undefined, "v1", prefix(19), "v1 20 " + "1".repeat(64)])("禁止把未确认的响应接到文件后 %#", async ack => {
    const cancel = vi.fn();
    const t = start([first, () => reply([data], { ack, cancel })]);
    const result = expect(t.job).rejects.toMatchObject({ code: "BACKUP_RESPONSE_INVALID" });
    await advance(t, 1);
    await result;
    expect(cancel).toHaveBeenCalledOnce();
    expect(t.fetchImpl).toHaveBeenCalledTimes(2);
    expect(t.close).not.toHaveBeenCalled();
    expect(t.abort).toHaveBeenCalledOnce();
    expect(Buffer.concat(t.chunks).length).toBe(20);
  });

  it("续传中总长改变或超限时拒绝写入", async () => {
    for (const size of [data.length, archiveLimit]) {
      const cancel = vi.fn();
      const t = start([
        () => reply([data.subarray(0, 20)], { ack: "v1", size: data.length, error: interrupted }),
        ack => reply([data], { ack: ack!, size, cancel }),
      ]);
      const result = expect(t.job).rejects.toMatchObject({ code: "BACKUP_RESPONSE_INVALID" });
      await advance(t, 1);
      await result;
      expect(cancel).toHaveBeenCalledOnce();
      expect(t.abort).toHaveBeenCalledOnce();
      expect(t.close).not.toHaveBeenCalled();
    }
  });

  it.each([403, 409, 429])("权限、快照冲突和限流直接停止 %i", async status => {
    const t = start([first, () => new Response("{}", { status })]);
    const result = expect(t.job).rejects.toMatchObject({ status });
    await advance(t, 1);
    await result;
    expect(t.fetchImpl).toHaveBeenCalledTimes(2);
    expect(t.abort).toHaveBeenCalledOnce();
    expect(t.close).not.toHaveBeenCalled();
  });

  it("第三次断开后中止，不继续重试或覆盖目标", async () => {
    const rest: Request = ack => reply([], { ack: ack!, error: interrupted });
    const t = start([first, rest, rest]);
    const result = expect(t.job).rejects.toThrow("备份下载未完成");
    await advance(t, 1);
    await advance(t, 3);
    await result;
    expect(t.fetchImpl).toHaveBeenCalledTimes(3);
    expect(t.abort).toHaveBeenCalledOnce();
    expect(t.close).not.toHaveBeenCalled();
  });

  it("等待重连期间取消，不再发送请求", async () => {
    const t = start([first], (p, control) => { if (p.reconnect) control.abort(); });
    await expect(t.job).resolves.toBe("cancelled");
    await vi.advanceTimersByTimeAsync(4500);
    expect(t.fetchImpl).toHaveBeenCalledOnce();
    expect(t.abort).toHaveBeenCalledOnce();
    expect(t.close).not.toHaveBeenCalled();
  });

  it("核对前缀时取消，同时撤销续传请求", async () => {
    const cancel = vi.fn();
    const t = start([first, (_ack, signal) => new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener("abort", () => { cancel(); reject(signal.reason); }, { once: true });
    })]);
    await advance(t, 1);
    await vi.waitFor(() => expect(t.fetchImpl).toHaveBeenCalledTimes(2));
    t.control.abort();
    await expect(t.job).resolves.toBe("cancelled");
    expect(cancel).toHaveBeenCalledOnce();
    expect(t.abort).toHaveBeenCalledOnce();
  });

  it.each(["old", "no-crypto", "abort", "empty", "unexpected-ack"])("不可续传时只尝试一次 %s", async kind => {
    if (kind === "no-crypto") vi.stubGlobal("crypto", {});
    const t = start([() => reply(kind === "empty" ? [] : [data.subarray(0, 50)], {
      ack: kind === "old" ? undefined : kind === "unexpected-ack" ? prefix(10) : "v1",
      error: kind === "abort" ? new DOMException("cancelled", "AbortError") : interrupted,
    })]);
    await expect(t.job).rejects.toThrow();
    expect(t.fetchImpl).toHaveBeenCalledOnce();
    expect(t.abort).toHaveBeenCalledOnce();
    expect(t.close).not.toHaveBeenCalled();
  });

  it.each(["truncated", "crc"])("异常连接被当作正常结束时仍拒绝不完整归档 %s", async kind => {
    const damaged = data.slice(0, kind === "truncated" ? data.length - 2 : data.length);
    if (kind === "crc") damaged[damaged.length - 8] = damaged[damaged.length - 8]! ^ 1;
    const t = start([() => reply([damaged], { ack: "v1" })]);
    await expect(t.job).rejects.toMatchObject({ code: "BACKUP_RESPONSE_INVALID" });
    expect(t.abort).toHaveBeenCalledOnce();
    expect(t.close).not.toHaveBeenCalled();
    expect(t.fetchImpl).toHaveBeenCalledOnce();
  });

  it("不支持解压流时仍可按明确的文件长度保存", async () => {
    vi.stubGlobal("DecompressionStream", undefined);
    const t = start([() => reply([data], { size: data.length })]);
    await expect(t.job).resolves.toBe("saved");
    expect(t.close).toHaveBeenCalledOnce();
    expect(Buffer.concat(t.chunks).equals(data)).toBe(true);
  });

  it("请求前检查偏移量和摘要格式", () => {
    const sha256 = "ab".repeat(32);
    for (const offset of [-1, 0, 1.1, Infinity, archiveLimit + 1]) expect(() => resumeHeader({ offset, sha256 })).toThrow();
    for (const value of [sha256.toUpperCase(), sha256 + "\n", sha256.slice(1)]) {
      expect(() => resumeHeader({ offset: 30, sha256: value })).toThrow();
    }
    expect(resumeHeader({ offset: archiveLimit, sha256 })[header]).toBe(`v1 ${archiveLimit} ${sha256}`);
  });
});
