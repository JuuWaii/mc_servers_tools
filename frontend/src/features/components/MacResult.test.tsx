import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import type { InstanceDetail, MacComponentAudit, MacJar, Meta } from "../../api/types";
import { ComponentAuditPanel } from "./ComponentAuditPanel";
import { ComponentsPanel } from "./ComponentsPanel";
import { macReport, MacResult, type JavaContext } from "./MacResult";

const only: MacJar = { name: "旅途-2.5", group: "intelOnly", intel: 2, arm: 0, universal: 0, unknown: 0, partial: false };
const arm: MacJar = { ...only, name: "World", group: "armOnly", arm: 1, intel: 0 };
const both: MacJar = { ...arm, name: "Echo", group: "both", arm: 0, universal: 1 };
const unknown: MacJar = { ...arm, name: null, group: "uncertain", partial: true, unknown: 1 };
function report(items: MacJar[] = [only, arm, both, unknown]): MacComponentAudit {
  const totals = { intelOnly: 0, armOnly: 0, both: 0, uncertain: 0 };
  for (const item of items) totals[item.group]++;
  return { scanned: items.length + 1, recognized: items.length + 1, skipped: 0, incomplete: !!totals.uncertain,
    issuesTotal: items.length, totals, issues: items.slice(0, 100) };
}
const button = (name: string) => screen.getByRole("button", { name });
const start = () => fireEvent.click(button("检查 Mac 架构"));
function fixture(audit = report()) {
  const api = { auditMacComponents: vi.fn<ApiClient["auditMacComponents"]>().mockResolvedValue({ audit }), auditPlugins: vi.fn() };
  const panel = (mac = true, id = "a") =>
    <ComponentAuditPanel api={api as unknown as ApiClient} mac={mac} instanceId={id} target="plugin" />;
  const ui = render(panel());
  return { ...api, rerender: (mac?: boolean, id?: string) => ui.rerender(panel(mac, id)) };
}

it("only posts an empty body, never redirects, retries automatically or accepts an archive path", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response("{}", { status: 503 }));
  const signal = new AbortController().signal;
  await expect(new ApiClient({ fetchImpl }).auditMacComponents("a/b", signal)).rejects.toMatchObject({ status: 503 });
  expect(fetchImpl).toHaveBeenCalledExactlyOnceWith("/api/v1/instances/a%2Fb/components/mac-audit",
    expect.objectContaining({ method: "POST", body: "{}", signal, cache: "no-store", redirect: "error" }));
});

it.each(["paper", "fabric", "neoforge", "forge", "purpur", "folia"])("requires a local capability on %s, including an empty inventory", async core => {
  const instance = { id: "server", state: "stopped", core: { type: core }, mcVersion: "1.21.4" } as InstanceDetail;
  const api = {
    listComponents: vi.fn(async () => ({ components: [], restartRequired: false })),
    getImportedComponentInventory: vi.fn(async () => ({ imported: null })),
    auditMacComponents: vi.fn(async () => ({ audit: report([]) })),
  };
  const page = (enabled: boolean) => <ComponentsPanel api={api as unknown as ApiClient} instance={instance}
    meta={{ canOperateInstances: true, capabilities: { macComponentAudit: enabled, fabricAudit: true, pluginAudit: true,
      forgeAudit: true, components: { list: true } } } as Meta} onNotify={vi.fn()} />;
  const ui = render(page(false));
  await screen.findByText("开服前检查");
  expect(screen.queryByRole("button", { name: "检查 Mac 架构" })).toBeNull();
  ui.rerender(page(true));
  expect(api.auditMacComponents).not.toHaveBeenCalled();
  start();
  await screen.findByText("未发现 Mac 原生库");
  expect(api.auditMacComponents).toHaveBeenCalledTimes(1);
  ui.rerender(page(false));
  expect(screen.queryByText("未发现 Mac 原生库")).toBeNull();
});

it("distinguishes Intel, Apple, mixed and unknown archives and returns focus on close", async () => {
  const { auditPlugins } = fixture();
  start();
  const list = within(await screen.findByRole("list", { name: "Mac 原生库" }));
  expect(list.getAllByRole("listitem")).toHaveLength(4);
  expect(list.getByText("旅途-2.5")).toBeVisible();
  expect(list.getByText("文件名已隐藏")).toBeVisible();
  expect(list.getByText("Intel x86_64 × 2")).toBeVisible();
  expect(list.getByText("通用库 × 1")).toBeVisible();
  expect(screen.getByText(/检查不完整/)).toBeVisible();
  expect(auditPlugins).not.toHaveBeenCalled();
  fireEvent.click(button("收起"));
  expect(button("检查 Mac 架构")).toHaveFocus();
  expect(screen.queryByText("旅途-2.5")).toBeNull();
});

