import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import { checkCatalogPlan, cooldown, metadataProblem, rememberWait, retryTime, useMarketplaceWait } from "./catalogWait";

const upstream = (extra: Record<string, unknown>) => new ApiError({
  status: 502, code: "NETWORK_ERROR", message: "ignored",
  details: { source: "modrinth", step: "versions", reason: "http", upstreamStatus: 503, ...extra },
});

describe("shared catalog wait", () => {
  it("never shortens a deadline, preserves it without listeners and isolates clients", () => {
    vi.useFakeTimers();
    try {
      const api = {} as ApiClient, other = {} as ApiClient;
      const first = renderHook(() => useMarketplaceWait(api));
      const second = renderHook(() => useMarketplaceWait(api));
      const end = Date.now() + 12_000;
      act(() => { rememberWait(api, upstream({ retryAfterMs: 12_000 })); });
      expect(first.result.current).toBe(end);
      expect(second.result.current).toBe(end);
      expect(cooldown(other)).toBe(0);
      first.unmount();
      second.unmount();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(2000);
      rememberWait(api, upstream({ retryAfterMs: 2000 }));
      const back = renderHook(() => useMarketplaceWait(api));
      expect(back.result.current).toBe(end);
      act(() => { vi.advanceTimersByTime(9999); });
      expect(back.result.current).toBe(end);
      act(() => { vi.advanceTimersByTime(1); });
      expect(back.result.current).toBe(0);
      back.unmount();
    } finally { vi.useRealTimers(); }
  });

  it("reschedules long waits using safe timer lengths, and rounds a midnight retry up", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 0, 4, 23, 59, 59, 700));
      expect(retryTime(Date.now() + 450)).toMatch(/明天 00:00:01/);
      const api = {} as ApiClient;
      const wait = 2_147_483_647 + 45;
      const { result, unmount } = renderHook(() => useMarketplaceWait(api));
      act(() => { rememberWait(api, upstream({ retryAfterMs: wait })); });
      expect(retryTime(result.current)).toContain("超过一天");
      act(() => { vi.advanceTimersByTime(wait - 1); });
      expect(result.current).toBe(Date.now() + 1);
      act(() => { vi.advanceTimersByTime(1); });
      expect(result.current).toBe(0);
      unmount();
    } finally { vi.useRealTimers(); }
  });

  it.each([
    { step: "builds" }, { step: "constructor" }, { source: "custom" }, { retryAfterMs: 0 },
    { retryAfterMs: "2" }, { upstreamStatus: 404, retryAfterMs: 12 }, { reason: "tls", upstreamStatus: 429 },
  ])("ignores mixed or unknown upstream evidence %j", extra => {
    const api = {} as ApiClient, error = upstream(extra);
    expect(metadataProblem(error)).toBeNull();
    rememberWait(api, error);
    expect(cooldown(api)).toBe(0);
  });

  it("keeps the sign-in throttle but never turns it into an upstream plan failure", () => {
    const api = {} as ApiClient;
    const error = new ApiError({ status: 429, code: "AUTH_RATE_LIMITED", message: "sign in", retryAfterMs: 20_000,
      details: { source: "modrinth", step: "search", reason: "http", upstreamStatus: 429 } });
    expect(metadataProblem(error)).toBeNull();
    rememberWait(api, error);
    expect(cooldown(api)).toBeGreaterThan(Date.now());
  });

  it("does not turn a local file or a regular dependency plan into a retry", () => {
    const blockers = [{ code: "BLOCKED", message: "blocked", details: upstream({}).details! }];
    expect(() => checkCatalogPlan({ source: "local", installable: false, warnings: [], blockers })).not.toThrow();
    expect(() => checkCatalogPlan({ source: "modrinth", project: { id: "Project1" }, installable: false, warnings: [], blockers })).not.toThrow();
  });
});

it("does not let transport retries bypass the upstream wait, and forwards cancellation", async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ error: {
    code: "MARKETPLACE_RELEASES_UNAVAILABLE", message: "failed",
    details: { source: "modrinth", step: "versions", reason: "http", upstreamStatus: 429 },
  } }, { status: 502 }));
  const client = new ApiClient({ fetchImpl, retries: 3, retryDelayMs: 0 });
  const controller = new AbortController();
  await expect(client.searchMarketplace({ kind: "mod", q: "test" }, controller.signal))
    .rejects.toMatchObject({ status: 502, details: { upstreamStatus: 429 } });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(fetchImpl.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
  controller.abort();
  await expect(client.searchMarketplace({ kind: "plugin", q: "test" }, controller.signal))
    .rejects.toMatchObject({ name: "AbortError" });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});
