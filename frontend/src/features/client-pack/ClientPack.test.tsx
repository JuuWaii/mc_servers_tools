import { createHash, webcrypto } from "node:crypto";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "../../api/client";
import type { InstanceDetail } from "../../api/types";
import { ClientPack } from "./ClientPack";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const id = "00000000-aaaa-4444-8888-cccccccccccc";
const instance = { id, name: "PRIVATE", mcVersion: "1.21.4", core: { type: "fabric" } } as InstanceDetail;
const plan = {
  ready: true, versionId: "a".repeat(64), dependencies: { minecraft: "1.21.4", "fabric-loader": "0.16.14" },
  configuredOnly: false, imported: true, excluded: 1, downloadBytes: 1024,
  mods: [{ title: "Mod A", version: "abcdefgh", client: "required" }, { title: "Mod B", version: "12345678", client: "optional" }],
};
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const payload = new Uint8Array([80, 75, 3, 4, ...Array(36).fill(0)]);
const checksum = createHash("sha256").update(payload).digest("hex");
const pack = (length = 40, digest = checksum, version = plan.versionId) => new Response(payload, { headers: {
  "x-blockisle-sha256": digest, etag: '"' + version + '"',
  "content-type": "application/zip", "content-length": String(length),
  "content-disposition": 'attachment; filename="blockisle-' + id + '.mrpack"',
} });

async function mount(fetchPack: (url: string, init?: RequestInit) => Promise<Response>, detailData = instance, kit = false, kitMods = false) {
  const api = new ApiClient({ tokenProvider: () => "temporary-session", fetchImpl: async (url, init) =>
    String(url).endsWith(id) ? json({ instance: detailData }) : fetchPack(String(url), init) });
  const detail = (await api.getInstance(id)).instance;
  expect(JSON.stringify(detail)).not.toContain("temporary-session");
  return render(<ClientPack instance={detail} kit={kit} kitMods={kitMods} />);
}

function browser() {
  vi.stubGlobal("crypto", webcrypto);
  const createObjectURL = vi.fn(() => "blob:client-pack");
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = createObjectURL;
    static revokeObjectURL = vi.fn();
  });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  return { click, createObjectURL };
}

