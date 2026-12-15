import { describe, expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import { ApiError, NetworkError } from "../../api/errors";
import { checkBatch, recheckFailed, type Review } from "./batchResume";
import type { PartialItem, ResumePlan } from "./types";

function item(n: number): PartialItem {
  return { id: String(n).repeat(64), kind: n === 1 ? "runtime.library.install" : "core.library.download",
    resumeKind: n === 1 ? "java" : "core", label: null, bytes: n * 1024, total: 8388608,
    lastWriteMs: 1000, expiresAtMs: 61000 };
}

function plan(n: number): ResumePlan {
  const { id, bytes, total } = item(n);
  const fields = { id, bytes, total, fingerprint: "receipt-" + n, algorithm: "sha256" as const,
    digest: "d".repeat(64), expiresAtMs: 60000 };
  return n === 1 ? { ...fields, kind: "java", java: { major: 21, version: "21.0.7+6", architecture: "arm64" } } :
    { ...fields, kind: "core", core: { source: "paper", gameVersion: "1.21.4", build: "232" } };
}

const retry = (n: number): Review => ({ item: item(n), problem: "临时失败", retryable: true });
const ok = (n: number): Review => ({ item: item(n), plan: plan(n) });
const lookupError = (details?: Record<string, unknown>) =>
  new ApiError({ status: 502, code: "RESUME_LOOKUP_FAILED", message: "/private/upstream", details });

function setup() {
  const fetchImpl = vi.fn<typeof fetch>();
  const client = new ApiClient({ fetchImpl, retries: 3 });
  const lookup = vi.spyOn(client, "planTransferPartial");
  const controller = new AbortController();
  const progress = vi.fn<(n: number) => void>();
  return { client, lookup, fetchImpl, controller, signal: controller.signal, progress };
}

function pending() {
  let resolve!: (response: { plan: ResumePlan }) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<{ plan: ResumePlan }>((accept, fail) => { resolve = accept; reject = fail; });
  return { resolve, reject, promise };
}

describe("selective checkpoint review", () => {
  it("uses the real client only for explicit plan calls and keeps unchanged rows and server deadlines", async () => {
    const { client, fetchImpl, signal, progress } = setup();
    const failure = (status: number, code: string) =>
      Response.json({ error: { code, message: "/private/server" } }, { status });
    fetchImpl.mockRejectedValueOnce(new TypeError("/private/network"))
      .mockResolvedValueOnce(failure(502, "RESUME_LOOKUP_FAILED"))
      .mockResolvedValueOnce(failure(409, "CONFLICT"))
      .mockResolvedValueOnce(Response.json({ plan: plan(4) }));
    const original = await checkBatch(client, [1, 2, 3, 4].map(item), signal, progress);
    expect(original.map(row => row.retryable)).toEqual([true, true, undefined, undefined]);
    expect(JSON.stringify(original)).not.toContain("private");
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    progress.mockClear();
    fetchImpl.mockResolvedValueOnce(Response.json({ plan: { ...plan(1), expiresAtMs: 80000 } }))
      .mockResolvedValueOnce(Response.json({ plan: plan(2) }));
    const result = await recheckFailed(client, original, signal, progress);
    expect(progress.mock.calls).toEqual([[1], [2]]);
    expect(result[0]?.plan?.expiresAtMs).toBe(item(1).expiresAtMs);
    expect(result[1]?.plan).toEqual(plan(2));
    expect(result[2]).toBe(original[2]);
    expect(result[3]).toBe(original[3]);
    expect(original[0]?.retryable).toBe(true);
    await expect(recheckFailed(client, result, signal, progress)).resolves.toEqual(result);
    expect(progress).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([1, 2, 3, 4, 1, 2].map(n =>
      "/api/v1/transfers/partials/" + item(n).id + "/plan"));
    for (const [, init] of fetchImpl.mock.calls) expect(init).toMatchObject({ method: "POST", body: "{}" });
  });

  it("uses at most two slots and merges out-of-order results by the original selection", async () => {
    const { client, lookup, signal, progress } = setup();
    const original: Review[] = [ok(1), retry(2), { item: item(3), problem: "已变化" }, retry(4), retry(5), ok(6)];
    const first = pending(), second = pending();
    lookup.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      .mockRejectedValueOnce(new NetworkError("private"));
    const work = recheckFailed(client, original, signal, progress);
    expect(lookup.mock.calls.map(([id]) => id)).toEqual([item(2).id, item(4).id]);
    second.resolve({ plan: plan(4) });
    await vi.waitFor(() => expect(progress).toHaveBeenCalledTimes(2));
    first.resolve({ plan: plan(2) });
    const result = await work;
    expect(lookup.mock.calls.map(([id]) => id)).toEqual([2, 4, 5].map(n => item(n).id));
    expect(progress.mock.calls).toEqual([[1], [2], [3]]);
    expect(result.map(row => row.plan?.id)).toEqual([1, 2, null, 4, null, 6].map(n => n ? item(n).id : undefined));
    expect(result[4]?.retryable).toBe(true);
    for (const i of [0, 2, 5]) expect(result[i]).toBe(original[i]);
  });

  it("only offers another manual check for known temporary lookup failures", async () => {
    for (const error of [lookupError(), new NetworkError("offline"), lookupError({ reason: "timeout" }),
      lookupError({ reason: "dns" }), lookupError({ reason: "network" }),
      lookupError({ reason: "http", upstreamStatus: 503 })]) {
      const { client, lookup, signal, progress } = setup();
      lookup.mockRejectedValue(error);
      const [row] = await checkBatch(client, [item(1)], signal, progress);
      expect(row?.retryable).toBe(true);
      expect(lookup).toHaveBeenCalledTimes(1);
    }
    for (const error of [new Error("unknown"), new TypeError("unknown"), new DOMException("cancel", "AbortError"),
      new ApiError({ status: 502, code: "GATEWAY", message: "private" }),
      new ApiError({ status: 409, code: "RESUME_LOOKUP_FAILED", message: "private" }),
      lookupError({ reason: "invalid" }), lookupError({ reason: "tls" }), lookupError({ reason: "policy" }),
      lookupError({ reason: "http", upstreamStatus: 404 }),
      lookupError({ reason: "http", upstreamStatus: 503, retryAfterMs: 5000 })]) {
      const { client, lookup, signal, progress } = setup();
      lookup.mockRejectedValue(error);
      const [row] = await recheckFailed(client, [retry(1)], signal, progress);
      expect(row?.retryable).toBeUndefined();
      expect(row?.plan).toBeUndefined();
      expect(row?.problem).not.toContain("private");
      expect(lookup).toHaveBeenCalledTimes(1);
    }
  });

  it.each(["local", "upstream"])("a %s 429 closes the entire retry option, even for earlier and late failures", async source => {
    const { client, lookup, signal, progress } = setup();
    const late = pending();
    const limit = source === "local" ? new ApiError({ status: 429, code: "HTTP_429", message: "private" })
      : lookupError({ reason: "http", upstreamStatus: 429, retryAfterMs: 60000 });
    lookup.mockRejectedValueOnce(new NetworkError("early")).mockReturnValueOnce(late.promise)
      .mockRejectedValueOnce(limit);
    const rows = [ok(1), retry(2), retry(3), retry(4), retry(5)];
    const work = recheckFailed(client, rows, signal, progress);
    await vi.waitFor(() => expect(progress).toHaveBeenCalledTimes(2));
    if (source === "local") late.resolve({ plan: plan(3) });
    else late.reject(lookupError());
    const result = await work;
    expect(result[0]).toBe(rows[0]);
    expect(result[2]?.plan).toEqual(source === "local" ? plan(3) : undefined);
    expect(result.every(row => row.retryable === undefined)).toBe(true);
    expect(result[4]?.problem).toMatch(/稍后/);
    await recheckFailed(client, result, signal, progress);
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(progress.mock.calls).toEqual([[1], [2], [3]]);
    expect(rows[1]?.retryable).toBe(true);
  });

  it.each([401, 403])("stops the sibling and rejects with the original %i even if that request ignores abort", async status => {
    const { client, lookup, signal, progress } = setup();
    const late = pending();
    const denied = new ApiError({ status, code: "DENIED", message: "denied" });
    lookup.mockReturnValueOnce(late.promise).mockRejectedValueOnce(denied);
    await expect(recheckFailed(client, [1, 2, 3].map(retry), signal, progress)).rejects.toBe(denied);
    expect(lookup.mock.calls[0]?.[1]?.aborted).toBe(true);
    expect(signal.aborted).toBe(false);
    late.resolve({ plan: plan(1) });
    await late.promise;
    expect(progress).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("rejects immediately on cancellation and ignores late transport results", async () => {
    const { client, lookup, controller, signal, progress } = setup();
    const late = pending();
    lookup.mockReturnValue(late.promise);
    const work = recheckFailed(client, [1, 2, 3].map(retry), signal, progress);
    controller.abort();
    await expect(work).rejects.toBe(signal.reason);
    expect(lookup.mock.calls.every(([, inner]) => inner?.aborted)).toBe(true);
    late.resolve({ plan: plan(1) });
    await late.promise;
    await expect(checkBatch(client, [item(1)], signal, progress)).rejects.toBe(signal.reason);
    expect(progress).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("discards the entire result if the snapshot becomes stale on the final callback", async () => {
    const { client, lookup, controller, signal, progress } = setup();
    lookup.mockResolvedValueOnce({ plan: plan(1) });
    const reason = new Error("stale");
    progress.mockImplementation(() => controller.abort(reason));
    await expect(recheckFailed(client, [retry(1)], signal, progress)).rejects.toBe(reason);
  });

  it("never redirects a waiting lookup to a replaced ID or accepts a stale merge", async () => {
    const { client, lookup, signal, progress } = setup();
    const rows = [1, 2, 3].map(retry);
    lookup.mockImplementation(async id => ({ plan: plan(Number(id[0])) }));
    const work = recheckFailed(client, rows, signal, progress);
    rows[2]!.item.id = item(4).id;
    await expect(work).rejects.toThrow();
    expect(lookup.mock.calls.map(([id]) => id)).toEqual([1, 2, 3].map(n => item(n).id));
  });

  it("does not let a late 429 on the first pass leave a previously failed row retryable", async () => {
    const { client, lookup, signal, progress } = setup();
    const delayed = pending();
    lookup.mockRejectedValueOnce(lookupError()).mockReturnValueOnce(delayed.promise);
    const work = checkBatch(client, [item(1), item(2)], signal, progress);
    await vi.waitFor(() => expect(progress).toHaveBeenCalledOnce());
    delayed.reject(new ApiError({ code: "RATE_LIMITED", status: 429, message: "/private" }));
    const rows = await work;
    expect(rows.every(row => row.problem && !row.retryable)).toBe(true);
    expect(JSON.stringify(rows)).not.toContain("private");
    await recheckFailed(client, rows, signal, progress);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("checks every replacement against its own checkpoint and never retries drift", async () => {
    const { client, lookup, signal, progress } = setup();
    lookup.mockResolvedValueOnce({ plan: plan(2) })
      .mockResolvedValueOnce({ plan: { ...plan(2), bytes: 10 } })
      .mockResolvedValueOnce({ plan: { ...plan(3), total: 42 } })
      .mockResolvedValueOnce({ plan: { ...plan(4), expiresAtMs: 0 } })
      .mockResolvedValueOnce({ plan: { ...plan(5), digest: "bad" } })
      .mockResolvedValueOnce({ plan: { ...plan(6), fingerprint: "" } });
    const result = await recheckFailed(client, [1, 2, 3, 4, 5, 6].map(retry), signal, progress);
    expect(result.every(row => row.problem && !row.plan && !row.retryable)).toBe(true);
    expect(lookup).toHaveBeenCalledTimes(6);
  });

  it("rejects invalid selections and malformed or conflicting retained reviews before any requests", async () => {
    const { client, lookup, signal, progress } = setup();
    const cases: Review[][] = [[], [retry(1), retry(1)], [1, 2, 3, 4, 5, 6, 7].map(retry),
      [{ ...retry(1), item: { ...item(1), id: "../not-a-key" } }],
      [{ ...retry(1), item: { ...item(1), bytes: 0 } }],
      [{ ...retry(1), item: { ...item(1), resumeKind: undefined } }],
      [{ item: item(1), plan: plan(2) }, retry(3)],
      [ok(1), { item: item(2), plan: { ...plan(2), fingerprint: plan(1).fingerprint } }, retry(3)],
      [{ ...ok(1), retryable: true } as Review],
      [{ item: item(1), problem: "failed", retryable: "yes" } as unknown as Review]];
    for (const rows of cases) await expect(recheckFailed(client, rows, signal, progress)).rejects.toThrow();
    await expect(checkBatch(client, [item(1), item(1)], signal, progress)).rejects.toThrow();
    expect(lookup).not.toHaveBeenCalled();
    expect(progress).not.toHaveBeenCalled();
  });

  it.each([true, false])("rejects duplicate merged fingerprints (retained first = %s)", async keep => {
    const { client, lookup, signal, progress } = setup();
    lookup.mockImplementation(async id => ({ plan: { ...plan(Number(id[0])), fingerprint: plan(1).fingerprint } }));
    await expect(recheckFailed(client, [keep ? ok(1) : retry(1), retry(2)], signal, progress)).rejects.toThrow();
    expect(lookup).toHaveBeenCalledTimes(keep ? 1 : 2);
  });
});
