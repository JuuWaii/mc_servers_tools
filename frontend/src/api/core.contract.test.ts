import { describe, expect, it } from "vitest";
import { ApiClient } from "./client";
function fakeFetch(handler: (url: string, init?: RequestInit) => Promise<Response>): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init)) as typeof fetch;
}
function json(body: unknown, status = 200): Response { return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }); }

describe("R5 core 计划/安装契约", () => {
  it("plan body 精确 {source,gameVersion}，展示 license/hash/executable", async () => {
    let body: Record<string, unknown> = {};
    const api = new ApiClient({ fetchImpl: fakeFetch(async (_u, init) => { body = JSON.parse(String(init?.body ?? "{}")); return json({ plan: { source: "mojang", gameVersion: "1.21.4", artifact: { url: "https://x", fileName: "server.jar", size: 1, sha256: "a".repeat(64), license: "Minecraft EULA" }, warnings: [], executable: true, requiresConfirmation: true } }); }) });
    const plan = await api.planCore("i", { source: "mojang", gameVersion: "1.21.4" });
    expect(body).toEqual({ source: "mojang", gameVersion: "1.21.4" });
    expect(plan.plan.executable).toBe(true);
    expect(plan.plan.artifact.license).toBe("Minecraft EULA");
  });

  it("keeps the download-only installer contract for other builds", async () => {
    let body: Record<string, unknown> = {};
    const api = new ApiClient({ fetchImpl: fakeFetch(async (_u, init) => { body = JSON.parse(String(init?.body ?? "{}")); return json({ operation: { id: "op-1", kind: "sources.core", state: "running" } }, 202); }) });
    await api.installCore("i", { source: "forge", gameVersion: "1.21.4", confirm: true, installerTrusted: true, downloadOnly: true });
    expect(body).toEqual({ source: "forge", gameVersion: "1.21.4", confirm: true, installerTrusted: true, downloadOnly: true });
  });

  it("pins an executable installer to the reviewed build and SHA-1", async () => {
    const expectedSha1 = "a".repeat(40);
    const api = new ApiClient({
      fetchImpl: fakeFetch(async (url, init) => {
        expect(url).toBe("/api/v1/instances/i/core");
        expect(init?.method).toBe("POST");
        expect(JSON.parse(String(init?.body))).toEqual({
          source: "neoforge", gameVersion: "26.3", build: "26.3.0.109",
          installerTrusted: true, confirm: true, downloadOnly: false, expectedSha1,
        });
        return json({ operation: { id: "prepare-1", kind: "core.installer.install", state: "queued" } }, 202);
      }),
    });
    await expect(api.installCore("i", {
      source: "neoforge", gameVersion: "26.3", build: "26.3.0.109",
      installerTrusted: true, confirm: true, downloadOnly: false, expectedSha1,
    })).resolves.toMatchObject({ operation: { id: "prepare-1", kind: "core.installer.install" } });
  });

  it("替换已有根 409 USE_RUNTIME_MIGRATION 可按 code 提示", async () => {
    const api = new ApiClient({ fetchImpl: fakeFetch(async () => json({ error: { code: "USE_RUNTIME_MIGRATION", message: "请走 runtime migration", requestId: "r" } }, 409)) });
    await expect(api.installCore("i", { source: "paper", gameVersion: "1.21.4", confirm: true })).rejects.toMatchObject({ code: "USE_RUNTIME_MIGRATION", status: 409 });
  });
});
