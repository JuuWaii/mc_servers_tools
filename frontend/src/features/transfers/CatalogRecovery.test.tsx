import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import { ApiError, apiErrorFromResponse } from "../../api/errors";
import { JavaLibraryDownload } from "../library/JavaLibraryDownload";
import { catalogFeedback } from "./catalogFeedback";
import { CatalogRecovery } from "./CatalogRecovery";

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

const failure = (change: Record<string, unknown> = {}, status = 502) => new ApiError({
  status, code: "NETWORK_ERROR", message: "不可直接显示的上游原文",
  details: { source: "neoforge", step: "checksum", reason: "network", ...change },
});
const button = (name: string) => screen.getByRole("button", { name });
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
function client(configure = true, allowed = true) {
  const api = new ApiClient();
  const access = vi.spyOn(api, "getTransfers").mockResolvedValue({
    items: [], resumable: true, canConfigure: configure, parallelism: 2, canCheckSources: allowed ? true : undefined,
  });
  const check = vi.spyOn(api, "checkDownloadSource").mockResolvedValue({
    source: "neoforge", status: "ok", checkedAtMs: Date.now(), elapsedMs: 82,
  });
  return { api, access, check };
}

it("distinguishes the local HTTP status from the upstream response, without parsing raw text", async () => {
  const error = await apiErrorFromResponse(Response.json({ error: {
    code: "HTTP_ERROR", message: "HTTP 500", detail: { status: 500 },
    details: { source: "mojang", step: "versions", reason: "http", upstreamStatus: 404 },
  } }, { status: 502 }));
  expect(catalogFeedback(error)).toMatchObject({ name: "Mojang", step: "版本目录", hint: expect.stringContaining("HTTP 404") });
  expect(catalogFeedback(failure())?.hint).not.toContain("HTTP");
  expect(catalogFeedback(failure({ source: "adoptium" }))?.step).toContain("GitHub");
});

it.each([
  { source: "custom" }, { source: "toString" }, { step: "toString" }, { reason: "constructor" },
  { step: "https://invalid.example" }, { reason: "http" }, { reason: "http", upstreamStatus: "503" },
  { reason: "http", upstreamStatus: 429, retryAfterMs: -1 }, { reason: "http", upstreamStatus: 404, retryAfterMs: 15 },
  { reason: "network", upstreamStatus: 502 }, { retryAfterMs: 9000 },
])("rejects unknown and inconsistent feedback %j", opts => {
  expect(catalogFeedback(failure(opts))).toBeNull();
});

it("only checks the explicitly named catalog on demand and respects its cooldown", async () => {
  vi.useFakeTimers();
  const { api, check } = client();
  const retry = vi.fn();
  render(<CatalogRecovery error={failure()} api={api} retry={retry} action="重读配置" />);
  await advance(0);
  expect(screen.queryByText(/上游原文/)).toBeNull();
  expect(screen.getByText(/NeoForge · 未能读取安装器校验文件/)).toBeVisible();
  expect(check).not.toHaveBeenCalled();
  fireEvent.click(button("检查 NeoForge 目录"));
  await advance(0);
  expect(check).toHaveBeenCalledTimes(1);
  expect(check.mock.calls[0]![0]).toBe("neoforge");
  expect(screen.getByText(/Maven 版本目录可读.*82.*仅检查目录/)).toBeVisible();
  expect(button("15 秒后可重查")).toBeDisabled();
  expect(button("重读配置")).toBeEnabled();
  await advance(15000);
  expect(button("检查 NeoForge 目录")).toBeEnabled();
  expect(check).toHaveBeenCalledOnce();
  expect(retry).not.toHaveBeenCalled();
});

it("does not reissue a plan automatically after an upstream wait, or probe during it", async () => {
  vi.useFakeTimers();
  const { api, check } = client();
  const retry = vi.fn();
  render(<CatalogRecovery error={failure({ reason: "http", upstreamStatus: 503, retryAfterMs: 63_000 })}
    api={api} retry={retry} action="重读版本" />);
  await advance(0);
  expect(button("重读版本")).toBeDisabled();
  expect(button("检查 NeoForge 目录")).toBeDisabled();
  await advance(62_000);
  expect(button("重读版本")).toBeDisabled();
  await advance(1_000);
  expect(button("重读版本")).toBeEnabled();
  expect(check).not.toHaveBeenCalled();
  expect(retry).not.toHaveBeenCalled();
  fireEvent.click(button("重读版本"));
  expect(retry).toHaveBeenCalledOnce();
});

it("keeps a newly rate limited probe and the manual lookup paused for the full upstream wait", async () => {
  vi.useFakeTimers();
  const { api, check } = client();
  check.mockResolvedValueOnce({
    source: "neoforge", status: "rate-limited", elapsedMs: 18, checkedAtMs: Date.now(), retryAfterMs: 21_000,
  });
  const retry = vi.fn();
  render(<CatalogRecovery error={failure()} api={api} retry={retry} action="重查版本" />);
  await advance(0);
  fireEvent.click(button("检查 NeoForge 目录"));
  await advance(0);
  expect(screen.getByRole("status")).toHaveTextContent("来源限流");
  await advance(20_000);
  expect(button("重查版本")).toBeDisabled();
  expect(button("检查 NeoForge 目录")).toBeDisabled();
  await advance(1_000);
  expect(button("重查版本")).toBeEnabled();
  expect(button("检查 NeoForge 目录")).toBeEnabled();
  expect(retry).not.toHaveBeenCalled();
  expect(check).toHaveBeenCalledOnce();
});

