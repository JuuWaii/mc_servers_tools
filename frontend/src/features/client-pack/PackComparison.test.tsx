import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { bindClientPack, type ClientPlan } from "../../api/client-pack";
import type { InstanceDetail } from "../../api/types";
import { useLayoutEffect } from "react";
import { PackComparison } from "./PackComparison";
import { ClientPack } from "./ClientPack";
import { comparePlayerPack, type PackDiff } from "./compare";

vi.mock("./compare", () => ({ comparePlayerPack: vi.fn() }));
const compare = vi.mocked(comparePlayerPack);
const instance = { id: "private-id", name: "私人服", mcVersion: "1.21.4", core: { type: "fabric" } } as InstanceDetail;
const after = { version: "NEW00001", client: "optional" as const, size: 1024 };
const before = { version: "OLD00001", client: "required" as const, size: 800 };
const mod = { ...after, title: "松林", project: "PROJ0001", sha512: "1".repeat(128) };
const plan: ClientPlan = {
  ready: true, versionId: "a".repeat(64), dependencies: { minecraft: "1.21.4", "fabric-loader": "0.16.14" },
  configuredOnly: false, imported: false, mods: [mod], excluded: 0, downloadBytes: 1024,
};
const diff: PackDiff = {
  previousVersionId: "b".repeat(64), currentVersionId: plan.versionId, identical: false,
  before: { minecraft: "1.20.1", forge: "47.2.0" }, after: plan.dependencies,
  unchanged: 7, downloadBytes: 2048, changes: [
    { kind: "added", project: mod.project, title: mod.title, after },
    { kind: "updated", project: "PROJ0002", title: "岩岛", before, after },
    { kind: "removed", project: "PROJ0003", title: "不可信旧标题", before },
    { kind: "requirement", project: "PROJ0004", title: "云端", before, after: { ...before, client: "optional" } },
  ],
};
const file = new File(["UNTRUSTED"], "私人文件.mrpack");
const region = () => within(screen.getByRole("region", { name: "客户端换版" }));
const choose = (files = [file]) => fireEvent.change(screen.getByLabelText("选择旧客户端包"), { target: { files } });
const button = (name: string) => screen.getByRole("button", { name });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  compare.mockReset();
});

async function mount(current = plan) {
  const request = vi.fn(async () => Response.json(current));
  bindClientPack(instance, request);
  const view = render(<ClientPack instance={instance} />);
  expect(request).not.toHaveBeenCalled();
  expect(screen.queryByText("比较旧客户端包")).toBeNull();
  fireEvent.click(button("查看清单"));
  await screen.findByText("重新检查");
  return { ...view, request };
}

it("supports a local drop of one earlier player kit, without multiple files or links", async () => {
  const { request } = await mount();
  const old = new File(["test"], "private-player.zip");
  const target = screen.getByRole("region", { name: "客户端换版" });
  const transfer = (files: File[]) => ({ dataTransfer: { files, types: ["Files"] } });
  fireEvent.dragEnter(target, transfer([old]));
  expect(target).toHaveAttribute("data-drop-active", "true");
  fireEvent.drop(target, transfer([old, file]));
  expect(screen.getByText(/请只拖入一份/)).toBeVisible();
  fireEvent.drop(target, { dataTransfer: { types: ["text/uri-list"], files: [] } });
  expect(compare).not.toHaveBeenCalled();
  compare.mockResolvedValue(diff);
  await act(async () => { fireEvent.drop(target, transfer([old])); });
  expect(compare).toHaveBeenCalledExactlyOnceWith(old, plan, expect.any(AbortSignal));
  expect(target).not.toHaveAttribute("data-drop-active");
  expect(request).toHaveBeenCalledTimes(1);
  expect(target.textContent).not.toContain(old.name);
});

