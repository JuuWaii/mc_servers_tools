import { describe, expect, it, vi } from "vitest";
import { ApiClient } from "./client";
import { readSourceResult, sourceIds, type DownloadSource } from "./source-checks";

const measurement = { source: "fabric", status: "ok", elapsedMs: 0, checkedAtMs: 1 };

describe("official source checks", () => {
  it.each(sourceIds)("sends one authenticated, non-retrying request for %s", async source => {
    const controller = new AbortController();
    const result = { ...measurement, source, retryAfterMs: 30000 };
    const fetchImpl = vi.fn().mockResolvedValue(Response.json({ result: { ...result, arbitrary: "no" } }));
    const client = new ApiClient({ fetchImpl, tokenProvider: () => "local-token" });
    expect(await client.checkDownloadSource(source, controller.signal)).toStrictEqual(result);
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith("/api/v1/transfers/check-source", expect.objectContaining({
      method: "POST", body: JSON.stringify({ source }), cache: "no-store", signal: controller.signal,
      mode: "same-origin", redirect: "error", headers: expect.objectContaining({ Authorization: "Bearer local-token" }),
    }));
  });
  it("never forwards unsupported sources, cancelled checks or repeats a 5xx", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(Response.json({ error: { code: "INTERNAL_ERROR" } }, { status: 500 }));
    const client = new ApiClient({ fetchImpl, retries: 5 });
    await expect(client.checkDownloadSource("https://example.invalid" as DownloadSource, new AbortController().signal)).rejects.toThrow();
    await expect(client.checkDownloadSource("forge", AbortSignal.abort())).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(client.checkDownloadSource("forge", new AbortController().signal)).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it.each([{ source: "paper" }, { status: "healthy" }, { elapsedMs: -1 }, { checkedAtMs: 1.5 },
    { checkedAtMs: Number.MAX_SAFE_INTEGER }, { elapsedMs: Infinity }, { retryAfterMs: -1 }, { retryAfterMs: "15000" }])(
    "rejects a mismatched or untrusted result %j", patch => {
      expect(() => readSourceResult({ result: { ...measurement, ...patch } }, "fabric")).toThrow();
    });
});
