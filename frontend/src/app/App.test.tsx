import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "./App";

const loadManagement = vi.hoisted(() => vi.fn());
vi.mock("../api/client", async original => {
  loadManagement();
  return original();
});

const meta = {
  canOperateInstances: true, canPrepareCore: true,
  capabilities: { events: { sse: false }, instances: { create: true }, startupEligibility: true, instanceTasks: true },
};
const denied = () => Response.json({ error: { code: "UNAUTHORIZED" } }, { status: 401 });

afterEach(() => {
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
  localStorage.removeItem("mc001.recentInstances");
  localStorage.removeItem("mc001.theme");
});

it("keeps the first creation dialog and keyboard search usable without a management client", async () => {
  const user = userEvent.setup();
  vi.stubGlobal("fetch", async (path: string) => {
    if (path === "/health") return Response.json({ app: "mc001-backend" });
    if (path === "/api/v1/meta") return Response.json(meta);
    return Response.json({ items: [] });
  });
  render(<App />);
  await screen.findByText("创建你的第一台服务器");
  expect(document.querySelector("[data-idle-home]")).toBeNull();
  expect(screen.getByRole("list", { name: "首次开服流程" })).toBeVisible();
  const create = screen.getByRole("button", { name: "新建实例" });
  await user.click(create);
  await user.selectOptions(screen.getByLabelText("核心"), "fabric");
  await user.keyboard("{Control>}k{/Control}{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(create).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(screen.getByLabelText("核心")).toHaveValue("fabric");
  await user.keyboard("{Escape}{Control>}k{/Control}");
  expect(screen.getByRole("combobox", { name: "搜索实例或页面" })).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(create).toHaveFocus();
});

it("marks only an unedited local home as eligible to release after closing", async () => {
  const user = userEvent.setup();
  vi.stubGlobal("fetch", async (path: string) => {
    if (path === "/health") return Response.json({ app: "mc001-backend" });
    if (path === "/api/v1/meta") return Response.json({ ...meta, localSession: true });
    return Response.json({ items: [] });
  });
  render(<App />);
  const ready = () => document.querySelector('[data-idle-home="ready"] [data-idle-list="ready"]');
  expect(ready()).toBeNull();
  await screen.findByText("创建你的第一台服务器");
  expect(ready()).toBeVisible();
  await user.keyboard("{Control>}k{/Control}");
  expect(ready()).toBeNull();
  await user.keyboard("{Escape}");
  expect(ready()).toBeVisible();
  const create = screen.getByRole("button", { name: "新建实例" });
  await user.click(create);
  expect(ready()).toBeNull();
  await user.selectOptions(screen.getByLabelText("核心"), "fabric");
  await user.keyboard("{Escape}");
  expect(ready()).toBeNull();
  await user.click(create);
  await user.selectOptions(screen.getByLabelText("核心"), "paper");
  await user.keyboard("{Escape}");
  expect(ready()).toBeVisible();
});

it("can release a deferred first list behind the lock screen but never an error page", async () => {
  let hidden = true;
  const visibility = vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  let lists = 0;
  vi.stubGlobal("fetch", async (path: string) => {
    if (path === "/health") return Response.json({ app: "mc001-backend" });
    if (path === "/api/v1/meta") return Response.json({ ...meta, localSession: true });
    if (path === "/api/v1/instances?limit=200") lists++;
    return Response.json({ error: { code: "UNAVAILABLE", message: "实例列表读取失败" } }, { status: 503 });
  });
  try {
    render(<App />);
    const ready = () => document.querySelector("[data-idle-home] [data-idle-list]");
    await screen.findByText("正在加载实例列表");
    expect(lists).toBe(0);
    expect(ready()).toBeInTheDocument();
    hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    await screen.findByText(/实例列表读取失败/);
    expect(lists).toBe(2); // The list request retries a 503 once.
    expect(ready()).toBeNull();
  } finally {
    visibility.mockRestore();
  }
});

it("loads management on keyboard navigation and reuses only the code across sessions", async () => {
  const user = userEvent.setup();
  const calls: string[] = [];
  let secondSession = false;
  const signIn = async (credential: string) => {
    const login = screen.queryByRole("button", { name: "会话令牌" });
    if (login) await user.click(login);
    await user.type(screen.getByLabelText("会话令牌"), credential + "{Enter}");
  };
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    calls.push(path);
    if (path === "/health") return Response.json({ app: "mc001-backend" });
    const credential = secondSession ? "another-test-session" : "synthetic-session-only";
    if (new Headers(init.headers).get("Authorization") !== `Bearer ${credential}`) return denied();
    if (path === "/api/v1/meta") return Response.json(secondSession
      ? { ...meta, canOperateInstances: false, capabilities: { ...meta.capabilities, instanceTasks: false } }
      : meta);
    if (path === "/api/v1/instances?limit=200") return Response.json({ items: [{
      id: secondSession ? "b" : "a", name: secondSession ? "只读岛" : "测试岛",
      core: "fabric", mcVersion: "1.21", state: "stopped",
    }] });
    return Response.json({ error: { code: "NOT_FOUND", message: "模拟实例已移除" } }, { status: 404 });
  });
  render(<App />);
  await screen.findByText("登录控制台");
  expect(calls.sort()).toEqual(["/api/v1/meta", "/health"]);
  await signIn("synthetic-session-only");
  const row = within((await screen.findByRole("button", { name: "测试岛" })).closest("li")!);
  expect(row.queryByRole("button", { name: /玩家与终端/ })).toBeNull();
  expect(loadManagement).not.toHaveBeenCalled();
  row.getByRole("button", { name: "打开 测试岛 的任务记录" }).focus();
  await user.keyboard("{Enter}");
  await screen.findByText(/模拟实例已移除/, {}, { timeout: 3000 });
  expect(calls).toContain("/api/v1/instances/a");
  expect(location.hash).toBe("#/instance/a/tasks");
  expect(loadManagement).toHaveBeenCalledOnce();
  await user.click(screen.getByRole("button", { name: "实例概览" }));
  await screen.findByRole("button", { name: "测试岛" });
  secondSession = true;
  await user.click(screen.getByRole("button", { name: "刷新" }));
  await screen.findByText("登录控制台");
  expect(screen.queryByRole("main")).toBeNull();
  await signIn("another-test-session");
  const restricted = await screen.findByRole("button", { name: "只读岛" });
  expect(screen.queryByText("测试岛")).toBeNull();
  expect(screen.queryByRole("button", { name: /任务记录/ })).toBeNull();
  expect(screen.getByRole("button", { name: "新建实例" })).toBeDisabled();
  await user.click(restricted);
  await screen.findByText(/模拟实例已移除/);
  expect(calls).toContain("/api/v1/instances/b");
  expect(loadManagement).toHaveBeenCalledOnce();
  expect(JSON.stringify(localStorage)).not.toMatch(/synthetic-session-only|another-test-session/);
});
