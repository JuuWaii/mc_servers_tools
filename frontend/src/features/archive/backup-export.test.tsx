import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gzipSync } from "node:zlib";
import { webcrypto } from "node:crypto";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ApiClient } from "../../api/client";
import type { InstanceDetail, Meta } from "../../api/types";
import { BackupDestinationError, exportBackup, type BackupProgress } from "./backup-export";
import { ArchivePanel } from "./ArchivePanel";

const bytes = new Uint8Array(gzipSync(Buffer.from("archive-test")));
const name = "mc001-backup-file.tar.gz";
const headers = { "Content-Type": "application/gzip", "Content-Disposition": `attachment; filename="${name}"` };
const source = (chunks: Uint8Array[] = [bytes]) => new ReadableStream<Uint8Array>({
  start(controller) {
    for (const chunk of chunks) controller.enqueue(chunk);
    controller.close();
  },
});

function userFile(initialSize = 0, filename = name) {
  const records: number[] = [];
  const close = vi.fn();
  const abort = vi.fn();
  const sink = new WritableStream<Uint8Array>({ write(chunk) { records.push(...chunk); }, close, abort });
  const getFile = vi.fn(async () => ({ size: initialSize, lastModified: 3 }));
  const createWritable = vi.fn(async () => sink);
  const picker = vi.fn(async () => ({ name: filename, getFile, createWritable }));
  vi.stubGlobal("showSaveFilePicker", picker);
  return { records, close, abort, picker, getFile, createWritable };
}

function createMock(body = source(), total: number | null = null) {
  const controller = new AbortController();
  const open = vi.fn(async () => ({ body, total }));
  const update = vi.fn<(value: BackupProgress) => void>();
  const api = { openBackupArchive: open } as unknown as ApiClient;
  return { open, api, update, controller, start: (browser = false) =>
    exportBackup(api, "i", "file", { signal: controller.signal, update, browser }) };
}

