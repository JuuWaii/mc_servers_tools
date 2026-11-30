import { describe, expect, it } from "vitest";
import { ApiClient } from "./client";
function fakeFetch(handler: (url: string, init?: RequestInit) => Promise<Response>): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init)) as typeof fetch;
}
function json(body: unknown, status = 200): Response { return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }); }

describe("R6 配对码兑换契约", () => {
  it("POST /auth/pair 不带 Authorization（即使已有旧 token），成功才返回 session", async () => {
    let url = ""; let method = ""; let headers = new Headers(); let body: Record<string, unknown> = {}; let initSnapshot: RequestInit = {};
    const api = new ApiClient({ tokenProvider: () => "old-token-should-not-be-sent", fetchImpl: fakeFetch(async (u, init) => {
      url = u; method = init?.method ?? ""; headers = new Headers(init?.headers); body = JSON.parse(String(init?.body ?? "{}")); initSnapshot = init ?? {};
      return json({ session: { token: "session-token-xyz", expiresAtMs: 1, scopes: ["read"], instanceIds: ["a"], sessionId: "sid" } });
    }) });
    const session = await api.pairSession("ABC123", "MC-001 Web");
    expect(url).toBe("/api/v1/auth/pair");
    expect(method).toBe("POST");
    expect(initSnapshot.redirect).toBe("error");
    expect(initSnapshot.credentials).toBe("omit");
    expect(initSnapshot.cache).toBe("no-store");
    expect(initSnapshot.mode).toBe("same-origin");
    expect(headers.get("authorization")).toBeNull();
    expect(body).toEqual({ code: "ABC123", clientName: "MC-001 Web" });
    expect(session.token).toBe("session-token-xyz");
  });
  it("501/401 按 ApiError 抛出，不伪造会话", async () => {
    for (const status of [501, 401]) {
      const api = new ApiClient({ fetchImpl: fakeFetch(async () => json({ error: { code: status === 501 ? "NOT_IMPLEMENTED" : "UNAUTHORIZED", message: "nope", requestId: "r" } }, status)) });
      await expect(api.pairSession("ABC", "client")).rejects.toMatchObject({ status });
    }
  });
});
