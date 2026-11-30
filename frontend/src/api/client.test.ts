import { describe, expect, it } from "vitest";
import { ApiClient } from "./client";
import { ApiError, NetworkError } from "./errors";

function fakeFetch(handler: (url: string, init?: RequestInit) => Promise<Response>): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init)) as typeof fetch;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("ApiClient", () => {
  it("解析实例列表并带上查询参数", async () => {
    const calls: string[] = [];
    const api = new ApiClient({
      fetchImpl: fakeFetch(async (url) => {
        calls.push(url);
        return jsonResponse({ items: [], nextCursor: null });
      }),
    });
    const result = await api.listInstances({ limit: 20, state: "running" });
    expect(result.items).toEqual([]);
    expect(calls[0]).toContain("/api/v1/instances?");
    expect(calls[0]).toContain("limit=20");
    expect(calls[0]).toContain("state=running");
  });

  it("把统一错误体转换成 ApiError（含 code/requestId），不当作成功", async () => {
    const api = new ApiClient({
      fetchImpl: fakeFetch(async () =>
        jsonResponse(
          { error: { code: "INSTANCE_PORT_CONFLICT", message: "端口 39101 已被占用", details: { port: 39101 }, requestId: "req_1" } },
          409,
        ),
      ),
    });
    await expect(api.createInstance({ name: "a", mcVersion: "1.21.4", core: "paper", port: 39101 })).rejects.toMatchObject({
      code: "INSTANCE_PORT_CONFLICT",
      status: 409,
      requestId: "req_1",
    });
  });

  it("网络失败抛出 NetworkError（不伪造数据）", async () => {
    const api = new ApiClient({
      fetchImpl: fakeFetch(async () => {
        throw new TypeError("Failed to fetch");
      }),
      retries: 0,
    });
    await expect(api.getMeta()).rejects.toBeInstanceOf(NetworkError);
  });

  it("健康检查走 /health 而不是 /api/v1/health，并校验后端身份字段", async () => {
    const calls: string[] = [];
    const api = new ApiClient({
      fetchImpl: fakeFetch(async (url) => {
        calls.push(url);
        return jsonResponse({ ok: true, app: "mc001-backend", version: "0.1.0" });
      }),
    });
    const health = await api.getHealth();
    expect(calls[0]).toBe("/health");
    expect(health.app).toBe("mc001-backend");
  });

  it("verifyBackup 使用 POST、显式 instance/backup 编码与 sample 体", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const api = new ApiClient({
      fetchImpl: fakeFetch(async (url, init) => {
        calls.push({ url, init });
        return jsonResponse({ ok: true, checkedCount: 1, fileCount: 2, missing: [], mismatches: [] });
      }),
    });
    const result = await api.verifyBackup("inst 1", "backup/2", { sample: 20 });
    expect(result.ok).toBe(true);
    expect(calls[0]?.url).toBe("/api/v1/instances/inst%201/backups/backup%2F2/verify");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.body).toBe(JSON.stringify({ sample: 20 }));
    await api.verifyBackup("inst-1", "backup-2", { sample: null });
    expect(calls[1]?.init?.body).toBe(JSON.stringify({ sample: null }));
    expect(calls[1]?.url).toBe("/api/v1/instances/inst-1/backups/backup-2/verify");
  });

  it("4xx 错误不触发 GET 重试", async () => {
    let count = 0;
    const api = new ApiClient({
      fetchImpl: fakeFetch(async () => {
        count += 1;
        return jsonResponse({ error: { code: "UNAUTHORIZED", message: "缺少或无效的会话令牌", requestId: "r" } }, 401);
      }),
      retries: 2,
      retryDelayMs: 1,
    });
    await expect(api.listInstances()).rejects.toBeInstanceOf(ApiError);
    expect(count).toBe(1);
  });
});