beforeEach(() => vi.stubGlobal("isSecureContext", true));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("备份下载协议", () => {
  it("不传未压缩的清单大小，保留原始响应流并传递取消信号", async () => {
    const body = source();
    const fetchImpl = vi.fn(async () => new Response(body, { headers }));
    const api = new ApiClient({ fetchImpl });
    const { signal } = new AbortController();
    const res = await api.openBackupArchive("a/b", "file", signal);
    expect(fetchImpl).toHaveBeenCalledWith(expect.stringContaining("/instances/a%2Fb/backups/file/download"),
      expect.objectContaining({ method: "GET", signal, redirect: "error", cache: "no-store" }));
    expect(res.body).toBe(body);
    expect(body.locked).toBe(false);
    expect(res.total).toBeNull();
  });

  it.each([
    [206, {}], [200, { "Content-Range": "bytes 0-33/40" }],
    [200, { "Content-Disposition": "attachment; filename=other" }],
    [200, { "Content-Type": "text/html" }], [200, { "Content-Encoding": "gzip" }],
    [200, { "Content-Length": "9" }], [200, { "Content-Length": "2147483649" }],
    [200, { "Content-Length": "51.5" }],
    [200, { "X-BlockIsle-Backup-Resume": "v1" }],
  ] as const)("响应异常时关闭流 %#", async (status, extra) => {
    const cancel = vi.fn();
    const body = new ReadableStream({ cancel });
    const api = new ApiClient({ fetchImpl: async () => new Response(body, { headers: { ...headers, ...extra }, status }) });
    await expect(api.openBackupArchive("i", "file", new AbortController().signal)).rejects.toMatchObject({ code: "BACKUP_RESPONSE_INVALID" });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("保留明确的长度", async () => {
    const api = new ApiClient({ fetchImpl: async () => new Response(bytes, { headers: { ...headers, "Content-Length": String(bytes.length) } }) });
    const res = await api.openBackupArchive("i", "file", new AbortController().signal);
    expect(res.total).toBe(bytes.length);
  });
});

describe("浏览器流式导出世界", () => {
  it("分块写入，gzip 标志分开到达也可识别，完成前重新检查空目标", async () => {
    const file = userFile();
    const t = createMock(source([bytes.slice(0,1), bytes.slice(1,2), bytes.slice(2)]), bytes.length);
    const run = t.start();
    expect(file.picker).toHaveBeenCalledWith(expect.objectContaining({ suggestedName: name }));
    expect(t.open).not.toHaveBeenCalled();
    await expect(run).resolves.toBe("saved");
    expect(t.open).toHaveBeenCalledOnce();
    expect(file.createWritable).toHaveBeenCalledWith({ keepExistingData: false, mode: "exclusive" });
    expect(file.getFile).toHaveBeenCalledTimes(2);
    expect(file.records).toEqual([...bytes]);
    expect(file.close).toHaveBeenCalledOnce();
    expect(file.abort).not.toHaveBeenCalled();
    expect(t.update).toHaveBeenLastCalledWith({ received: bytes.length, total: bytes.length, finishing: true });
  });

  it("取消选择文件时不请求后台", async () => {
    const file = userFile();
    file.picker.mockRejectedValueOnce(new DOMException("picker", "AbortError"));
    const t = createMock();
    await expect(t.start()).resolves.toBe("cancelled");
    expect(t.open).not.toHaveBeenCalled();
  });

  it.each([[32, name], [0, "别的文件.txt"]] as const)("已有文件和错误后缀不会被写入 %#", async (size, filename) => {
    const file = userFile(size, filename);
    const t = createMock();
    await expect(t.start()).rejects.toBeInstanceOf(BackupDestinationError);
    expect(file.createWritable).not.toHaveBeenCalled();
    expect(t.open).not.toHaveBeenCalled();
  });

  it("保存前目标被他人改写时放弃当前写入", async () => {
    const file = userFile();
    file.getFile.mockResolvedValueOnce({ size: 0, lastModified: 2 });
    await expect(createMock().start()).rejects.toThrow("目标文件已经变化");
    expect(file.close).not.toHaveBeenCalled();
    expect(file.abort).toHaveBeenCalledOnce();
  });

  it("读到第一块后就可以取消，关闭来源且不提交临时文件", async () => {
    const file = userFile();
    const cancel = vi.fn();
    const t = createMock(new ReadableStream({ start(c) { c.enqueue(bytes); }, cancel }));
    const run = t.start();
    await waitFor(() => expect(file.records).toEqual([...bytes]));
    expect(t.update).toHaveBeenLastCalledWith({ received: bytes.length, total: null, finishing: false });
    t.controller.abort();
    await expect(run).resolves.toBe("cancelled");
    expect(cancel).toHaveBeenCalledOnce();
    expect(file.close).not.toHaveBeenCalled();
    expect(file.abort).toHaveBeenCalledOnce();
  });

  it.each([
    [new Uint8Array(), null], [bytes.slice(0, 5), null], [new Uint8Array(21), null],
    [bytes, bytes.length - 1], [bytes, bytes.length + 1],
  ] as const)("空文件、伪 gzip 和不符的接收量不落盘 %#", async (chunk, total) => {
    const file = userFile();
    const t = createMock(source([chunk]), total);
    await expect(t.start()).rejects.toMatchObject({ code: "BACKUP_RESPONSE_INVALID" });
    expect(file.abort).toHaveBeenCalledOnce();
    expect(file.close).not.toHaveBeenCalled();
  });

  it("发布前写入失败不会自动重下或把内部路径写进报错", async () => {
    const file = userFile();
    file.createWritable.mockRejectedValueOnce(new Error("/private/home/example"));
    const t = createMock();
    await expect(t.start()).rejects.toThrow("写入未完成");
    expect(t.open).not.toHaveBeenCalled();
    expect(file.picker).toHaveBeenCalledOnce();
  });

  it("确认已完成写入时不把迟到的取消报告成已撤销", async () => {
    const file = userFile();
    const t = createMock();
    file.close.mockImplementation(() => { t.controller.abort(); });
    await expect(t.start()).resolves.toBe("saved");
  });

  it.each(["unsupported", "explicit"])("使用浏览器保存完整归档 %#", async choice => {
    const file = userFile();
    vi.stubGlobal("isSecureContext", choice === "explicit");
    const create = vi.fn(() => "blob:backup");
    const revoke = vi.fn();
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: create, revokeObjectURL: revoke }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe(name);
      expect(this.href).toBe("blob:backup");
    });
    const t = createMock();
    await expect(t.start(choice === "explicit")).resolves.toBe("browser");
    expect(file.picker).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ size: bytes.length, type: "application/gzip" }));
    expect(click).toHaveBeenCalledOnce();
  });
});

