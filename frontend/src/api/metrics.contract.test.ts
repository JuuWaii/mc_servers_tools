import { describe, expect, it } from "vitest";
import { ApiClient } from "./client";
function fakeFetch(handler: (url: string) => Promise<Response>): typeof fetch {
  return ((input: RequestInfo | URL) => handler(String(input))) as typeof fetch;
}
function json(body: unknown): Response { return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }); }
describe("metrics 契约", () => {
  it("process 停服 null、players/tps null+reason 保留", async () => {
    const api = new ApiClient({ fetchImpl: fakeFetch(async () => json({ metrics: { instanceId: "i", sampledAtMs: 1, process: null, disk: { totalBytes: 3, freeBytes: 2, usedBytes: 1 }, players: { online: null, max: null, reason: "no-source" }, tps: null, mspt: null, tpsReason: "no-source", msptReason: "no-source" } })) });
    const res = await api.getInstanceMetrics("i");
    expect(res.metrics.process).toBeNull();
    expect(res.metrics.players?.online).toBeNull();
    expect(res.metrics.tps).toBeNull();
    expect(res.metrics.tpsReason).toBe("no-source");
  });
});