it("只在用户选择后本地比较，取消选择保留结果，分享不携带旧文件、实例资料或摘要", async () => {
  const user = userEvent.setup();
  const { request } = await mount();
  const input = screen.getByLabelText("选择旧客户端包");
  expect(input).toHaveAttribute("accept", ".mrpack,.zip");
  const picker = vi.spyOn(input, "click");
  button("比较旧客户端包").focus();
  await user.keyboard("{Enter}");
  expect(picker).toHaveBeenCalledOnce();
  expect(compare).not.toHaveBeenCalled();
  compare.mockResolvedValue(diff);
  await user.upload(input, file);
  await screen.findByText("4 个模组有变化");
  expect(input).toHaveValue("");
  expect(compare).toHaveBeenCalledWith(file, plan, expect.any(AbortSignal));
  expect(region().getByText("新增 1")).toBeVisible();
  expect(region().getByText("项目 PROJ0003")).toBeVisible();
  expect(region().getByText("2.0 KiB")).toBeVisible();
  expect(region().getByText(/不能证明来源可信/)).toBeVisible();
  choose([]);
  fireEvent(input, new Event("cancel"));
  expect(compare).toHaveBeenCalledOnce();
  await user.click(button("复制变更与指引"));
  const text = await navigator.clipboard.readText();
  for (const phrase of ["备份存档", "新实例", "完整的新", "自己加装", "实际下载量", "Forge 47.2.0 → Fabric 0.16.14",
    "移除 · 项目 PROJ0003", "要求调整 · 云端（必需 → 可选）", "替换 · 岩岛", "未变 7"]) expect(text).toContain(phrase);
  expect(text + document.body.textContent).not.toMatch(/私人|private-id|不可信旧标题|UNTRUSTED|[ab]{64}/);
  expect(request).toHaveBeenCalledTimes(1);
  await user.upload(input, file);
  expect(compare).toHaveBeenCalledTimes(2);
  await user.click(button("关闭比较"));
  expect(button("比较旧客户端包")).toHaveFocus();
  expect(screen.queryByText("项目 PROJ0003")).toBeNull();
});

it("区分内容相同和仅依赖变化，允许手动复制，拒绝传播链接或文件名", async () => {
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(new Error(file.name)) } });
  await mount();
  const base = { ...diff, changes: [], downloadBytes: 0 };
  compare.mockResolvedValueOnce({ ...base, identical: true, before: diff.after }).mockResolvedValueOnce(base)
    .mockResolvedValueOnce({ ...diff, changes: [{ kind: "added", project: mod.project, title: "下载 https://example.org", after }] });
  choose();
  await screen.findByText(/清单一致/);
  expect(screen.queryByText(/给玩家的换版建议/)).toBeNull();
  choose();
  await screen.findByText(/只有游戏版本/);
  expect(region().getByText(/无需新增或替换/)).toBeVisible();
  choose();
  await screen.findByText("1 个模组有变化");
  fireEvent.click(button("复制变更与指引"));
  const fallback = await screen.findByRole("textbox");
  expect((fallback as HTMLTextAreaElement).value).toContain("项目 PROJ0001");
  expect((fallback as HTMLTextAreaElement).value).not.toMatch(/私人|example\.org/);
});

it("模组元数据不足提示升级，不阻止原有清单复制与下载", async () => {
  await mount({ ...plan, mods: [{ title: "旧模组", ...after }] });
  expect(screen.getByText(/请升级方屿/)).toBeVisible();
  expect(screen.queryByLabelText("选择旧客户端包")).toBeNull();
  expect(button("下载客户端包")).toBeEnabled();
  expect(button("复制指引和清单")).toBeEnabled();
});

