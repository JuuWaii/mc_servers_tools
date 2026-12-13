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

async function mount(fetchPack: (url: string, init?: RequestInit) => Promise<Response>) {
  const api = new ApiClient({ tokenProvider: () => "temporary-session", fetchImpl: async (url, init) =>
    String(url).endsWith(id) ? json({ instance }) : fetchPack(String(url), init) });
  const detail = (await api.getInstance(id)).instance;
  expect(JSON.stringify(detail)).not.toContain("temporary-session");
  return render(<ClientPack instance={detail}/>);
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
    expect((click.mock.instances[0] as HTMLAnchorElement).download).toBe("blockisle-" + id + ".mrpack");
  });

  it.each(["saved", "cancelled", "error"])("原生保存 %s 只传实例 ID，取消或失败不触发浏览器下载", async state => {
    const postMessage = vi.fn(async () => ({ state }));
    vi.stubGlobal("webkit", { messageHandlers: { saveClientPack: { postMessage } } });
    const request = vi.fn(async () => pack());
    await mount(request);
    fireEvent.click(screen.getByText("下载客户端包"));
    expect((await screen.findByRole(state === "error" ? "alert" : "status")).textContent)
      .toContain(state === "error" ? "保存失败" : state === "saved" ? "已保存" : "已取消");
    expect(postMessage).toHaveBeenCalledWith({ instanceId: id });
    expect(request).not.toHaveBeenCalled();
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
    const replies = [json({ ...plan, versionId: "A".repeat(64) }), json(plan), pack(40, checksum, "b".repeat(64)), pack(40, "c".repeat(64))];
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
    const { rerender } = await mount(() => pending);
    fireEvent.click(screen.getByText("下载客户端包"));
    rerender(<ClientPack instance={{ ...instance, id: "another" }}/>);
    await act(async () => { release(pack()); await pending; });
    expect(click).not.toHaveBeenCalled();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("过期或权限不足时清除旧清单，缺损响应不创建文件", async () => {
    const { click } = browser();
    const replies = [json(plan), json({ error: { message: "清单已变化", code: "CONFLICT" } }, 409), json({}, 403), pack(48)];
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