it.each([[true, false], [false, true]])("does not offer a probe with incomplete rights %s %s", async (a, b) => {
  const { api, check, access } = client(a, b);
  const retry = vi.fn();
  await act(async () => { render(<CatalogRecovery error={failure()} api={api} retry={retry} action="重试" />); });
  expect(access).toHaveBeenCalledOnce();
  expect(screen.queryByRole("button", { name: /检查/ })).toBeNull();
  fireEvent.click(button("重试"));
  expect(retry).toHaveBeenCalledOnce();
  expect(check).not.toHaveBeenCalled();
});

it.each(["purpur", "folia"])("does not silently substitute a different catalog for %s", async source => {
  const { api, access } = client();
  render(<CatalogRecovery error={failure({ source, step: "builds" })} api={api} retry={vi.fn()} action="核对" />);
  expect(button("核对")).toBeVisible();
  expect(access).not.toHaveBeenCalled();
});

it("aborts an active probe on page hide and ignores its reply", async () => {
  const { api, check } = client();
  let complete!: () => void;
  check.mockImplementation(() => new Promise(resolve => { complete = () => resolve({
    source: "neoforge", status: "ok", elapsedMs: 5, checkedAtMs: Date.now(),
  }); }));
  render(<CatalogRecovery error={failure()} api={api} retry={vi.fn()} action="读取" />);
  fireEvent.click(await screen.findByRole("button", { name: "检查 NeoForge 目录" }));
  expect(button("读取")).toBeDisabled();
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  expect(check.mock.calls[0]![1].aborted).toBe(true);
  await act(async () => { complete(); });
  expect(screen.queryByText(/目录可读/)).toBeNull();
  expect(button("读取")).toBeEnabled();
});

it("removes the control if permission is revoked, without revealing the error body", async () => {
  const { api, check } = client();
  check.mockRejectedValueOnce(failure({}, 403));
  render(<CatalogRecovery error={failure()} api={api} retry={vi.fn()} action="重读" />);
  fireEvent.click(await screen.findByRole("button", { name: "检查 NeoForge 目录" }));
  expect(await screen.findByText(/当前会话无法检查来源/)).toBeVisible();
  expect(screen.queryByRole("button", { name: /检查/ })).toBeNull();
  expect(screen.queryByText(/上游原文/)).toBeNull();
});

it("repeats just the selected Java review, preserving architecture and explicit approval", async () => {
  const { api, check } = client();
  vi.spyOn(api, "javaLibraryOptions").mockResolvedValue({
    provider: "Temurin", operationId: null, majors: [17, 21], architectures: ["arm64", "x86_64"], preferredArchitecture: "arm64",
  });
  const review = vi.spyOn(api, "planJavaLibrary").mockRejectedValueOnce(failure({ source: "adoptium", step: "releases" }))
    .mockResolvedValueOnce({ plan: { provider: "Temurin", version: "21.0.1", major: 21, architecture: "arm64",
      fileName: "sample.tar.gz", size: 100, sha256: "5".repeat(64) } });
  const install = vi.spyOn(api, "installJavaLibrary");
  render(<JavaLibraryDownload api={api} reload={vi.fn()} />);
  const [java] = await screen.findAllByRole("combobox");
  fireEvent.change(java!, { target: { value: "21" } });
  fireEvent.click(button("核对 Java 发行包"));
  fireEvent.click(await screen.findByRole("button", { name: "重新核对 Java" }));
  expect(await screen.findByRole("button", { name: "下载并安装 Java" })).toBeVisible();
  expect(review.mock.calls).toEqual([[21, "arm64"], [21, "arm64"]]);
  expect(install).not.toHaveBeenCalled();
  expect(check).not.toHaveBeenCalled();
});

it("does not automatically repeat upstream lookups behind a local 5xx", async () => {
  const transport = vi.fn(async () => Response.json({ error: { code: "HTTP_ERROR", message: "busy",
    details: { source: "neoforge", step: "versions", reason: "http", upstreamStatus: 429, retryAfterMs: 7000 } } }, { status: 502 }));
  const api = new ApiClient({ fetchImpl: transport, retries: 2, retryDelayMs: 0 });
  await expect(api.listCoreVersions("neoforge")).rejects.toBeInstanceOf(ApiError);
  await expect(api.coreLibraryBuilds("neoforge", "26.3")).rejects.toBeInstanceOf(ApiError);
  await expect(api.getJavaProvisionPlan("example")).rejects.toBeInstanceOf(ApiError);
  expect(transport).toHaveBeenCalledTimes(3);
});
