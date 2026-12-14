import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { PackShare } from "../../api/pack-share-admin";
import type { InstanceDetail } from "../../api/types";
import { ClientPack } from "./ClientPack";
import { PackShareDialog } from "./PackShareDialog";

const instance = { id: "private-instance", name: "私人实例", mcVersion: "1.21.4", core: { type: "vanilla" } } as InstanceDetail;
const plan = { ready: true as const, dependencies: { minecraft: "1.21.4" }, versionId: "a".repeat(64), configuredOnly: false,
  imported: false, mods: [], excluded: 0, downloadBytes: 0 };
const code = "BP1" + "-ABCD".repeat(6);
function item(fields: Partial<PackShare> = {}): PackShare {
  const createdAtMs = Date.now();
  return { id: "b".repeat(32), versionId: plan.versionId, sha256: "c".repeat(64),
    createdAtMs, expiresAtMs: createdAtMs + 900000, size: 1024, ...fields };
}
const button = (name: string) => screen.getByRole("button", { name });
const click = async (name: string) => act(async () => { fireEvent.click(button(name)); });
const issued = () => !!document.querySelector(".pack-share__code");
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

function client() {
  const current = item();
  return {
    listPackShares: vi.fn<ApiClient["listPackShares"]>().mockResolvedValue({ items: [] }),
    createPackShare: vi.fn<ApiClient["createPackShare"]>().mockResolvedValue({ code, item: current }),
    revokePackShare: vi.fn<ApiClient["revokePackShare"]>().mockResolvedValue({ revoked: true }),
  };
}
async function mount(mock = client()) {
  const onPlan = vi.fn();
  const view = render(<PackShareDialog api={mock as unknown as ApiClient} instance={instance} plan={plan} onPlan={onPlan} onClose={vi.fn()} />);
  await act(async () => {});
  return { ...mock, ...view, onPlan };
}

it("lazy-loads only after a local administrator opens sharing, pins a checked plan and separates both clipboard paths", async () => {
  const user = userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const path = "/api/v1/instances/" + instance.id;
  const calls: { url: string; method?: string; body?: BodyInit | null }[] = [];
  const current = item();
  let listed = false;
  const api = new ApiClient({ tokenProvider: () => "private-token", fetchImpl: async (url, init) => {
    if (url === path) return json({ instance });
    expect(init?.cache).toBe("no-store");
    expect(init?.redirect).toBe("error");
    calls.push({ url: String(url), method: init?.method, body: init?.body });
    if (url === path + "/client-pack") return json(plan);
    if (init?.method === "POST") { listed = true; return json({ item: current, code }, 201); }
    if (init?.method === "DELETE") return json({ revoked: true });
    return json({ items: listed ? [{ ...current, code }] : [] });
  } });
  const detail = (await api.getInstance(instance.id)).instance;
  const view = render(<ClientPack instance={detail} />);
  expect(screen.queryByText("分享给玩家")).toBeNull();
  expect(button("下载客户端包")).toBeEnabled();
  view.rerender(<ClientPack instance={detail} shareApi={api} />);
  expect(calls).toEqual([]);
  await user.click(button("分享给玩家"));
  await screen.findByText("暂无有效分享。");
  expect(calls).toHaveLength(1);
  await user.click(button("核对清单"));
  expect(calls).toHaveLength(2);
  expect(screen.getByText(/实例更新不会替换旧分享/)).toBeVisible();
  await user.click(button("确认生成领取码"));
  expect(issued()).toBe(true);
  await user.click(button("复制领取说明"));
  const text = copy.mock.calls[0]![0];
  expect(text).toContain("/app/#get-pack");
  expect(text).not.toMatch(/private|私人|BP1|localhost|127\.0\.0\.1|https?:\/\//i);
  await user.click(button("复制领取码"));
  expect(copy.mock.calls[1]![0] === code).toBe(true);
  expect(screen.queryByText("已复制领取说明")).toBeNull();
  expect(screen.getByText("已复制领取码")).toBeVisible();
  await user.keyboard("{Escape}");
  expect(button("分享给玩家")).toHaveFocus();
  expect(issued()).toBe(false);
  await user.click(button("分享给玩家"));
  expect(issued()).toBe(false);
  expect(document.body.innerText ?? document.body.textContent).not.toMatch(/BP1-/);
  await user.click(button("撤销"));
  expect(calls).toHaveLength(4);
  await user.click(button("确认撤销"));
  expect(screen.getByText("已撤销领取码。")).toBeVisible();
  expect(calls).toEqual([
    { url: path + "/pack-shares", method: "GET" },
    { url: path + "/client-pack", method: "GET" },
    { url: path + "/pack-shares", method: "POST", body: JSON.stringify({ versionId: plan.versionId, confirm: true }) },
    { url: path + "/pack-shares", method: "GET" },
    { url: path + "/pack-shares/" + current.id, method: "DELETE" },
  ]);
  expect([location.href, JSON.stringify(localStorage), JSON.stringify(sessionStorage)].join("")).not.toMatch(/BP1-/);
});

it("clears the displayed code independently of its frozen snapshot and keeps older versions revocable", async () => {
  const api = client();
  api.listPackShares.mockResolvedValue({ items: [item({ id: "d".repeat(32), versionId: "e".repeat(64) })] });
  await mount(api);
  expect(screen.getByText(/其他版本/)).toBeVisible();
  await click("确认生成领取码");
  await click("清除显示");
  expect(issued()).toBe(false);
  expect(screen.getAllByText("撤销")).toHaveLength(2);
  fireEvent.click(screen.getAllByText("撤销")[1]!);
  await click("返回");
  expect(api.revokePackShare).not.toHaveBeenCalled();
  fireEvent.click(screen.getAllByText("撤销")[1]!);
  await click("确认撤销");
  expect(api.revokePackShare).toHaveBeenCalledExactlyOnceWith(instance.id, "d".repeat(32), expect.any(AbortSignal));
  expect(screen.queryByText(/其他版本/)).toBeNull();
});

it("expires the visible code, fallback and list at the deadline without sending an extra request", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("private")) } });
  const api = await mount();
  await click("确认生成领取码");
  await click("复制领取码");
  expect(screen.getByText(/请手动复制领取码/)).toBeVisible();
  expect(document.querySelector(".pack-share__code")).toHaveFocus();
  await click("复制领取说明");
  expect(screen.queryByText(/请手动复制领取码/)).toBeNull();
  expect(screen.getByText(/请手动复制领取说明/)).toBeVisible();
  expect(document.body.textContent).not.toContain("private");
  await act(async () => { await vi.advanceTimersByTimeAsync(900000); });
  expect(document.body.textContent).not.toMatch(/BP1-/);
  expect(screen.queryByText("撤销")).toBeNull();
  expect(screen.getByText(/刚生成的领取码已过期/)).toBeVisible();
  expect(api.listPackShares).toHaveBeenCalledOnce();
});

