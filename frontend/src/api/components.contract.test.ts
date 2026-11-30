import { describe, expect, it } from "vitest";
import { ApiClient } from "./client";

function fakeFetch(handler: (url: string, init?: RequestInit) => Promise<Response>): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init)) as typeof fetch;
}
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("来源搜索/组件计划/安装契约", () => {
  it("search 带 q/gameVersion/loader 且展示 license", async () => {
    let url = "";
    const api = new ApiClient({
      fetchImpl: fakeFetch(async (u) => {
        url = u;
        return json({ results: [{ id: "p1", slug: "spark", title: "spark", license: "MIT", downloads: 1, versions: ["1.21.4"] }], totalHits: 1, offset: 0, limit: 20, source: "modrinth" });
      }),
    });
    const res = await api.searchSources({ q: "spark", projectType: "mod", gameVersion: "1.21.4", loader: "fabric" });
    expect(url).toContain("/api/v1/sources/search?q=spark");
    expect(url).toContain("gameVersion=1.21.4");
    expect(res.results[0]?.license).toBe("MIT");
  });

  it("plan 发送 source/projectIdOrSlug，不自动装依赖", async () => {
    let body: Record<string, unknown> = {};
    const api = new ApiClient({
      fetchImpl: fakeFetch(async (_u, init) => {
        body = JSON.parse(String(init?.body ?? "{}"));
        return json({ plan: { installable: false, source: "modrinth", blockers: [{ code: "DEPENDENCY_MISSING", message: "缺少依赖" }], warnings: [], dependencies: { autoInstall: false } } });
      }),
    });
    const res = await api.planComponent("inst-1", { source: "modrinth", projectIdOrSlug: "spark", kind: "mod" });
    expect(body).toEqual({ source: "modrinth", projectIdOrSlug: "spark", kind: "mod" });
    expect(res.plan.installable).toBe(false);
    expect(res.plan.dependencies?.autoInstall).toBe(false);
  });

  it("install → 202 operation；operation 轮询", async () => {
    let path = "";
    const api = new ApiClient({
      fetchImpl: fakeFetch(async (u) => {
        path = u;
        if (u.includes("/operations/op-1")) return json({ operation: { id: "op-1", kind: "components.install", state: "succeeded", progress: { done: 1, total: 1 } } });
        return json({ operation: { id: "op-1", kind: "components.install", state: "running", instanceId: "i" } }, 202);
      }),
    });
    const created = await api.installComponent("i", { source: "modrinth", projectIdOrSlug: "spark" });
    expect(created.operation.id).toBe("op-1");
    const polled = await api.getOperation("op-1");
    expect(polled.operation.state).toBe("succeeded");
    expect(path).toContain("/api/v1/operations/op-1");
  });

  it("removal submits the selected instance, component and confirmed revision", async () => {
    const revision = "a".repeat(64);
    const api = new ApiClient({
      fetchImpl: fakeFetch(async (url, init) => {
        expect(url).toBe("/api/v1/instances/instance-a/components/local%3Ademo/remove");
        expect(init?.method).toBe("POST");
        expect(JSON.parse(String(init?.body))).toEqual({ confirm: true, confirmRevision: revision });
        return json({ componentId: "local:demo", removedAt: "2026-01-01", backupPreserved: true, restartRequired: false });
      }),
    });
    await expect(api.removeComponent("instance-a", "local:demo", revision)).resolves.toMatchObject({ backupPreserved: true });
  });
});
