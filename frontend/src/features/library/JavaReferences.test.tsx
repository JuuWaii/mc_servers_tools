import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import type { RuntimeRecord, RuntimeReferences } from "../../api/types";
import { LibraryPage } from "./LibraryPage";

const record: RuntimeRecord = {
  id: "managed-temurin-21", vendor: "Temurin", version: "21.0.5", arch: "x86_64", major: 21, kind: "managed",
  state: "active", absPath: "/example/bin/java", refCount: 4, activeRefCount: 2,
  needsRebind: true, rebindReason: "请选择原生架构。",
};
function refs(n = 3): RuntimeReferences {
  return { runtimeId: record.id, total: n, items: Array.from({ length: Math.min(100, n) }, (_, i) => ({
    instanceId: "00000000-1111-4111-8111-" + String(i).padStart(12, "0"),
    name: "松林岛 " + i, mcVersion: "1.21.4", configured: i !== 1, running: i !== 0,
  })) };
}
const options = { majors: [17, 21], preferredArchitecture: "arm64", architectures: ["arm64", "x86_64"], operationId: null };
function show(overrides: Record<string, unknown> = {}, item = record) {
  const api = {
    listRuntimes: vi.fn(async () => ({ items: [item], canManage: true, canDownload: true, canViewReferences: true })),
    runtimeReferences: vi.fn(async () => refs()), javaLibraryOptions: vi.fn(async () => options),
    planJavaLibrary: vi.fn(async () => ({ plan: { provider: "Temurin", version: "17.0.12", major: 17, architecture: "x86_64", size: 72 } })),
    installJavaLibrary: vi.fn(), previewRuntimeDelete: vi.fn(), ...overrides,
  };
  const view = render(<LibraryPage section="runtimes" api={api as unknown as ApiClient} meta={null} onNotify={vi.fn()} />);
  return { api, view };
}
const button = (name: string) => screen.getByRole("button", { name });
const major = () => screen.getByRole("combobox", { name: "Java 主版本" });
const arch = () => screen.getByRole("combobox", { name: "macOS 架构" });

it("loads references on request, links to binding details and leaves GC and installation alone", async () => {
  const { api } = show();
  const user = userEvent.setup();
  const trigger = await screen.findByRole("button", { name: "查看引用实例" });
  expect(api.runtimeReferences).not.toHaveBeenCalled();
  await user.click(trigger);
  const box = await screen.findByRole("dialog");
  expect(api.runtimeReferences).toHaveBeenCalledWith(record.id, expect.any(AbortSignal));
  expect(within(box).getByText("3 个实例正在引用")).toBeVisible();
  expect(within(box).getByText("下次启动")).toBeVisible();
  expect(within(box).getByText("仅当前进程")).toBeVisible();
  expect(within(box).getByText("当前进程和下次启动")).toBeVisible();
  expect(within(box).getAllByRole("link")[1]).toHaveAttribute("href", "#/instance/" + refs().items[1]!.instanceId + "/overview/java");
  expect(box.textContent).not.toContain(record.absPath);
  api.runtimeReferences.mockResolvedValueOnce(refs(0));
  await user.click(button("重新查看"));
  expect(await screen.findByText("未查到当前引用")).toBeVisible();
  expect(within(box).queryByRole("link")).toBeNull();
  await user.keyboard("{Escape}");
  expect(trigger).toHaveFocus();
  expect(api.previewRuntimeDelete).not.toHaveBeenCalled();
  expect(api.installJavaLibrary).not.toHaveBeenCalled();
});

it("filters large reference lists locally, preserving the server limit", async () => {
  const { api } = show({ runtimeReferences: vi.fn(async () => refs(111)) });
  fireEvent.click(await screen.findByRole("button", { name: "查看引用实例" }));
  const box = within(screen.getByRole("dialog"));
  const input = await box.findByRole("searchbox");
  expect(box.getByText(/只显示前 100/)).toBeVisible();
  expect(box.getAllByRole("link")).toHaveLength(8);
  fireEvent.click(box.getByText(/继续查看/));
  expect(box.getAllByRole("link")).toHaveLength(16);
  fireEvent.change(input, { target: { value: "松林岛 92" } });
  expect(box.getAllByRole("link")).toHaveLength(1);
  expect(box.getByText("松林岛 92")).toBeVisible();
  expect(api.runtimeReferences).toHaveBeenCalledTimes(1);
});