it("forgets a claimed or revoked code on refresh", async () => {
  await mount();
  await click("确认生成领取码");
  expect(issued()).toBe(true);
  await click("刷新列表");
  expect(issued()).toBe(false);
  expect(screen.getByText("暂无有效分享。")).toBeVisible();
});

it.each(["switch", "revoke", "close"])("aborts and ignores a late POST on %s without replay", async mode => {
  const mock = client();
  const api = mock as unknown as ApiClient;
  let finish!: () => void;
  mock.createPackShare.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ code, item: item() });
  }));
  const ready = new ApiClient({ fetchImpl: async url => String(url).endsWith("/client-pack") ? json(plan) : json({ instance }) });
  const detail = (await ready.getInstance(instance.id)).instance;
  const view = render(<ClientPack shareApi={api} instance={detail} />);
  await click("查看清单");
  await click("分享给玩家");
  await screen.findByText("暂无有效分享。");
  const issue = button("确认生成领取码");
  fireEvent.click(issue);
  fireEvent.click(issue);
  expect(mock.createPackShare).toHaveBeenCalledOnce();
  if (mode === "switch") view.rerender(<ClientPack shareApi={api} instance={{ ...detail, id: "other" }} />);
  if (mode === "revoke") view.rerender(<ClientPack instance={detail} />);
  if (mode === "close") await click("关闭");
  expect(mock.createPackShare.mock.calls[0]![2].aborted).toBe(true);
  await act(async () => finish());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(issued()).toBe(false);
  expect(mock.createPackShare).toHaveBeenCalledOnce();
});

