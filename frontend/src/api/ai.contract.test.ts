import { describe, expect, it } from "vitest";
import { ApiClient } from "./client";
import { ApiError } from "./errors";

function fakeFetch(handler: (url: string, init?: RequestInit) => Promise<Response>): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init)) as typeof fetch;
}
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("R7 AI 汉化 HTTP 契约（stub fixture，无真实外发）", () => {
  it("overlay GET 带 instanceId/relPath，空列表可处理", async () => {
    let url = "";
    const api = new ApiClient({ fetchImpl: fakeFetch(async (u) => { url = u; return json({ items: [] }); }) });
    const result = await api.getAiOverlay("inst-1", "config/app.json");
    expect(url).toContain("/api/v1/ai/overlay?instanceId=inst-1");
    expect(url).toContain("relPath=config%2Fapp.json");
    expect(result.items).toEqual([]);
  });

  it("overlay POST 不发送 original/fileHash（服务端读真实文件校验）", async () => {
    let body: Record<string, unknown> = {};
    const api = new ApiClient({
      fetchImpl: fakeFetch(async (_u, init) => { body = JSON.parse(String(init?.body ?? "{}")); return json({ instanceId: "i", relPath: "p", keyPath: "k", original: "o", translated: "t", type: "string", fileHash: "h", createdAtMs: 1 }); }),
    });
    await api.putAiOverlay({ instanceId: "i", relPath: "p", keyPath: "k", translated: "t" });
    expect(body).toEqual({ instanceId: "i", relPath: "p", keyPath: "k", translated: "t" });
    expect("original" in body).toBe(false);
    expect("fileHash" in body).toBe(false);
  });

  it("plan-file 显式 confirmOutbound:true，返回 segments", async () => {
    let body: Record<string, unknown> = {};
    const api = new ApiClient({
      fetchImpl: fakeFetch(async (_u, init) => { body = JSON.parse(String(init?.body ?? "{}")); return json({ planId: "plan-1", instanceId: "i", relPath: "p", baseHash: "a", afterHash: "b", changed: true, segments: [{ keyPath: "k", original: "o", translated: "t" }], consentChallenge: "a1b2c3" }); }),
    });
    const plan = await api.planAiFile({ instanceId: "i", relPath: "p", type: "json", targetLang: "zh-CN", confirmOutbound: true });
    expect(body.confirmOutbound).toBe(true);
    expect(plan.segments).toHaveLength(1);
    expect(plan.consentChallenge).toBe("a1b2c3");
  });

  it("apply 带 confirm:true + challenge；challenge 缺/错 403，消费后 404", async () => {
    let body: Record<string, unknown> = {};
    const ok = new ApiClient({ fetchImpl: fakeFetch(async (_u, init) => { body = JSON.parse(String(init?.body ?? "{}")); return json({ applied: true, instanceId: "i", relPath: "p", beforeHash: "a", afterHash: "b", runId: "r1" }); }) });
    await ok.applyAiPlan("plan-1", "a1b2c3");
    expect(body).toEqual({ planId: "plan-1", confirm: true, challenge: "a1b2c3" });

    const required = new ApiClient({ fetchImpl: fakeFetch(async () => json({ error: { code: "CONFIRM_REQUIRED", message: "需要 confirm", requestId: "r" } }, 428)) });
    await expect(required.applyAiPlan("plan-2", "a1b2c3")).rejects.toBeInstanceOf(ApiError);

    const invalid = new ApiClient({ fetchImpl: fakeFetch(async () => json({ error: { code: "CONSENT_CHALLENGE_INVALID", message: "challenge 无效", requestId: "r" } }, 403)) });
    await expect(invalid.applyAiPlan("plan-3", "bad")).rejects.toMatchObject({ code: "CONSENT_CHALLENGE_INVALID", status: 403 });

    const consumed = new ApiClient({ fetchImpl: fakeFetch(async () => json({ error: { code: "PLAN_NOT_FOUND", message: "plan 已消费", requestId: "r" } }, 404)) });
    await expect(consumed.applyAiPlan("plan-1", "a1b2c3")).rejects.toMatchObject({ code: "PLAN_NOT_FOUND", status: 404 });
  });

  it("文本 confirm 与 apply 都回传 challenge（单次消费语义）", async () => {
    let confirmBody: Record<string, unknown> = {};
    const confirmApi = new ApiClient({ fetchImpl: fakeFetch(async (_u, init) => { confirmBody = JSON.parse(String(init?.body ?? "{}")); return json({ confirmed: true, planId: "p" }); }) });
    await confirmApi.confirmAiPlan("p", "c0ffee");
    expect(confirmBody).toEqual({ planId: "p", challenge: "c0ffee" });

    let applyBody: Record<string, unknown> = {};
    const applyApi = new ApiClient({ fetchImpl: fakeFetch(async (_u, init) => { applyBody = JSON.parse(String(init?.body ?? "{}")); return json({ ok: true, text: "translated", provider: "stub" }); }) });
    await applyApi.applyAiText("p", "c0ffee");
    expect(applyBody).toEqual({ planId: "p", challenge: "c0ffee" });
  });
});
