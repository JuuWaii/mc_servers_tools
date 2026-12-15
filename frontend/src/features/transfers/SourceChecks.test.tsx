import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import { sourceIds, type DownloadSource, type SourceResult } from "../../api/source-checks";
import { SourceChecks } from "./SourceChecks";
import { TransfersPage } from "./TransfersPage";

const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const result = (source: DownloadSource): SourceResult => ({ source, status: "ok", checkedAtMs: Date.now(), elapsedMs: 1307 });
function fixture() {
  const client = new ApiClient();
  const check = vi.spyOn(client, "checkDownloadSource");
  const view = render(<SourceChecks client={client} />);
  click("检查下载源");
  return { check, ...view };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([{ canConfigure: true }, { canConfigure: false, canCheckSources: true as const }])(
  "hides the action without both capabilities %j", async flags => {
    const api = new ApiClient();
    vi.spyOn(api, "getTransfers").mockResolvedValue({ items: [], resumable: true, parallelism: 2 as const, ...flags });
    const check = vi.spyOn(api, "checkDownloadSource");
    await act(async () => { render(<TransfersPage api={api} />); });
    expect(screen.queryByText("检查下载源")).toBeNull();
    expect(check).not.toHaveBeenCalled();
  });

it("keeps an active check on a queue refresh, stops it when authority is lost", async () => {
  const api = new ApiClient();
  const granted = { items: [], resumable: true, parallelism: 2 as const, canConfigure: true, canCheckSources: true as const };
  const get = vi.spyOn(api, "getTransfers").mockResolvedValue(granted);
  const check = vi.spyOn(api, "checkDownloadSource").mockImplementation(() => new Promise(() => {}));
  render(<TransfersPage api={api} />);
  fireEvent.click(await screen.findByText("检查下载源"));
  click("检查 PaperMC");
  await act(async () => { fireEvent.click(screen.getByText("刷新")); });
  expect(check.mock.calls[0]![1].aborted).toBe(false);
  get.mockResolvedValue({ items: [], resumable: true, parallelism: 2 as const, canConfigure: false });
  await act(async () => { fireEvent.click(screen.getByText("刷新")); });
  expect(check.mock.calls[0]![1].aborted).toBe(true);
  expect(screen.queryByText("检查下载源")).toBeNull();
});

it("starts no requests on open and limits a batch to two in flight, even with staggered completion", async () => {
  const { check } = fixture();
  expect(check).not.toHaveBeenCalled();
  const finish: (() => void)[] = [];
  check.mockImplementation(source => new Promise(resolve => { finish.push(() => resolve(result(source))); }));
  click("全部检查");
  expect(check).toHaveBeenCalledTimes(2);
  expect(screen.getAllByText("等待中")).toHaveLength(5);
  expect(button("检查 Forge")).toBeDisabled();
  for (let i = 0; i < 7; i++) {
    await act(async () => { finish.pop()!(); });
    expect(check).toHaveBeenCalledTimes(Math.min(7, 3 + i));
  }
  expect(check.mock.calls.map(c => c[0])).toEqual(sourceIds);
  expect(screen.getByText("7 项正常 · 已检查 7 项")).toBeVisible();
  click("关闭");
  click("检查下载源");
  expect(check).toHaveBeenCalledTimes(7);
  expect(screen.getAllByText(/1307 ms/)).toHaveLength(7);
});

it.each(["stop", "close", "hidden", "unmount"])("stops dispatch and ignores late results on %s", async mode => {
  const { check, unmount } = fixture();
  const finish: (() => void)[] = [];
  check.mockImplementation(source => new Promise(resolve => { finish.push(() => resolve(result(source))); }));
  click("全部检查");
  if (mode === "stop") click("停止检查");
  if (mode === "close") { click("关闭"); click("检查下载源"); }
  if (mode === "hidden") {
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
  }
  if (mode === "unmount") unmount();
  expect(check.mock.calls.every(c => c[1].aborted)).toBe(true);
  await act(async () => { finish.forEach(fn => fn()); });
  expect(check).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(/1307 ms/)).toBeNull();
});

it("stops the batch on a refusal and clears earlier results", async () => {
  const { check } = fixture();
  check.mockResolvedValueOnce(result("mojang"));
  await act(async () => { click("检查 Mojang"); });
  check.mockRejectedValue(new ApiError({ status: 403, code: "FORBIDDEN", message: "sensitive" }));
  click("检查其余可用项");
  expect(await screen.findByRole("alert")).toHaveTextContent("本机检查权限");
  expect(screen.queryByText(/sensitive|1307 ms/)).toBeNull();
  expect(check).toHaveBeenCalledTimes(3);
});

it("uses a monotonic cooldown, only retries failed sources and respects a longer provider delay", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"] });
  const { check } = fixture();
  check.mockImplementation(async source => source === "modrinth"
    ? { ...result(source), status: "rate-limited", retryAfterMs: 63_000 }
    : source === "forge" ? { ...result(source), status: "tls" } : result(source));
  await act(async () => { click("全部检查"); });
  expect(screen.getByText("来源限流")).toBeVisible();
  expect(screen.getByText("证书异常")).toBeVisible();
  expect(button("重试异常项")).toBeDisabled();
  vi.setSystemTime(Date.now() + 3600000);
  await act(async () => vi.advanceTimersByTimeAsync(15_000).then(() => {}));
  expect(button("检查 Modrinth")).toBeDisabled();
  check.mockImplementation(async source => result(source));
  await act(async () => { click("重试异常项"); });
  expect(check).toHaveBeenCalledTimes(8);
  expect(check.mock.calls[7]![0]).toBe("forge");
  await act(async () => vi.advanceTimersByTimeAsync(48_000).then(() => {}));
  await act(async () => { click("重试异常项"); });
  expect(check.mock.calls[8]![0]).toBe("modrinth");
  expect(screen.queryByText("重试异常项")).toBeNull();
});

it("distinguishes a busy local service from throttling by a provider and hides exception messages", async () => {
  const { check } = fixture();
  check.mockRejectedValueOnce(new ApiError({ status: 429, code: "RATE_LIMITED", message: "sensitive" }))
    .mockRejectedValueOnce(new Error("sensitive"));
  await act(async () => { click("检查 Mojang"); });
  await act(async () => { click("检查 PaperMC"); });
  expect(screen.getByText("请稍候")).toBeVisible();
  expect(screen.getByText("未取得结果")).toBeVisible();
  expect(screen.queryByText(/来源限流|sensitive/)).toBeNull();
});