it.each([["NETWORK", "网络"], ["BUSY", "稍后"]] as const)(
  "keeps the reviewed version after %s and sends a new confirmation only on click", async (reason, hint) => {
    const posts: unknown[] = [];
    const api = new ApiClient({ retries: 4, fetchImpl: async (_, init) => {
      if (init?.method === "GET") return json({ items: [item({ id: "e".repeat(32) })] });
      posts.push(init?.body);
      if (posts.length === 1) return json({ error: {
        code: "CONFLICT", details: { code: reason }, message: "/private/token",
      } }, 409);
      return json({ code, item: item() }, 201);
    } });
    const onPlan = vi.fn();
    render(<PackShareDialog api={api} instance={instance} plan={plan} onPlan={onPlan} onClose={vi.fn()} />);
    await screen.findByText("撤销");
    await click("确认生成领取码");
    const body = JSON.stringify({ versionId: plan.versionId, confirm: true });
    expect(posts).toEqual([body]);
    expect(screen.getByRole("alert")).toHaveTextContent("未生成领取码");
    expect(screen.getByRole("alert")).toHaveTextContent(hint);
    expect(document.body.textContent).not.toMatch(/private|BP1-|重新核对/);
    expect(onPlan).not.toHaveBeenCalled();
    expect(button("撤销")).toBeEnabled();
    expect(button("确认生成领取码")).toBeEnabled();
    await click("确认生成领取码");
    expect(posts).toEqual([body, body]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(issued()).toBe(true);
    expect(screen.getAllByText("撤销")).toHaveLength(2);
  });

it("requires a fresh review after a retry detects a different version", async () => {
  const api = await mount();
  for (const details of [{ code: "NETWORK" }, undefined]) {
    api.createPackShare.mockRejectedValueOnce(new ApiError({
      status: 409, code: "CONFLICT", details, message: "private",
    }));
    await click("确认生成领取码");
  }
  expect(api.onPlan).toHaveBeenCalledExactlyOnceWith(undefined);
  expect(screen.getByRole("alert")).toHaveTextContent("重新核对");
  expect(issued()).toBe(false);
});

it("does not treat an interrupted POST as a failed upstream check", async () => {
  const api = await mount();
  api.createPackShare.mockRejectedValueOnce(new TypeError("NETWORK /private/token"));
  await click("确认生成领取码");
  expect(screen.getByRole("alert")).toHaveTextContent("请先刷新列表");
  expect(screen.getByRole("alert")).not.toHaveTextContent(/未生成领取码|private/);
  expect(button("确认生成领取码")).toBeDisabled();
  await click("刷新列表");
  expect(api.createPackShare).toHaveBeenCalledOnce();
  expect(button("确认生成领取码")).toBeEnabled();
});

it.each([[409, "重新核对"], [403, "本机管理员"], [404, "后台是否支持"], [429, "分享上限"], [503, "后台繁忙"]] as const)(
  "handles %i with bounded local guidance, never displaying server text", async (status, hint) => {
    const api = await mount();
    api.createPackShare.mockRejectedValueOnce(new ApiError({ status, code: "FAIL", message: "/private/token" }));
    await click("确认生成领取码");
    expect(screen.getByRole("alert")).toHaveTextContent(hint);
    expect(screen.getByRole("alert")).not.toHaveTextContent("private");
    if (status === 409) expect(api.onPlan).toHaveBeenCalledWith(undefined);
    else expect(button("确认生成领取码")).toBeDisabled();
    expect(issued()).toBe(false);
  });

it.each(["invalid-code", "version", "size", "expired", "id", "checksum"])("rejects invalid issue metadata %s", async field => {
  const api = await mount();
  const data = item();
  if (field === "version") data.versionId = "f".repeat(64);
  if (field === "expired") { data.createdAtMs -= 900001; data.expiresAtMs -= 900001; }
  if (field === "id") data.id = "../private";
  if (field === "checksum") data.sha256 = "private";
  if (field === "size") data.size = 4194305;
  api.createPackShare.mockResolvedValueOnce({ item: data, code: field === "invalid-code" ? "/private/token" : code });
  await click("确认生成领取码");
  expect(screen.getByRole("alert")).toHaveTextContent("未能确认操作结果");
  expect(document.body.textContent).not.toMatch(/private|BP1-/);
  expect(within(screen.getByRole("region", { name: "未领取的分享" })).queryByRole("button", { name: "撤销" })).toBeNull();
});

it("never retries a lost response and rejects invalid write references locally", async () => {
  const fetchImpl = vi.fn().mockRejectedValue(new TypeError("offline"));
  const api = new ApiClient({ fetchImpl, retries: 4 });
  const signal = new AbortController().signal;
  await expect(api.createPackShare("a/b", "wrong", signal)).rejects.toThrow();
  await expect(api.revokePackShare("a/b", "../x", signal)).rejects.toThrow();
  expect(fetchImpl).not.toHaveBeenCalled();
  await expect(api.createPackShare("a/b", plan.versionId, signal)).rejects.toThrow();
  expect(fetchImpl).toHaveBeenCalledExactlyOnceWith("/api/v1/instances/a%2Fb/pack-shares",
    expect.objectContaining({ method: "POST", signal, redirect: "error" }));
});

it("shows only valid unclaimed metadata, respects the cap and rechecks on returning to the page", async () => {
  const api = client();
  const rows = Array.from({ length: 8 }, (_, index) => item({ id: String(index).repeat(32) }));
  api.listPackShares.mockResolvedValueOnce({ items: rows }).mockResolvedValueOnce({ items: rows.slice(0, 7) });
  await mount(api);
  expect(screen.getAllByText("撤销")).toHaveLength(8);
  expect(button("确认生成领取码")).toBeDisabled();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  expect(api.listPackShares).toHaveBeenCalledOnce();
  hidden.mockReturnValue(false);
  await act(async () => { fireEvent(document, new Event("visibilitychange")); });
  expect(api.listPackShares).toHaveBeenCalledTimes(2);
  expect(button("确认生成领取码")).toBeEnabled();
  expect(api.createPackShare).not.toHaveBeenCalled();
});

it("requires an explicit refresh when a revoke result is unknown", async () => {
  const api = await mount();
  api.revokePackShare.mockRejectedValueOnce(new Error("private"));
  await click("确认生成领取码");
  await click("撤销");
  await click("确认撤销");
  expect(issued()).toBe(false);
  expect(screen.getByRole("alert")).toHaveTextContent("请先刷新列表");
  expect(button("确认生成领取码")).toBeDisabled();
  await click("刷新列表");
  expect(api.revokePackShare).toHaveBeenCalledOnce();
  expect(button("确认生成领取码")).toBeEnabled();
});
