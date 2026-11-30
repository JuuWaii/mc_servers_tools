import { describe, expect, it } from "vitest";
import { ApiClient } from "./client";
function fakeFetch(handler: (url: string, init?: RequestInit) => Promise<Response>): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init)) as typeof fetch;
}
function json(body: unknown, status = 200): Response { return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }); }
describe("实例删除契约", () => {
  it("DELETE 带 confirm 名称；默认不带 purgeData", async () => {
    let url = "", method = "";
    const api = new ApiClient({ fetchImpl: fakeFetch(async (u, init) => { url = u; method = init?.method ?? ""; return json({ deleted: true, instanceId: "i", retainedData: "/trash/x", purged: false }); }) });
    const res = await api.deleteInstance("i", { confirmName: "生存服" });
    expect(method).toBe("DELETE");
    expect(url).toContain("/api/v1/instances/i?confirm=%E7%94%9F%E5%AD%98%E6%9C%8D");
    expect(res.purged).toBe(false);
  });
  it("purgeData=true 才显式带 query；运行中 409 可展示", async () => {
    let url = "";
    const api = new ApiClient({ fetchImpl: fakeFetch(async (u) => { url = u; return json({ error: { code: "CONFLICT", message: "运行中不能删", requestId: "r" } }, 409); }) });
    await expect(api.deleteInstance("i", { confirmName: "x", purgeData: true })).rejects.toMatchObject({ status: 409 });
    expect(url).toContain("purgeData=true");
  });
});