describe("备份历史中的进度", () => {
  function mount(resumable = false) {
    let pending!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ start(c) { pending = c; c.enqueue(bytes); }, cancel });
    const openBackupArchive = vi.fn(async () => ({ body, total: null, resumable }));
    const api = {
      openBackupArchive,
      listWorlds: async () => ({ items: [{ id: "a", relPath: "world" }] }),
      listBackups: async () => ({ items: [{ id: "file", state: "ready", instanceId: "i", worldId: "a",
        world: { relPath: "world" }, manifest: { totalBytes: 2000000 }, createdAtMs: 100 }] }),
    } as unknown as ApiClient;
    const onNotify = vi.fn();
    const widget = (id: string) => <ArchivePanel api={api} onNotify={onNotify}
      instance={{ id, state: "stopped" } as InstanceDetail} meta={{ capabilities: { backups: true } } as Meta} />;
    const { rerender } = render(widget("i"));
    return { cancel, onNotify, openBackupArchive, pending, swap: () => rerender(widget("other")) };
  }

  it("断线后保留进度，重连前可取消保存", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const file = userFile();
    const view = mount(true);
    fireEvent.click(await screen.findByText("下载备份"));
    await screen.findByText("已接收");
    await act(async () => view.pending.error(new TypeError("closed")));
    const box = await screen.findByRole("status", { name: "备份下载进度" });
    expect(box.textContent).toContain("连接中断");
    expect(box.textContent).toContain("1/2");
    expect(box.querySelector("strong")?.textContent).toBeTruthy();
    fireEvent.click(screen.getByText("取消下载"));
    await waitFor(() => expect(file.abort).toHaveBeenCalledOnce());
    expect(file.close).not.toHaveBeenCalled();
    expect(view.openBackupArchive).toHaveBeenCalledOnce();
    expect(view.onNotify).toHaveBeenCalledWith("已取消保存备份");
  });

  it("没有压缩包总长时只展示真实字节，可以中途取消并返回历史", async () => {
    const file = userFile();
    const view = mount();
    fireEvent.click(await screen.findByText("下载备份"));
    expect(await screen.findByLabelText("备份下载进度")).toHaveTextContent(bytes.length + " B");
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.getByLabelText("备份分类")).toBeDisabled();
    fireEvent.click(screen.getByText("取消下载"));
    await waitFor(() => expect(view.onNotify).toHaveBeenCalledWith("已取消保存备份"));
    expect(file.close).not.toHaveBeenCalled();
    expect(view.cancel).toHaveBeenCalledOnce();
    expect(screen.getByLabelText("备份分类")).toBeEnabled();
  });

  it("切换实例会取消浏览器正在接收的归档", async () => {
    const file = userFile();
    const view = mount();
    fireEvent.click(await screen.findByText("下载备份"));
    await screen.findByText("取消下载");
    view.swap();
    await waitFor(() => expect(file.abort).toHaveBeenCalledOnce());
    expect(view.cancel).toHaveBeenCalledOnce();
    expect(view.onNotify).not.toHaveBeenCalled();
    expect(screen.queryByText("取消下载")).toBeNull();
  });

  it("选择已有文件时允许显式切换到浏览器下载，中途取消不会生成下载链接", async () => {
    const file = userFile(15);
    const view = mount();
    const anchor = vi.spyOn(HTMLAnchorElement.prototype, "click");
    fireEvent.click(await screen.findByText("下载备份"));
    const fallback = await screen.findByText("改用浏览器下载");
    expect(view.openBackupArchive).not.toHaveBeenCalled();
    fireEvent.click(fallback);
    await screen.findByText("取消下载");
    await act(async () => fireEvent.click(screen.getByText("取消下载")));
    await waitFor(() => expect(view.cancel).toHaveBeenCalledOnce());
    expect(view.openBackupArchive).toHaveBeenCalledOnce();
    expect(file.picker).toHaveBeenCalledOnce();
    expect(anchor).not.toHaveBeenCalled();
  });
});
