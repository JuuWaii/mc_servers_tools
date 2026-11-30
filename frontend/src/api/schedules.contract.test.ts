import { describe, expect, it } from "vitest";
import { ApiClient } from "./client";
import { ApiError } from "./errors";
function fakeFetch(handler: (url: string, init?: RequestInit) => Promise<Response>): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init)) as typeof fetch;
}
function json(body: unknown, status = 200): Response { return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }); }
describe("存取调度契约（rrule 子集/timezone 错误真实）", () => {
  it("create body 带 kind/rrule/timezone；仅支持子集", async () => {
    let body: Record<string, unknown> = {};
    const api = new ApiClient({ fetchImpl: fakeFetch(async (_u, init) => { body = JSON.parse(String(init?.body ?? "{}")); return json({ schedule: { id: "s1", instanceId: "i", kind: "save", rrule: "FREQ=DAILY;INTERVAL=1", timezone: "Asia/Shanghai", enabled: true } }, 201); }) });
    const res = await api.createSchedule("i", { kind: "save", rrule: "FREQ=DAILY;INTERVAL=1", timezone: "Asia/Shanghai" });
    expect(body).toEqual({ kind: "save", rrule: "FREQ=DAILY;INTERVAL=1", timezone: "Asia/Shanghai" });
    expect(res.schedule.rrule).toBe("FREQ=DAILY;INTERVAL=1");
  });
  it("非法 RRULE / timezone 按后端 400 错误显示（不本地伪造成功）", async () => {
    const badRule = new ApiClient({ fetchImpl: fakeFetch(async () => json({ error: { code: "BAD_REQUEST", message: "不支持的 RRULE 字段：BYDAY", requestId: "r" } }, 400)) });
    await expect(badRule.createSchedule("i", { kind: "save", rrule: "FREQ=WEEKLY;BYDAY=MO", timezone: "UTC" })).rejects.toBeInstanceOf(ApiError);
    const badTz = new ApiClient({ fetchImpl: fakeFetch(async () => json({ error: { code: "BAD_REQUEST", message: "无效的 IANA timezone：Mars/Base", requestId: "r" } }, 400)) });
    await expect(badTz.createSchedule("i", { kind: "snapshot", rrule: "FREQ=DAILY", timezone: "Mars/Base" })).rejects.toMatchObject({ status: 400 });
  });
});
