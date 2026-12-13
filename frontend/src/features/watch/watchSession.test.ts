import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { groupCode, normalizeCode, type WatchReply } from "../../api/watch";
import { watchSession } from "./watchSession";

const code = "0123456789ABCDEF";
const token = "b".repeat(64);
const fetchMock = vi.fn<typeof fetch>();
const reply = (body: unknown, status = 200) => Response.json(body, { status });
const sample = () => ({
  expiresAtMs: Date.now() + 900000, sampledAtMs: Date.now(),
  items: [{ name: "松林", core: "paper", mcVersion: "1.21", state: "running",
    playersOnline: 0, playersMax: 10, tps: null, uptimeSeconds: 0 }],
});

function start(url = "https://example.org", input = code) {
  const messages: WatchReply[] = [];
  const command = watchSession(item => messages.push(item), new URL(url));
  command({ kind: "redeem", code: input });
  return { messages, command };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fetchMock.mockReset());
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("一次性看板", () => {
  it("只规范化十六进制分组，拒绝不安全地址和含登录信息的 URL", () => {
    expect(groupCode(code)).toBe("0123 4567 89AB CDEF");
    expect(normalizeCode("0123-4567 89ab\ncdEf")).toBe(code);
    for (const invalid of ["123", code + "0", code.slice(1) + "g", code + "?"]) {
      expect(start(undefined, invalid).messages).toEqual([{ kind: "ended", reason: "invalid" }]);
    }
    for (const url of ["http://example.org", "http://localhost.example.org", "https://someone@example.org"]) {
      expect(start(url).messages).toEqual([{ kind: "ended", reason: "unsafe" }]);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["http://127.0.0.1:3000", "http://[::1]", "https://example.org"])("独立请求、固定地址和字段白名单 %s", async url => {
    const snapshot = sample();
    fetchMock.mockResolvedValueOnce(reply({ token, expiresAtMs: snapshot.expiresAtMs }))
      .mockResolvedValueOnce(reply({ ...snapshot, token, items: [{ ...snapshot.items[0], port: 1234, log: token }] }));
    const { messages } = start(url, groupCode(code).toLowerCase());
    await vi.advanceTimersByTimeAsync(1);
    const policy = { credentials: "omit", redirect: "error", cache: "no-store", mode: "same-origin" };
    expect(fetchMock.mock.calls).toEqual([
      ["/api/v1/watch/redeem", expect.objectContaining({ ...policy, method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) })],
      ["/api/v1/watch/status", expect.objectContaining({ ...policy, method: "GET", headers: { Authorization: "Bearer " + token } })],
    ]);
    expect(messages).toEqual([{ kind: "started", expiresAtMs: snapshot.expiresAtMs }, { kind: "snapshot", snapshot }]);
  });

  it.each([[401, "invalid"], [429, "limited"], [503, "unavailable"], [200, "unavailable"]] as const)(
    "兑换失败 %i 不自动重试或转发响应", async (status, reason) => {
      fetchMock.mockResolvedValueOnce(reply({ token: "malformed", debug: code }, status));
      const { messages } = start();
      await vi.advanceTimersByTimeAsync(60000);
      expect(messages).toEqual([{ kind: "ended", reason }]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

  it("正常间隔、指数退避、恢复后重新计时，撤销后不再请求", async () => {
    const snapshot = sample();
    fetchMock.mockResolvedValueOnce(reply({ token, expiresAtMs: snapshot.expiresAtMs }))
      .mockResolvedValueOnce(reply(snapshot))
      .mockRejectedValueOnce(new Error(token)).mockResolvedValueOnce(reply({}, 500))
      .mockResolvedValueOnce(reply(snapshot)).mockResolvedValueOnce(reply({}, 401));
    const { messages, command } = start();
    await vi.advanceTimersByTimeAsync(9999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const wait of [10, 20]) {
      await vi.advanceTimersByTimeAsync(1);
      expect(messages.at(-1)).toEqual({ kind: "offline", retrySeconds: wait });
      await vi.advanceTimersByTimeAsync(wait * 1000 - 1);
      expect(messages.at(-1)?.kind).toBe("offline");
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(messages.at(-1)?.kind).toBe("snapshot");
    await vi.advanceTimersByTimeAsync(10000);
    expect(messages.at(-1)).toEqual({ kind: "ended", reason: "denied" });
    command({ kind: "refresh" });
    await vi.advanceTimersByTimeAsync(60000);
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(JSON.stringify(messages)).not.toContain(token);
  });

  it("手动刷新不重入，隐藏中止旧读，恢复立即读且忽略旧响应", async () => {
    let settle!: (response: Response) => void;
    const snapshot = sample();
    fetchMock.mockResolvedValueOnce(reply({ token, expiresAtMs: snapshot.expiresAtMs }))
      .mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }))
      .mockResolvedValueOnce(reply(snapshot));
    const { messages, command } = start();
    await vi.advanceTimersByTimeAsync(1);
    command({ kind: "refresh" });
    command({ kind: "pause" });
    expect(fetchMock.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(50000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    command({ kind: "resume" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    settle(reply({ ...snapshot, items: [] }));
    await vi.advanceTimersByTimeAsync(1);
    expect(messages).toHaveLength(2);
    expect(messages.at(-1)).toEqual({ kind: "snapshot", snapshot });
  });

  it("过期优先于在途请求，后续样本不能延长授权", async () => {
    fetchMock.mockResolvedValueOnce(reply({ token, expiresAtMs: Date.now() + 11000 }))
      .mockResolvedValueOnce(reply(sample())).mockImplementationOnce(() => new Promise(() => {}));
    const { messages } = start();
    await vi.advanceTimersByTimeAsync(11000);
    expect(messages.at(-1)).toEqual({ kind: "ended", reason: "expired" });
    expect(fetchMock.mock.calls[2]?.[1]?.signal?.aborted).toBe(true);
  });
});

it("限流期间手动刷新和恢复也遵守服务端要求的等待时间", async () => {
  fetchMock.mockResolvedValueOnce(reply({ token, expiresAtMs: Date.now() + 900000 }))
    .mockResolvedValueOnce(Response.json({}, { status: 429, headers: { "Retry-After": "60" } }))
    .mockResolvedValueOnce(reply(sample()));
  const { messages, command } = start();
  await vi.advanceTimersByTimeAsync(1);
  expect(messages.at(-1)).toEqual({ kind: "offline", retrySeconds: 60 });
  command({ kind: "refresh" });
  command({ kind: "pause" });
  command({ kind: "resume" });
  await vi.advanceTimersByTimeAsync(59998);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(messages.at(-1)?.kind).toBe("snapshot");
});
