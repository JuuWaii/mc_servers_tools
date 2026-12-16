import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import { cooldown as marketWait, rememberWait as marketPause } from "../marketplace/catalogWait";
import { DiscoverMods } from "./DiscoverMods";
import { discoveryFeedback, discoveryWait } from "./discoveryFeedback";

const snapshot = "d".repeat(64);
const fresh = "e".repeat(64);
const preview = { action: "preview" };
const lookup = { action: "lookup", consent: true, snapshot };
const scan = "在本机扫描";
const send = "发送 2 个摘要并查询";
const again = "重新扫描";
const hide = "private.jar";
const button = (name: string) => screen.getByRole("button", { name });
const click = async (name: string) => act(async () => { fireEvent.click(button(name)); });
const tick = async (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const read = (id = snapshot) => Response.json({ discovery: { snapshot: id, count: 2 } });
const matched = () => Response.json({ discovery: { count: 2, unmatched: 1, versions: ["gs98wC4F"] } });
const details = { source: "modrinth", step: "files", action: "lookup" };
const fail = (status: number, extra: object) => Response.json({
  error: { code: status === 429 ? "RATE_LIMITED" : "NETWORK", message: hide,
    details: { ...details, ...extra, path: hide, snapshot } },
}, { status });
function view(api: ApiClient, instanceId = "a") {
  return <DiscoverMods api={api} instanceId={instanceId} disabled={false} onPending={vi.fn()} onApply={() => true} />;
}

function mount(...answers: Response[]) {
  const calls: unknown[] = [];
  const api = new ApiClient({ tokenProvider: () => "session", fetchImpl: async (_, init) => {
    calls.push(JSON.parse(String(init!.body)));
    return answers.shift()!;
  } });
  return { ...render(view(api)), api, calls };
}

describe("本机预览和一次性联网确认", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("does not replay a consent after a 503 or mix identification with the market", async () => {
    const { api, calls, unmount } = mount(read(), fail(429, { reason: "http", upstreamStatus: 503, retryAfterMs: 90_300 }),
      read(fresh), matched());
    await click(scan);
    await click(send);
    expect(screen.getByRole("alert")).toHaveTextContent(/HTTP 503/);
    expect(document.body).not.toHaveTextContent(/private\.jar|HTTP 429/);
    expect(screen.getByText(/联网识别暂停.*手动重试/)).toBeVisible();
    expect(button(again)).toBeEnabled();
    expect(marketWait(api)).toBe(0);
    expect(calls).toEqual([preview, lookup]);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    const other = mount(read());
    await click(scan);
    expect(button(send)).toBeEnabled();
    other.unmount();
    render(view(api, "b"));
    expect(screen.queryByText(/发现 2 个/)).toBeNull();
    await click(scan);
    expect(button(send)).toBeDisabled();
    expect(button(send)).toHaveAccessibleDescription(/SHA-512.*联网识别暂停/);
    await click(send);
    await tick(90_299);
    expect(button(send)).toBeDisabled();
    await tick(1);
    expect(button(send)).toBeEnabled();
    expect(calls).toEqual([preview, lookup, preview]);
    await click(send);
    expect(calls).toEqual([preview, lookup, preview, { ...lookup, snapshot: fresh }]);
    expect(screen.getByText(/找到 1 个公开版本/)).toBeVisible();
  });

  it("unlocks only the requested action at the precise remaining local delay", async () => {
    const { api, calls } = mount(fail(429, { action: "preview", reason: "local", retryAfterMs: 370 }),
      read(), fail(429, { reason: "local", retryAfterMs: 830 }), read(fresh));
    marketPause(api, new ApiError({ status: 429, code: "RATE_LIMITED", message: hide }));
    await click(scan);
    expect(screen.getByRole("alert")).toHaveTextContent(/本机扫描次数/);
    expect(document.body).not.toHaveTextContent(/Modrinth/);
    await tick(369);
    expect(button(again)).toBeDisabled();
    await tick(1);
    expect(button(again)).toBeEnabled();
    expect(calls).toEqual([preview]);
    await click(again);
    await click(send);
    expect(screen.getByRole("alert")).toHaveTextContent(/本机暂缓/);
    expect(button(again)).toBeEnabled();
    await click(again);
    await tick(829);
    expect(button(send)).toBeDisabled();
    await tick(1);
    expect(button(send)).toBeEnabled();
    expect(calls).toEqual([preview, preview, lookup, preview]);
    expect(marketWait(api)).toBeGreaterThan(Date.now());
  });

  it("drops a preview while waiting, even with the view open", async () => {
    const { api, calls } = mount(read(), fail(429, { reason: "http", upstreamStatus: 429, retryAfterMs: 600_000 }), read(fresh));
    await click(scan);
    await click(send);
    expect(screen.getByRole("alert")).toHaveTextContent(/HTTP 429/);
    await click(again);
    expect(screen.getByText(/届时需重新扫描/)).toBeVisible();
    act(() => discoveryWait.lookup.remember(api, 5_000));
    await tick(299_999);
    expect(button(send)).toBeDisabled();
    await tick(1);
    expect(screen.queryByRole("button", { name: send })).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(/预览已过期/);
    expect(screen.getByText(/联网识别暂停/)).toBeVisible();
    await tick(300_000);
    expect(screen.queryByText(/联网识别暂停/)).toBeNull();
    expect(button(again)).toBeEnabled();
    expect(calls).toEqual([preview, lookup, preview]);
  });

  it("checks the expiration when the Mac wakes before a delayed timer", async () => {
    const { calls } = mount(read());
    await click(scan);
    vi.setSystemTime(Date.now() + 310_000);
    await click(send);
    expect(screen.getByRole("alert")).toHaveTextContent(/尚未发送摘要/);
    expect(calls).toEqual([preview]);
  });

  it("does not misreport a local timeout as an upstream error", async () => {
    const { calls } = mount(fail(502, { action: "preview", reason: "timeout" }));
    await click(scan);
    expect(screen.getByRole("alert")).toHaveTextContent(/本机扫描超时/);
    expect(document.body).not.toHaveTextContent(/Modrinth|502|private\.jar/);
    expect(calls).toEqual([preview]);
  });

  it.each([
    ["dns", /域名/], ["tls", /证书/], ["timeout", /超时/], ["policy", /安全检查/],
    ["network", /连接失败/], ["invalid", /结果无法核对/], ["http", /HTTP 504/],
  ] as const)("only uses verified %s guidance", async (reason, hint) => {
    const { calls } = mount(read(), fail(502, { reason, upstreamStatus: reason === "http" ? 504 : undefined }));
    await click(scan);
    await click(send);
    expect(screen.getByRole("alert")).toHaveTextContent(hint);
    expect(document.body).not.toHaveTextContent(/private\.jar|502|dddddddddddd/);
    await tick(600_000);
    expect(calls).toEqual([preview, lookup]);
    expect(button(again)).toBeEnabled();
  });

  it.each([{ action: "preview" }, { step: "versions" }, { source: "other" }, { reason: "custom" },
    { upstreamStatus: "503" }, { upstreamStatus: 429 }, { reason: "dns" }, { retryAfterMs: 300 }])(
    "ignores mismatched transport fields %j", extra => {
      const failure = new ApiError({ status: 502, code: "NETWORK", message: hide,
        details: { ...details, reason: "http", upstreamStatus: 500, ...extra } });
      expect(discoveryFeedback(failure, "lookup")).toEqual({ message: expect.stringMatching(/^没有收到可核对/) });
    });
});
