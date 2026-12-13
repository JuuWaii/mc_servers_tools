import { expect, it } from "vitest";
import { ApiClient } from "./client";

it("sends the confirmed plan to its instance and keeps cancellation tied to the original countdown ID", async () => {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const path = "/api/v1/instances/mc%20%2F1/maintenance-countdown";
  const api = new ApiClient({ fetchImpl: async (url, options) => {
    const method = options?.method ?? "GET";
    calls.push({ method, path: new URL(String(url), "https://local.invalid").pathname,
      body: options?.body ? JSON.parse(String(options.body)) : undefined });
    return new Response(JSON.stringify({ nowMs: 8900, countdown: null }), {
      status: method === "POST" && !String(url).endsWith("/cancel") ? 201 : 200,
      headers: { "Content-Type": "application/json" },
    });
  } });
  const stop = { action: "stop", delaySeconds: 60, expectedStartedAtMs: 1200, confirm: true } as const;
  const restart = { action: "restart", delaySeconds: 1800, expectedStartedAtMs: 1200, confirm: true, trustJar: true, coreReceiptId: "abc" } as const;
  expect(await api.getMaintenance("mc /1")).toEqual({ nowMs: 8900, countdown: null });
  await api.planMaintenance("mc /1", stop);
  await api.cancelMaintenance("mc /1", "plan-a");
  await api.planMaintenance("mc /1", restart);
  expect(calls).toEqual([
    { method: "GET", path }, { method: "POST", path, body: stop },
    { method: "POST", path: path + "/cancel", body: { id: "plan-a", confirm: true } },
    { method: "POST", path, body: restart },
  ]);
});

it("never retries a lost creation or cancels a newer job after a conflict", async () => {
  let calls = 0;
  const api = new ApiClient({ fetchImpl: async () => {
    if (++calls === 1) throw new TypeError("Network unavailable");
    return new Response(JSON.stringify({ error: { code: "CONFLICT", message: "计划已改变" } }), {
      status: 409, headers: { "Content-Type": "application/json" },
    });
  } });
  await expect(api.planMaintenance("a", { action: "stop", delaySeconds: 60, expectedStartedAtMs: 1200, confirm: true })).rejects.toBeDefined();
  expect(calls).toBe(1);
  await expect(api.cancelMaintenance("a", "old")).rejects.toMatchObject({ status: 409 });
  expect(calls).toBe(2);
});