it("rejects mismatched, invalid and ambiguous references without echoing the response", async () => {
  const bad = { ...refs().items[0]!, name: "/private/text" };
  const read = vi.fn()
    .mockResolvedValueOnce({ ...refs(), runtimeId: "foreign" })
    .mockResolvedValueOnce({ ...refs(), items: [bad] })
    .mockResolvedValueOnce({ ...refs(2), items: [bad, bad] })
    .mockResolvedValueOnce({ ...refs(1), items: [{ ...bad, instanceId: "#/foreign" }] })
    .mockResolvedValueOnce({ ...refs(1), items: [{ ...bad, configured: false, running: false }] })
    .mockRejectedValueOnce(new Error("private session"));
  show({ runtimeReferences: read });
  fireEvent.click(await screen.findByRole("button", { name: "查看引用实例" }));
  for (let i = 0; i < 6; i++) {
    if (i) fireEvent.click(button("重新查看"));
    expect(await screen.findByRole("alert")).toHaveTextContent("读不到引用实例");
    const box = screen.getByRole("dialog");
    expect(box.textContent).not.toContain("private");
    expect(within(box).queryByRole("link")).toBeNull();
  }
  expect(read).toHaveBeenCalledTimes(6);
});

it("aborts on close and does not show a late result to another session", async () => {
  let release!: (value: RuntimeReferences) => void;
  const request = vi.fn((_id: string, _signal: AbortSignal) => new Promise<RuntimeReferences>(resolve => { release = resolve; }));
  const { view } = show({ runtimeReferences: request });
  fireEvent.click(await screen.findByRole("button", { name: "查看引用实例" }));
  fireEvent.click(button("关闭"));
  expect(request.mock.calls[0]?.[1].aborted).toBe(true);
  const oldApi = { listRuntimes: async () => ({ items: [record], canManage: true }) };
  view.rerender(<LibraryPage section="runtimes" api={oldApi as ApiClient} meta={null} onNotify={vi.fn()} />);
  await act(async () => { release(refs()); });
  expect(screen.queryByText("查看引用实例")).toBeNull();
  expect(screen.queryByText("松林岛 1")).toBeNull();
});

it("moves focus to the matching native major, invalidating a previously checked download without fetching again", async () => {
  const { api } = show();
  await screen.findByText("请选择原生架构。");
  await screen.findByRole("combobox", { name: "Java 主版本" });
  fireEvent.change(major(), { target: { value: "17" } });
  fireEvent.change(arch(), { target: { value: "x86_64" } });
  fireEvent.click(button("核对 Java 发行包"));
  await screen.findByRole("button", { name: "下载并安装 Java" });
  fireEvent.click(button("选择官方 Java"));
  expect(major()).toHaveFocus();
  expect(major()).toHaveValue("21");
  expect(arch()).toHaveValue("arm64");
  expect(screen.queryByText("下载并安装 Java")).toBeNull();
  expect(api.planJavaLibrary).toHaveBeenCalledTimes(1);
  expect(api.installJavaLibrary).not.toHaveBeenCalled();
  expect(screen.getByText(/已选相同主版本 Java 21/)).toBeVisible();
  fireEvent.change(major(), { target: { value: "17" } });
  expect(screen.queryByText(/已选相同主版本/)).toBeNull();
});

it("does not guess a major or replace an active selection during a pending check", async () => {
  let finish!: (value: unknown) => void;
  const check = vi.fn(() => new Promise(resolve => { finish = resolve; }));
  show({ planJavaLibrary: check }, { ...record, major: undefined });
  await screen.findByRole("combobox", { name: "Java 主版本" });
  fireEvent.click(button("选择官方 Java"));
  expect(major()).toHaveValue("");
  expect(screen.getByText(/没有可直接匹配/)).toBeVisible();
  fireEvent.change(major(), { target: { value: "17" } });
  fireEvent.change(arch(), { target: { value: "x86_64" } });
  fireEvent.click(button("核对 Java 发行包"));
  fireEvent.click(button("选择官方 Java"));
  expect(screen.getByText(/已保留当前选择/)).toBeVisible();
  expect(arch()).toHaveValue("x86_64");
  expect(major()).toHaveValue("17");
  await act(async () => { finish({ plan: null }); });
  await waitFor(() => expect(major()).toBeEnabled());
});

it("reads the runtime ID as one path segment and forwards cancellation", async () => {
  const send = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json(refs()));
  const api = new ApiClient({ tokenProvider: () => "fixture", fetchImpl: send });
  const task = new AbortController();
  expect((await api.runtimeReferences("managed/one?", task.signal)).total).toBe(3);
  expect(String(send.mock.calls[0]![0])).toMatch(/\/runtimes\/managed%2Fone%3F\/references$/);
  expect(send.mock.calls[0]![1]?.method).toBe("GET");
  expect(send.mock.calls[0]![1]?.signal).toBeDefined();
});
