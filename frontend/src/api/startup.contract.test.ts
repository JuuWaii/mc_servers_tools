import { describe, expect, it } from "vitest";
import { ApiClient } from "./client";
function fakeFetch(handler: (url: string, init?: RequestInit) => Promise<Response>): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init)) as typeof fetch;
}
function json(body: unknown): Response { return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }); }

const eligible = {
  schemaVersion: 1,
  instanceId: "i",
  checkedAtMs: 1,
  eligibility: "ready" as const,
  notGuarantee: true as const,
  checks: [{ code: "EULA_CONSENT_PRESENT", ok: true, reasonCode: null }],
  receipt: { id: "receipt-1", provider: "paper", gameVersion: "1.21.4", artifactSha256: "a".repeat(64), artifactSize: 1, fingerprint: "sha256:f" },
  artifactBytesVerified: false as const,
  limits: { bytesChecked: 0, fullReverify: "start-or-explicit-preflight-only" },
};

describe("task43 startup eligibility 契约", () => {
  it("GET 路径与字段（no path/secret）", async () => {
    let url = "";
    const api = new ApiClient({ fetchImpl: fakeFetch(async (u) => { url = u; return json(eligible); }) });
    const result = await api.getStartupEligibility("i");
    expect(url).toContain("/api/v1/instances/i/startup-eligibility");
    expect(result.eligibility).toBe("ready");
    expect(result.receipt?.id).toBe("receipt-1");
    expect(result.limits.bytesChecked).toBe(0);
    expect(result.artifactBytesVerified).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/rootDir|absPath|token|eulaText/i);
  });

  it("start payload 只带 coreReceiptId/trustJar，不发 eulaAccepted", async () => {
    let body: Record<string, unknown> = {};
    const api = new ApiClient({ fetchImpl: fakeFetch(async (_u, init) => { body = JSON.parse(String(init?.body ?? "{}")); return json({ accepted: true }); }) });
    await api.performAction("i", { action: "start", trustJar: true, coreReceiptId: "receipt-1" });
    expect(body).toEqual({ action: "start", trustJar: true, coreReceiptId: "receipt-1" });
    expect(body).not.toHaveProperty("eulaAccepted");
  });
});