it("只渲染当前页，分页后切换筛选回首页，复制总览不局限于当前筛选", async () => {
  const mods = Array.from({ length: 130 }, (_, i) => ({ ...mod, version: String(i).padStart(8, "0"), title: "测试" + i }));
  await mount({ ...plan, mods });
  const changes = mods.map((m, i) => ({ project: m.version, title: m.title, kind: i < 120 ? "added" as const : "updated" as const, after: m }));
  compare.mockResolvedValue({ ...diff, changes });
  choose();
  await screen.findByText("130 个模组有变化");
  const list = region().getByRole("list", { name: "模组改动" });
  expect(list.children).toHaveLength(8);
  expect(screen.getByLabelText("玩家模组").children).toHaveLength(8);
  fireEvent.click(region().getByText("下一页"));
  expect(region().getByText("测试8")).toBeVisible();
  fireEvent.click(region().getByText("替换 10"));
  expect(region().getByText("第 1 / 2 页")).toBeVisible();
  expect(region().getByText("测试120")).toBeVisible();
  const writeText = vi.fn(async (_text: string) => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  fireEvent.click(button("复制变更与指引"));
  await screen.findByText(/已复制，可连同/);
  expect(writeText.mock.calls[0]?.[0]).toMatch(/新增 120 · 替换 10.*\n[\s\S]*前 8 项/);
  fireEvent.click(button("复制全部变更"));
  await screen.findByText(/已复制全部/);
  expect(writeText.mock.calls[1]?.[0]).toContain("测试129");
  expect(writeText.mock.calls[1]?.[0]).not.toContain("仅列出前");
});

it("错误与过期不会保留旧结论或原始异常，仍能重新选包", async () => {
  await mount();
  compare.mockResolvedValueOnce(diff).mockRejectedValueOnce(new Error("无法读取 /private/旧目录/" + file.name))
    .mockRejectedValueOnce(new Error("此包不是方屿原样导出的客户端包。"))
    .mockResolvedValueOnce({ ...diff, currentVersionId: "c".repeat(64) });
  choose();
  await screen.findByText("4 个模组有变化");
  choose();
  expect(await screen.findByRole("alert")).not.toHaveTextContent(/private|私人/);
  expect(screen.queryByText("复制变更与指引")).toBeNull();
  choose();
  await screen.findByText(/此包不是方屿/);
  choose();
  await screen.findByText(/方案已过期/);
  expect(button("下载客户端包")).toBeEnabled();
});

it("清单失效时，在显示替代界面前同步中止旧包比较", () => {
  let cancelledAtCommit: boolean | undefined;
  function Host({ valid }: { valid: boolean }) {
    useLayoutEffect(() => {
      if (!valid) cancelledAtCommit = compare.mock.calls[0]?.[2]?.aborted;
    }, [valid]);
    return valid ? <PackComparison disabled={false} plan={plan} /> : <p role="alert">清单已过期</p>;
  }
  compare.mockImplementationOnce(() => new Promise<PackDiff>(() => {}));
  const view = render(<Host valid />);
  choose();
  expect(compare.mock.calls[0]?.[2]?.aborted).toBe(false);
  view.rerender(<Host valid={false} />);
  expect(cancelledAtCommit).toBe(true);
});

it.each(["取消", "重新检查", "切换实例", "过期", "卸载"])("%s 会中止比较，迟到结果不覆盖新状态", async action => {
  const { request, rerender, unmount } = await mount();
  let finish!: (result: PackDiff) => void;
  compare.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  choose();
  const signal = compare.mock.calls[0]?.[2];
  expect(signal?.aborted).toBe(false);
  if (action === "取消") {
    fireEvent.click(button("中止比较"));
    compare.mockResolvedValueOnce({ ...diff, changes: [] });
    choose();
    await screen.findByText(/只有游戏版本/);
  } else if (action === "重新检查") {
    request.mockImplementationOnce(() => new Promise<Response>(() => {}));
    fireEvent.click(button("重新检查"));
    expect(screen.queryByText("中止比较")).toBeNull();
    fireEvent.click(button("中止核对"));
  } else if (action === "过期") {
    request.mockResolvedValueOnce(Response.json({ error: { code: "CONFLICT", message: "清单已变更" } }, { status: 409 }));
    fireEvent.click(button("下载客户端包"));
    await screen.findByRole("alert");
  } else if (action === "卸载") unmount();
  else rerender(<ClientPack instance={{ ...instance, id: "other" }} />);
  expect(signal?.aborted).toBe(true);
  await act(async () => { finish(diff); });
  expect(screen.queryByText("4 个模组有变化")).toBeNull();
  if (action !== "取消") expect(screen.queryByText("复制变更与指引")).toBeNull();
});

it("重新检查相同方案也丢弃上次比较结果，无须再次自动读取旧文件", async () => {
  const { request } = await mount({ ...plan, mods: [] });
  compare.mockResolvedValue(diff);
  choose();
  await screen.findByText("4 个模组有变化");
  fireEvent.click(button("重新检查"));
  await waitFor(() => expect(button("比较旧客户端包")).toBeEnabled());
  expect(compare).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledTimes(2);
  expect(screen.queryByText("复制变更与指引")).toBeNull();
});