it("shares the pending slot, aborts and ignores late results after permission or target changes", async () => {
  const { auditMacComponents, auditPlugins, rerender } = fixture();
  for (const revoke of [true, false]) {
    let resolve!: (value: { audit: MacComponentAudit }) => void;
    auditMacComponents.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    start();
    fireEvent.click(button("检查插件"));
    fireEvent.click(button("正在检查架构…"));
    expect(auditPlugins).not.toHaveBeenCalled();
    const signal = auditMacComponents.mock.calls.at(-1)![1];
    rerender(!revoke, revoke ? "a" : "b");
    expect(signal.aborted).toBe(true);
    await act(async () => resolve({ audit: report() }));
    expect(screen.queryByText("旅途-2.5")).toBeNull();
    rerender(true, "a");
  }
  expect(auditMacComponents).toHaveBeenCalledTimes(2);
});

it("filters and pages a capped report without changing total counts", async () => {
  fixture(report([only, ...Array.from({ length: 103 }, (_, i) => ({ ...arm, name: "A" + i }))]));
  start();
  await screen.findByText(/共 104 个文件/);
  fireEvent.click(button("下一页"));
  expect(screen.getByText("A7")).toBeVisible();
  fireEvent.click(button("仅 Intel 1"));
  expect(screen.queryByText("A7")).toBeNull();
  expect(screen.getByText("旅途-2.5")).toBeVisible();
});

it("rejects malformed summaries and never renders paths, internal errors or untrusted labels", async () => {
  const base = report([only]);
  for (const patch of [{ group: "both" }, { arm: -1 }, { intel: 0 }, { name: "a/PRIVATE" }, { name: "A\u202ePRIVATE" }]) {
    expect(() => macReport({ ...base, issues: [{ ...only, ...patch } as MacJar] })).toThrow();
  }
  for (const patch of [{ issues: [] }, { scanned: 1 }, { skipped: -3 }, { incomplete: false, skipped: 1, scanned: 3 }]) {
    expect(() => macReport({ ...base, ...patch })).toThrow();
  }
  const { auditMacComponents } = fixture();
  auditMacComponents.mockRejectedValueOnce(new Error("PRIVATE"));
  start();
  expect(await screen.findByRole("alert")).not.toHaveTextContent("PRIVATE");
  fireEvent.click(button("重试 Mac 检查"));
  await screen.findByText("旅途-2.5");
});

it("compares the running snapshot separately from the next launch and links to this instance", () => {
  const java = { id: "test", state: "running", javaBindingRunning: { arch: "amd64" },
    javaBinding: { arch: "aarch64", absPath: "/PRIVATE" } } as JavaContext;
  const { rerender } = render(<MacResult audit={report()} java={java} />);
  expect(screen.getByText(/运行中 Java/)).toHaveTextContent("x86_64");
  expect(screen.getByText(/下次启动/)).toHaveTextContent("arm64");
  expect(screen.getByText(/使用 arm64 时/)).toHaveTextContent("仅含 Intel 库的 1 个文件");
  expect(screen.getByText(/使用 x86_64 时/)).toHaveTextContent("仅含 Apple 芯片库的 1 个文件");
  expect(screen.getByRole("link", { name: "查看 Java 绑定" }).getAttribute("href")).toContain("#/instance/test/overview");
  expect(document.body.textContent).not.toContain("PRIVATE");
  rerender(<MacResult audit={report()} java={{ ...java, javaBindingRunning: null }} />);
  expect(screen.getByText(/运行中 Java/)).toHaveTextContent("架构未知");
  expect(screen.queryByText(/使用 x86_64 时/)).toBeNull();
  const list = within(screen.getByRole("list", { name: "Mac 原生库" }));
  expect(list.getByText("仅 Intel")).toHaveAttribute("data-kind", "review");
  expect(list.getByText("仅 Apple 芯片")).toHaveAttribute("data-kind", "neutral");
  rerender(<MacResult audit={report()} java={{ ...java, state: "stopped",
    javaBinding: { ...java.javaBinding!, needsRebind: true } }} />);
  expect(screen.queryByText(/运行中 Java/)).toBeNull();
  expect(screen.getByText(/下次启动/)).toHaveTextContent("需重新绑定");
  expect(list.getByText("仅 Intel")).toHaveAttribute("data-kind", "neutral");
  expect(screen.queryByText(/使用 arm64 时/)).toBeNull();
  expect(screen.queryByText(/使用 x86_64 时/)).toBeNull();
});

it("never prints unrecognised values from a legacy Java snapshot", () => {
  const java = { id: "test", state: "running", javaBindingRunning: { arch: "/PRIVATE" },
    javaBinding: { arch: "universal" } } as JavaContext;
  render(<MacResult audit={report()} java={java} />);
  expect(screen.getAllByText("架构未知")).toHaveLength(2);
  expect(document.body.textContent).not.toContain("PRIVATE");
  expect(document.body.textContent).not.toContain("universal");
});