describe("玩家客户端", () => {
  it("旧后台不显示套件选项", async () => {
    await mount(async () => json(plan));
    expect(screen.queryByRole("button", { name: "导出玩家套件" })).toBeNull();
    expect(screen.getByRole("button", { name: "下载客户端包" })).toBeEnabled();
  });

  it("套件与原始文件分开，自动检查再提交对应版本", async () => {
    const { click } = browser();
    const postMessage = vi.fn(async () => ({ state: "saved" }));
    const old = vi.fn();
    vi.stubGlobal("webkit", { messageHandlers: { saveClientKit: { postMessage }, saveClientPack: { postMessage: old } } });
    const calls = vi.fn(async () => json(plan));
    await mount(calls, instance, true);
    const kit = screen.getByRole("button", { name: "导出玩家套件" });
    expect(kit).toHaveAccessibleDescription(/离线核对工具/);
    expect(screen.queryByRole("checkbox", { name: "附带模组下载页" })).toBeNull();
    fireEvent.click(kit);
    expect(await screen.findByRole("status")).toHaveTextContent("已保存");
    expect(calls).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenCalledWith({ instanceId: id, versionId: plan.versionId });
    expect(old).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });

  it("下载页默认关闭，只有用户勾选后才随核对过的玩家套件保存", async () => {
    const postMessage = vi.fn(async () => ({ state: "saved" }));
    vi.stubGlobal("webkit", { messageHandlers: { saveClientKit: { postMessage } } });
    const calls = vi.fn(async () => json(plan));
    await mount(calls, instance, true, true);
    const enable = screen.getByRole("checkbox", { name: "附带模组下载页" });
    const save = screen.getByRole("button", { name: "导出玩家套件" });
    expect(enable).not.toBeChecked();
    expect(screen.getByText("Minecraft 1.21.4 · Fabric 客户端")).toBeVisible();
    expect(screen.getByRole("link", { name: "下载缺少的模组" })).toHaveAttribute("href", "/app/BlockIsle-Mods.html");
    fireEvent.click(enable);
    expect(enable).toHaveAccessibleDescription(/BlockIsle-Mods.html.*Modrinth/);
    fireEvent.click(save);
    expect(enable).toBeDisabled();
    expect(await screen.findByRole("status")).toHaveTextContent("已保存");
    expect(postMessage).toHaveBeenLastCalledWith({ instanceId: id, versionId: plan.versionId, downloadPage: "mods" });
    fireEvent.click(enable);
    expect(save).not.toHaveAccessibleDescription(/BlockIsle-Mods/);
    fireEvent.click(save);
    expect(await screen.findByRole("status")).toHaveTextContent("已保存");
    expect(postMessage).toHaveBeenLastCalledWith({ instanceId: id, versionId: plan.versionId });
    expect(calls).toHaveBeenCalledOnce();
  });

  it("原版仅显示普通玩家套件", async () => {
    await mount(async () => json(plan), { ...instance, core: { ...instance.core, type: "vanilla" } }, true, true);
    expect(screen.getByRole("button", { name: "导出玩家套件" })).toBeEnabled();
    expect(screen.queryByRole("checkbox", { name: "附带模组下载页" })).toBeNull();
  });

  it("中止核对后不再弹出原生的套件保存窗口", async () => {
    const postMessage = vi.fn();
    vi.stubGlobal("webkit", { messageHandlers: { saveClientKit: { postMessage } } });
    let finish!: (response: Response) => void;
    await mount(() => new Promise(resolve => { finish = resolve; }), instance, true);
    fireEvent.click(screen.getByText("导出玩家套件"));
    expect(screen.getByText("下载客户端包")).toBeDisabled();
    fireEvent.click(screen.getByText("中止核对"));
    await act(async () => finish(json(plan)));
    expect(postMessage).not.toHaveBeenCalled();
    expect(screen.getByText("导出玩家套件")).toBeEnabled();
  });

  it("套件失败后重试仍然导出 ZIP，重新核对已变化的清单", async () => {
    const postMessage = vi.fn().mockResolvedValueOnce({ state: "error", reason: "CLIENT_PACK_CHANGED" })
      .mockResolvedValueOnce({ state: "saved" });
    vi.stubGlobal("webkit", { messageHandlers: { saveClientKit: { postMessage } } });
    const newVersion = "b".repeat(64);
    let fresh = false;
    await mount(async () => json(fresh ? { ...plan, versionId: newVersion } : plan), instance, true);
    fireEvent.click(screen.getByText("导出玩家套件"));
    await screen.findByRole("alert");
    fresh = true;
    fireEvent.click(screen.getByText("重试导出套件"));
    expect(await screen.findByRole("status")).toHaveTextContent("已保存");
    expect(postMessage).toHaveBeenLastCalledWith({ instanceId: id, versionId: newVersion });
  });

  it("按实例与当前会话检查清单，复制不带实例资料的安装指引，按已核验的版本下载", async () => {
    const { click } = browser();
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const calls = vi.fn(async (url: string, _init?: RequestInit) => url.endsWith("download") ? pack() : json(plan));
    await mount(calls);
    expect(calls).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("查看清单"));
    expect(await screen.findByText("必需")).toBeTruthy();
    expect(screen.getByText("可选")).toBeTruthy();
    expect(screen.getByText(/模组下载量约/)).toHaveTextContent("1.0 KiB");
    fireEvent.click(screen.getByText("复制指引和清单"));
    await screen.findByRole("status");
    const text = writeText.mock.calls[0]?.[0];
    expect(text).toContain("Fabric 0.16.14");
    expect(text).not.toMatch(/PRIVATE|temporary-session|cccccccc/);
    fireEvent.click(screen.getByText("下载客户端包"));
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    expect(calls).toHaveBeenLastCalledWith("/api/v1/instances/" + id + "/client-pack/download", expect.objectContaining({
      method: "GET", redirect: "error", cache: "no-store",
      headers: { Authorization: "Bearer temporary-session", "If-Match": '"' + plan.versionId + '"' },
    }));
    expect((click.mock.instances[0] as HTMLAnchorElement).download).toBe("BlockIsle-client-" + plan.versionId.slice(0, 12) + ".mrpack");
  });

  it.each(["saved", "cancelled", "error"])("原生保存 %s 只传实例 ID，取消或失败不触发浏览器下载", async state => {
    const postMessage = vi.fn(async () => ({ state }));
    vi.stubGlobal("webkit", { messageHandlers: { saveClientPack: { postMessage } } });
    const request = vi.fn(async () => pack());
    await mount(request, { ...instance, core: { ...instance.core, type: "paper" } });
    fireEvent.click(screen.getByText("下载客户端包"));
    expect((await screen.findByRole(state === "error" ? "alert" : "status")).textContent)
      .toContain(state === "error" ? "保存失败" : state === "saved" ? "已保存" : "已取消");
    expect(postMessage).toHaveBeenCalledWith({ instanceId: id });
    expect(request).not.toHaveBeenCalled();
  });

  it("模组服直接下载会先核对清单并显示误标和正常排除原因，玩家指引只含客户端项", async () => {
    const postMessage = vi.fn(async () => ({ state: "saved" }));
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("webkit", { messageHandlers: { saveClientPack: { postMessage } } });
    const request = vi.fn(async () => json({ ...plan, excluded: 3, exclusions: [
      { title: "Server Example", version: "server01", reason: "modrinth", corrected: true },
      { title: "Fabric Example", version: "server02", reason: "fabric", corrected: false },
      { title: "Pack Example", version: "server03", reason: "pack", corrected: false },
    ] }));
    await mount(request);
    fireEvent.click(screen.getByText("下载客户端包"));
    await screen.findByText("客户端包已保存。");
    expect(request).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenCalledWith({ instanceId: id, versionId: plan.versionId });
    expect(screen.getByText("Server Example").closest("li")?.textContent).toMatch(/Modrinth.*原包误标/);
    expect(screen.getByText("Fabric Example").closest("li")?.textContent).toContain("Fabric 文件声明");
    expect(screen.getByText("Pack Example").closest("li")?.textContent).toContain("原包标注");
    expect(screen.getAllByText(/原包误标/)).toHaveLength(1);
    fireEvent.click(screen.getByText("复制指引和清单"));
    await screen.findByText("已复制安装指引和清单。");
    expect(writeText.mock.calls[0]?.[0]).toContain("Mod A");
    expect(writeText.mock.calls[0]?.[0]).not.toMatch(/Example|server0/);
  });

  it("仍有客户端依赖冲突时提示具体项目，不触发原生保存", async () => {
    const postMessage = vi.fn();
    vi.stubGlobal("webkit", { messageHandlers: { saveClientPack: { postMessage } } });
    const message = "「Mod A」依赖已排除的「Server Example」。请核对组件版本。";
    await mount(async () => json({ ready: false, code: "DEPENDENCY", message }));
    fireEvent.click(screen.getByText("下载客户端包"));
    expect((await screen.findByRole("alert")).textContent).toBe(message);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("直接下载时切换实例，迟到的核对结果不能发起原生保存", async () => {
    const postMessage = vi.fn();
    vi.stubGlobal("webkit", { messageHandlers: { saveClientPack: { postMessage } } });
    let release!: (value: Response) => void;
    const pending = new Promise<Response>(resolve => { release = resolve; });
    const { rerender } = await mount(() => pending);
    fireEvent.click(screen.getByText("下载客户端包"));
    rerender(<ClientPack instance={{ ...instance, id: "another" }}/>);
    await act(async () => { release(json(plan)); await pending; });
    expect(postMessage).not.toHaveBeenCalled();
    expect(screen.queryByText("必需")).toBeNull();
  });

  it("原生保存绑定已检查版本，变更后丢弃清单", async () => {
    const postMessage = vi.fn(async () => ({ state: "error", reason: "CLIENT_PACK_CHANGED" }));
    vi.stubGlobal("webkit", { messageHandlers: { saveClientPack: { postMessage } } });
    await mount(async () => json(plan));
    fireEvent.click(screen.getByText("查看清单"));
    await screen.findByText("必需");
    fireEvent.click(screen.getByText("下载客户端包"));
    expect((await screen.findByRole("alert")).textContent).toContain("已变更");
    expect(postMessage).toHaveBeenCalledWith({ instanceId: id, versionId: plan.versionId });
    expect(screen.queryByText("必需")).toBeNull();
  });

  it("拒绝非法版本、错误 ETag 和错误 SHA-256", async () => {
    const { click } = browser();
    const replies = [json({ ...plan, versionId: "A".repeat(64) }), json(plan), pack(40, checksum, "b".repeat(64)), json(plan), pack(40, "c".repeat(64))];
    await mount(async () => replies.shift()!);
    fireEvent.click(screen.getByText("查看清单"));
    await screen.findByText(/清单无效/);
    fireEvent.click(screen.getByText("查看清单"));
    await screen.findByText("必需");
    fireEvent.click(screen.getByText("下载客户端包"));
    await screen.findByText(/已变更/);
    fireEvent.click(screen.getByText("下载客户端包"));
    await screen.findByText(/校验失败/);
    expect(click).not.toHaveBeenCalled();
  });

  it("实例切换丢弃迟到的下载，不能点击旧链接", async () => {
    const { click, createObjectURL } = browser();
    let release!: (value: Response) => void;
    const pending = new Promise<Response>(resolve => { release = resolve; });
    const { rerender } = await mount(url => url.endsWith("download") ? pending : Promise.resolve(json(plan)));
    fireEvent.click(screen.getByText("下载客户端包"));
    await screen.findByText("必需");
    rerender(<ClientPack instance={{ ...instance, id: "another" }}/>);
    await act(async () => { release(pack()); await pending; });
    expect(click).not.toHaveBeenCalled();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("过期或权限不足时清除旧清单，缺损响应不创建文件", async () => {
    const { click } = browser();
    const replies = [json(plan), json({ error: { message: "清单已变化", code: "CONFLICT" } }, 409), json({}, 403), json(plan), pack(48)];
    await mount(async () => replies.shift()!);
    fireEvent.click(screen.getByText("查看清单"));
    await screen.findByText("必需");
    for (const detail of ["清单已变化", "有权操作", "下载不完整"]) {
      fireEvent.click(screen.getByText("下载客户端包"));
      expect((await screen.findByRole("alert")).textContent).toContain(detail);
      expect(screen.queryByText("必需")).toBeNull();
    }
    expect(click).not.toHaveBeenCalled();
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

it("慢速核验可中止，旧请求迟到不打开原生窗口或解锁新请求", async () => {
  const first = deferred<Response>(), second = deferred<Response>();
  const postMessage = vi.fn(async () => ({ state: "saved" }));
  vi.stubGlobal("webkit", { messageHandlers: { saveClientPack: { postMessage } } });
  const requests = vi.fn((_url: string, _init?: RequestInit) => second.promise).mockReturnValueOnce(first.promise);
  await mount(requests);
  const download = screen.getByText("下载客户端包");
  vi.useFakeTimers();
  try {
    fireEvent.click(download);
    expect(screen.getByText(/正在核对客户端清单/)).toBeVisible();
    act(() => vi.advanceTimersByTime(8000));
    expect(screen.getByText(/尚未保存文件/)).toBeVisible();
    fireEvent.click(screen.getByText("中止核对"));
    expect(requests.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(screen.getByRole("status")).toHaveTextContent("已中止");
    fireEvent.click(download);
    await act(async () => { first.resolve(json(plan)); });
    expect(postMessage).not.toHaveBeenCalled();
    expect(download).toBeDisabled();
    fireEvent.click(download);
    expect(requests).toHaveBeenCalledTimes(2);
    await act(async () => { second.resolve(json(plan)); });
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ instanceId: id, versionId: plan.versionId });
    expect(screen.getByText("客户端包已保存。")).toBeVisible();
  } finally { vi.useRealTimers(); }
});

it("核对失败可由用户重试，原生保存只允许在系统窗口取消", async () => {
  const prompt = deferred<{ state: string }>();
  const postMessage = vi.fn(() => prompt.promise);
  vi.stubGlobal("webkit", { messageHandlers: { saveClientPack: { postMessage } } });
  const requests = vi.fn(async () => json(plan)).mockRejectedValueOnce(new TypeError("private"));
  await mount(requests);
  fireEvent.click(screen.getByText("下载客户端包"));
  expect(await screen.findByRole("alert")).toHaveTextContent("检查网络");
  expect(postMessage).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("重试下载"));
  expect(await screen.findByText(/系统保存窗口/)).toBeVisible();
  expect(screen.queryByText(/中止下载|中止核对/)).toBeNull();
  expect(screen.getByText("下载客户端包")).toBeDisabled();
  await act(async () => { prompt.resolve({ state: "cancelled" }); });
  expect(screen.getByRole("status")).toHaveTextContent("已取消保存");
  expect(requests).toHaveBeenCalledTimes(2);
  expect(postMessage).toHaveBeenCalledOnce();
});

it("浏览器中止接收或校验后，即使原请求成功也绝不创建文件", async () => {
  const { click, createObjectURL } = browser();
  const body = deferred<Response>(), hash = deferred<ArrayBuffer>();
  vi.stubGlobal("crypto", { subtle: { digest: () => hash.promise } });
  const request = vi.fn(async () => pack()).mockReturnValueOnce(body.promise);
  await mount(request, { ...instance, core: { ...instance.core, type: "paper" } });
  fireEvent.click(screen.getByText("下载客户端包"));
  expect(screen.getByText(/正在获取客户端包/)).toBeVisible();
  fireEvent.click(screen.getByText("中止下载"));
  await act(async () => { body.resolve(pack()); });
  fireEvent.click(screen.getByText("下载客户端包"));
  await screen.findByText(/正在校验文件完整性/);
  fireEvent.click(screen.getByText("中止下载"));
  await act(async () => { hash.resolve(new Uint8Array(Buffer.from(checksum, "hex")).buffer); });
  expect(screen.getByRole("status")).toHaveTextContent("未保存文件");
  expect(click).not.toHaveBeenCalled();
  expect(createObjectURL).not.toHaveBeenCalled();
});

it("原版客户端可直接复制安装步骤，不附带服主名称、服务器地址或会话", async () => {
  const writeText = vi.fn(async (_text: string) => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const request = vi.fn(async () => json(plan));
  await mount(request, { ...instance, port: 45555, core: { ...instance.core, type: "paper" } });
  fireEvent.click(screen.getByText("朋友如何安装并加入游戏？"));
  fireEvent.click(screen.getByText("复制安装指引"));
  await screen.findByText("已复制安装指引。");
  expect(writeText.mock.calls[0]?.[0]).toMatch(/Prism Launcher.*导入.*mrpack/);
  expect(writeText.mock.calls[0]?.[0]).toContain("多人游戏");
  expect(writeText.mock.calls[0]?.[0]).not.toMatch(/45555|PRIVATE|temporary-session|cccccccc/);
  expect(request).not.toHaveBeenCalled();
});
