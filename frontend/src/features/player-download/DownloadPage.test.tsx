import { createHash, webcrypto } from "node:crypto";
import { StrictMode } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
// @ts-expect-error The desktop exporter is a JS module.
import { clientArchive, storedArchive } from "../../../../backend/runtime/client-pack/archive.js";
import { readLocalFile } from "../client-pack/compare";
import { isClaimView, openClaim, playerPath } from "./claim";
import { DownloadPage } from "./DownloadPage";
import { MAX_BATCH_BYTES, MIN_DUAL_BYTES } from "./engine";
import { choose, planBatches } from "./selection";

const id = (n: number) => String(n).padStart(7, "0");
const source = (n: number) => "https://cdn.modrinth.com/data/p" + id(n) + "/versions/v" + id(n) + "/public-" + n + ".jar";
const row = (n: number, client = "required", fileSize = String(n).length) => ({
  path: "mods/p" + id(n) + "-v" + id(n) + ".jar",
  hashes: { sha1: createHash("sha1").update(String(n)).digest("hex"), sha512: createHash("sha512").update(String(n)).digest("hex") },
  env: { client, server: "required" },
  downloads: [source(n)], fileSize,
});
const pack = (files = [row(1), row(2, "optional")]) => {
  const { archive } = clientArchive({ minecraft: "1.21.4", "fabric-loader": "0.16.11" }, files);
  return new File([Uint8Array.from(archive)], "private-source.mrpack");
};
const response = (n: number, content = String(n)) => Object.defineProperties(new Response(content), {
  url: { value: source(n) }, type: { value: "cors" },
});
const get = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const save = vi.fn<(file: Blob) => string>();
const clicked: string[] = [];
const button = (name: string) => screen.getByRole("button", { name });
const press = (name: string) => fireEvent.click(button(name));
const input = (name: string, ...files: File[]) => fireEvent.change(screen.getByLabelText(name), { target: { files } });
// Model the picker gesture before its change event. The chooser mounts
// after asynchronous manifest parsing, while StrictMode can still be
// replaying effects when the first DOM query resolves.
const chooseLocalJars = async (...files: File[]) => {
  expect(button("选择 JAR")).toBeEnabled();
  await act(async () => { press("选择 JAR"); });
  input("核对已有的 JAR", ...files);
};
const load = async (file = pack()) => {
  render(<StrictMode><DownloadPage /></StrictMode>);
  input("选择方屿清单", file);
  await screen.findByText("选择模组");
};
beforeEach(() => {
  get.mockReset();
  save.mockReset().mockReturnValue("blob:test");
  clicked.length = 0;
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("fetch", get);
  vi.stubGlobal("URL", class extends URL {
    static override createObjectURL(file: Blob) { return save(file); }
    static override revokeObjectURL() {}
  });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push(this.download);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("only the explicit download button starts a transfer; matching is local and independent of names", async () => {
  await load();
  expect(screen.getByLabelText("public-1.jar")).toBeChecked();
  expect(screen.getByLabelText("public-2.jar")).not.toBeChecked();
  await chooseLocalJars(new File(["1"], "local-name.jar"));
  expect(button("取消核对")).toBeEnabled();
  expect(get).not.toHaveBeenCalled();
  await screen.findByText("已匹配 1 / 2 个模组", {}, { timeout: 3000 });
  expect(screen.queryByLabelText("public-1.jar")).toBeNull();
  expect(button("下载并校验")).toBeDisabled();
  press("查看已匹配项");
  expect(screen.getByLabelText("public-1.jar")).not.toBeChecked();
  press("包含可选");
  expect(screen.getByLabelText("public-2.jar")).toBeChecked();
  expect(get).not.toHaveBeenCalled();
  get.mockResolvedValueOnce(response(2));
  press("下载并校验");
  await screen.findByText("全部通过校验");
  expect(get.mock.calls.map(([url]) => url)).toEqual([source(2)]);
  expect(save).not.toHaveBeenCalled();
  press("返回选择");
  press("留在本批");
  press("保存 1 个模组 ZIP");
  await waitFor(() => expect(clicked).toHaveLength(1));
  expect(clicked[0]).toMatch(/^BlockIsle-mods-[a-f0-9]{12}\.zip$/);
  const data = await readLocalFile(save.mock.calls[0]![0], new AbortController().signal);
  expect(Buffer.from(data)).toEqual(storedArchive([[row(2).path, Buffer.from("2")]]));
  press("返回选择");
  expect(screen.getByLabelText("public-2.jar")).toBeChecked();
  expect(screen.getByLabelText("public-1.jar")).not.toBeChecked();
  expect(get).toHaveBeenCalledTimes(1);
});

const assembled = (n: number) => new File([String(n)], "private-local.jar");

it("prepares a new instance from first local copies even with duplicate names and fetches only the confirmed remainder", async () => {
  await load(pack([row(3), row(1), row(4, "optional"), row(2)]));
  const first = assembled(1), spare = assembled(1);
  await chooseLocalJars(first, assembled(2), spare, assembled(4), assembled(5));
  await screen.findByText("已匹配 3 / 4 个模组");
  expect(button("只补缺")).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByText("已选 1 个 · 1 B")).toBeVisible();
  press("为新实例组包");
  expect(screen.getByText("可复用 2 个 · 待补齐 1 个（1 B）")).toBeVisible();
  expect(screen.getByLabelText("public-4.jar")).not.toBeChecked();
  const extra = vi.fn(async () => Uint8Array.of(49).buffer);
  Object.defineProperty(spare, "arrayBuffer", { value: extra });
  press("准备模组包");
  await screen.findByText(/本次补齐 2 个/);
  expect(get).not.toHaveBeenCalled();
  expect(extra).not.toHaveBeenCalled();
  get.mockResolvedValueOnce(response(3));
  press("下载剩余 1 个");
  await screen.findByText("全部通过校验");
  expect(get.mock.calls.map(([url]) => url)).toEqual([source(3)]);
  press("保存 3 个模组 ZIP");
  await waitFor(() => expect(clicked).toHaveLength(1));
  const result = await readLocalFile(save.mock.calls[0]![0], new AbortController().signal);
  expect(Buffer.from(result)).toEqual(storedArchive([3, 1, 2].map(i => [row(i).path, Buffer.from(String(i))])));
});

it("honours an explicit subset, including optional files, and never reads a deselected match again", async () => {
  await load(pack([row(1), row(2, "optional"), row(3)]));
  const unpicked = assembled(1);
  await chooseLocalJars(unpicked, assembled(2), assembled(3));
  await screen.findByText("已匹配 3 / 3 个模组");
  const read = vi.fn(async () => { throw new Error("not selected"); });
  Object.defineProperty(unpicked, "arrayBuffer", { value: read });
  press("为新实例组包");
  press("包含可选");
  fireEvent.click(screen.getByLabelText("public-1.jar"));
  expect(screen.getByText("所选 2 个都已匹配，可离线组包。")).toBeVisible();
  expect(screen.queryByText("cdn.modrinth.com")).toBeNull();
  press("隐藏已匹配项");
  expect(screen.getByText(/含 2 个已隐藏的匹配项/)).toBeVisible();
  press("准备模组包");
  await screen.findByText("全部通过校验");
  expect(get).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  press("保存 2 个模组 ZIP");
  await waitFor(() => expect(clicked).toHaveLength(1));
  expect(Buffer.from(await readLocalFile(save.mock.calls[0]![0], new AbortController().signal)))
    .toEqual(storedArchive([[row(2).path, Buffer.from("2")], [row(3).path, Buffer.from("3")]]));
});

it("revalidates changed JARs on a new local pass and leaves the download choice to the player", async () => {
  await load(pack([row(1), row(2)]));
  const changed = assembled(2);
  await chooseLocalJars(assembled(1), changed);
  await screen.findByText("已匹配 2 / 2 个模组");
  Object.defineProperty(changed, "arrayBuffer", { value: async () => Uint8Array.of(88).buffer });
  press("为新实例组包");
  press("准备模组包");
  await screen.findByText(/已跳过 1 个重复或不匹配/);
  expect(get).not.toHaveBeenCalled();
  expect(button("下载剩余 1 个")).toBeEnabled();
  press("保存 1 个模组 ZIP");
  await waitFor(() => expect(clicked).toHaveLength(1));
  expect(Buffer.from(await readLocalFile(save.mock.calls[0]![0], new AbortController().signal)))
    .toEqual(storedArchive([[row(1).path, Buffer.from("1")]]));
});

it("clears previous file references and resets the mode on inspection, forgetting or changing the manifest", async () => {
  await load(pack([row(1), row(2), row(3)]));
  await chooseLocalJars(assembled(1), assembled(2));
  await screen.findByText("已匹配 2 / 3 个模组");
  press("为新实例组包");
  fireEvent.click(screen.getByLabelText("public-3.jar"));
  press("只补缺");
  expect(button("下载并校验")).toBeDisabled();
  press("为新实例组包");
  expect(screen.getByLabelText("public-3.jar")).not.toBeChecked();
  await chooseLocalJars(assembled(3));
  await screen.findByText("已匹配 1 / 3 个模组");
  expect(button("只补缺")).toHaveAttribute("aria-pressed", "true");
  press("为新实例组包");
  expect(screen.getByText("可复用 1 个 · 待补齐 2 个（2 B）")).toBeVisible();
  press("清除核对");
  expect(screen.queryByText("为新实例组包")).toBeNull();
  expect(screen.getByText("已选 3 个 · 3 B")).toBeVisible();
  await chooseLocalJars(assembled(3));
  await screen.findByText("已匹配 1 / 3 个模组");
  press("为新实例组包");
  input("选择方屿清单", pack([row(3)]));
  await waitFor(() => expect(screen.queryByText("为新实例组包")).toBeNull());
  expect(screen.getByLabelText("public-3.jar")).toBeChecked();
  expect(get).not.toHaveBeenCalled();
});

it("prepares every batch locally including one with no matches, skipping only on confirmation", async () => {
  await load(pack([row(1), row(2, "required", MAX_BATCH_BYTES), row(3)]));
  await chooseLocalJars(assembled(1), assembled(3));
  await screen.findByText("已匹配 2 / 3 个模组");
  press("为新实例组包");
  press("准备第 1 批");
  await screen.findByText("第 1 / 3 批 · 全部通过校验");
  expect(button("准备第 2 批 · 1 个")).toBeDisabled();
  press("保存 1 个模组 ZIP");
  await waitFor(() => expect(button("准备第 2 批 · 1 个")).toBeEnabled());
  press("准备第 2 批 · 1 个");
  await screen.findByText("第 2 / 3 批 · 还差 1 个模组");
  expect(button("下载剩余 1 个")).toBeEnabled();
  press("准备第 3 批 · 1 个");
  press("跳过并准备下一批");
  await screen.findByText("第 3 / 3 批 · 全部通过校验");
  press("保存 1 个模组 ZIP");
  await waitFor(() => expect(clicked[1]).toMatch(/-03\.zip$/));
  expect(get).not.toHaveBeenCalled();
  expect(Buffer.from(await readLocalFile(save.mock.calls[1]![0], new AbortController().signal)))
    .toEqual(storedArchive([[row(3).path, Buffer.from("3")]]));
});

it("keeps mismatched data out of partial ZIPs and retries only failed items", async () => {
  await load(pack([row(1), row(2)]));
  get.mockResolvedValueOnce(response(1)).mockResolvedValueOnce(response(2, "x")).mockResolvedValueOnce(response(2));
  press("下载并校验");
  await screen.findByText("部分文件未通过");
  expect(screen.queryByText("延长等待并重试")).toBeNull();
  press("只看失败");
  expect(screen.getByRole("list", { name: "下载文件" })).not.toHaveTextContent("public-1.jar");
  press("保存 1 个模组 ZIP");
  await waitFor(() => expect(clicked[0]).toMatch(/-partial\.zip$/));
  expect(Buffer.from(await readLocalFile(save.mock.calls[0]![0], new AbortController().signal)))
    .toEqual(storedArchive([[row(1).path, Buffer.from("1")]]));
  press("重试未通过项");
  await screen.findByText("全部通过校验");
  expect(get.mock.calls.map(([url]) => url)).toEqual([source(1), source(2), source(2)]);
  expect(button("保存 2 个模组 ZIP")).toBeEnabled();
  press("返回选择");
  press("放弃并返回");
  expect(screen.getByText("选择模组")).toBeVisible();
});

it("aborts in-flight downloads on pause or pagehide and never starts more via effect replay", async () => {
  get.mockImplementation(() => new Promise(() => {}));
  await load(pack([row(1), row(2), row(3)]));
  press("下载并校验");
  expect(get).toHaveBeenCalledTimes(2);
  press("暂停下载");
  await screen.findByText("已暂停");
  expect(get.mock.calls.every(([, init]) => init.signal?.aborted)).toBe(true);
  press("继续下载");
  expect(get).toHaveBeenCalledTimes(4);
  await act(async () => { window.dispatchEvent(new Event("pagehide")); });
  expect(get.mock.calls.every(([, init]) => init.signal?.aborted)).toBe(true);
  expect(screen.getByText("选择 .mrpack 或 ZIP")).toBeVisible();
  expect(screen.queryByText("public-3.jar")).toBeNull();
});

it.each([206, 200])("keeps a paused prefix on the page, handles a %i reply and verifies the full ZIP", async status => {
  const file = row(1);
  const offset = 256 * 1024;
  const bytes = Buffer.alloc(offset * 2, 65);
  bytes.fill(66, offset);
  file.fileSize = bytes.length;
  file.hashes = { sha1: createHash("sha1").update(bytes).digest("hex"), sha512: createHash("sha512").update(bytes).digest("hex") };
  await load(pack([file]));
  const headers = { "Content-Length": String(bytes.length), ETag: '"same"' };
  const cors = (r: Response) => Object.defineProperties(r, { url: { value: source(1) }, type: { value: "cors" } });
  const cancel = vi.fn();
  let observed = false;
  get.mockResolvedValueOnce(cors(new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(Uint8Array.from(bytes.subarray(0, offset))); },
    pull() { observed = true; },
    cancel,
  }), { headers })));
  press("下载并校验");
  await waitFor(() => expect(observed).toBe(true));
  press("暂停下载");
  await screen.findByText("已暂停");
  expect(cancel).toHaveBeenCalledOnce();
  expect(screen.getByText("50%")).toBeVisible();
  expect(screen.getByText(/已保留 256.0 KiB 未完成数据/)).toBeVisible();
  expect(screen.queryByRole("button", { name: /保存.*ZIP/ })).toBeNull();
  press("返回选择");
  expect(screen.getByRole("alert")).toHaveTextContent("离开本批会清除 256.0 KiB");
  press("留在本批");
  expect(get).toHaveBeenCalledTimes(1);
  const body = Uint8Array.from(status === 206 ? bytes.subarray(offset) : bytes);
  get.mockResolvedValueOnce(cors(new Response(body, {
    status, headers: status === 206 ? { ...headers, "Content-Length": String(body.length),
      "Content-Range": `bytes ${offset}-${bytes.length - 1}/${bytes.length}` } : headers,
  })));
  press("继续下载");
  await screen.findByText("全部通过校验");
  expect(get).toHaveBeenCalledTimes(2);
  expect(new Headers(get.mock.calls[1]![1].headers).get("range")).toBe(`bytes=${offset}-`);
  expect(screen.getByText(status === 206 ? /续传复用 256.0 KiB/ : /已从头接收/)).toBeVisible();
  press("保存 1 个模组 ZIP");
  await waitFor(() => expect(clicked).toHaveLength(1));
  const data = await readLocalFile(save.mock.calls[0]![0], new AbortController().signal);
  expect(Buffer.from(data).equals(storedArchive([[file.path, bytes]]))).toBe(true);
});

const chooseLanes = (n: number) => fireEvent.click(screen.getByRole("radio", { name: n + " 个" }));

it("opts into large files first without changing the checklist, ZIP, or a running queue on resize", async () => {
  const ids = [1, 22, 333, 4444];
  const pending: (() => void)[] = [];
  get.mockImplementation(url => new Promise(resolve => {
    const n = ids.find(v => source(v) === url)!;
    pending.push(() => resolve(response(n)));
  }));
  await load(pack(ids.map(n => row(n))));
  const control = screen.getByRole("checkbox", { name: "大文件优先" });
  expect(control).not.toBeChecked();
  fireEvent.click(control);
  expect(control).toHaveAccessibleDescription(/剩余数据多的文件先开始/);
  chooseLanes(1);
  expect(control).toHaveAccessibleDescription(/单个下载按清单顺序/);
  chooseLanes(4);
  expect(control).toHaveAccessibleDescription(/无需排队/);
  chooseLanes(2);
  expect(get).not.toHaveBeenCalled();
  press("下载并校验");
  expect(get.mock.calls.map(([url]) => url)).toEqual([4444, 333].map(source));
  expect(screen.getByText("本次大文件优先")).toBeVisible();
  expect(screen.queryByRole("checkbox", { name: "大文件优先" })).toBeNull();
  chooseLanes(4);
  expect(get.mock.calls.map(([url]) => url)).toEqual([...ids].reverse().map(source));
  expect(screen.getByText("本次大文件优先")).toBeVisible();
  pending.forEach(done => done());
  await screen.findByText("全部通过校验");
  expect(screen.queryByText("本次大文件优先")).toBeNull();
  press("保存 4 个模组 ZIP");
  await waitFor(() => expect(clicked).toHaveLength(1));
  expect(Buffer.from(await readLocalFile(save.mock.calls[0]![0], new AbortController().signal)))
    .toEqual(storedArchive(ids.map(n => [row(n).path, Buffer.from(String(n))])));
});

it("keeps a local match out of the large-first queue and uses manifest order again after opting out", async () => {
  const ids = [1, 22, 333, 4444, 55555];
  get.mockImplementation(() => new Promise(() => {}));
  await load(pack(ids.map(n => row(n))));
  fireEvent.click(screen.getByRole("checkbox", { name: "大文件优先" }));
  input(firstJars, fromDisk("55555"));
  await screen.findByText("还差 4 个模组");
  expect(get).not.toHaveBeenCalled();
  press("下载剩余 4 个");
  expect(get.mock.calls.map(([url]) => url)).toEqual([4444, 333].map(source));
  press("暂停下载");
  await screen.findByText("已暂停");
  const toggle = screen.getByRole("checkbox", { name: "大文件优先" });
  expect(toggle).toBeChecked();
  fireEvent.click(toggle);
  press("继续下载");
  expect(get.mock.calls.map(([url]) => url)).toEqual([4444, 333, 1, 22].map(source));
  expect(screen.queryByText("本次大文件优先")).toBeNull();
  press("暂停下载");
  await screen.findByText("已暂停");
});

it("avoids showing a priority control when a batch has no more than two files", async () => {
  await load(pack([row(1), row(22)]));
  expect(screen.queryByRole("checkbox", { name: "大文件优先" })).toBeNull();
});

it("raises the running limit and drains without terminating files or admitting replacements too soon", async () => {
  const pending = new Map<number, () => void>();
  get.mockImplementation(address => new Promise(resolve => {
    const n = Number(address.match(/public-(\d+)\.jar$/)?.[1]);
    pending.set(n, () => resolve(response(n)));
  }));
  await load(pack(Array.from({ length: 7 }, (_, i) => row(i + 1))));
  chooseLanes(1);
  press("下载并校验");
  expect(get).toHaveBeenCalledTimes(1);
  chooseLanes(4);
  expect(get.mock.calls.map(([url]) => url)).toEqual([1, 2, 3, 4].map(source));
  chooseLanes(1);
  expect(screen.getByText(/正在调至 1 个/)).toBeVisible();
  expect(screen.getByText(/空出位置后按新上限继续/)).toBeVisible();
  expect(get.mock.calls.every(([, { signal }]) => signal && !signal.aborted)).toBe(true);
  for (const n of [4, 2, 1]) {
    pending.get(n)!();
    await waitFor(() => expect(screen.getAllByText(/校验通过 ·/)).toHaveLength([4, 2, 1].indexOf(n) + 1));
    expect(get).toHaveBeenCalledTimes(4);
  }
  expect(screen.getByText("1 个文件下载中 · 最多 1 个")).toBeVisible();
  pending.get(3)!();
  await waitFor(() => expect(get).toHaveBeenCalledTimes(5));
  chooseLanes(2);
  expect(get).toHaveBeenCalledTimes(6);
  pending.get(5)!();
  pending.get(6)!();
  await waitFor(() => expect(get).toHaveBeenCalledTimes(7));
  pending.get(7)!();
  await screen.findByText("全部通过校验");
  expect(get.mock.calls.map(([url]) => url)).toEqual([1, 2, 3, 4, 5, 6, 7].map(source));
  expect(screen.queryByRole("radio")).toBeNull();
  expect(button("保存 7 个模组 ZIP")).toBeEnabled();
});

const unavailable = (n: number, status: number, seconds?: string) =>
  Object.defineProperties(new Response("private error", { status, headers: seconds ? { "Retry-After": seconds } : {} }), {
    url: { value: source(n) }, type: { value: "cors" },
  });

const fromDisk = (contents: string, name = "private-file.jar") => new File([contents], name);
const firstJars = "先用本地 JAR（选择文件）";
const moreJars = "从本机补齐（选择文件）";
const pickZip = "选择方屿模组 ZIP";
const savedMods = (...ids: number[]) => new File([Uint8Array.from(
  storedArchive(ids.map(n => [row(n).path, Buffer.from(String(n))]))
)], "my-private-previous-partial.ZIP");

const choosePrevious = async (...archives: File[]) => {
  expect(button("选择 ZIP")).toBeEnabled();
  await act(async () => { press("选择 ZIP"); });
  input("核对已有的模组 ZIP", ...archives);
};

it("can use an early ZIP to skip matching mods, or rebuild a complete instance with one confirmed download", async () => {
  await load(pack([row(1), row(2), row(3), row(4, "optional")]));
  await choosePrevious(savedMods(1, 4), savedMods(1, 3));
  await screen.findByText("已匹配 3 / 4 个模组");
  expect(screen.getByText(/2 份模组 ZIP · 可复用 3 B/)).toBeVisible();
  expect(screen.getByText("已选 1 个 · 1 B")).toBeVisible();
  expect(screen.queryByText(/my-private/)).toBeNull();
  press("为新实例组包");
  expect(screen.getByLabelText("public-4.jar")).not.toBeChecked();
  press("准备模组包");
  await screen.findByRole("button", { name: "下载剩余 1 个" });
  expect(get).not.toHaveBeenCalled();
  get.mockResolvedValueOnce(response(2));
  press("下载剩余 1 个");
  await screen.findByText("全部通过校验");
  press("保存 3 个模组 ZIP");
  await waitFor(() => expect(clicked).toHaveLength(1));
  const data = await readLocalFile(save.mock.calls[0]![0], new AbortController().signal);
  expect(Buffer.from(data)).toEqual(storedArchive([1, 2, 3].map(i => [row(i).path, Buffer.from(String(i))])));
  expect(get.mock.calls.map(([url]) => url)).toEqual([source(2)]);
});

it("takes a ZIP drop and keeps the last successful match if the replacement is invalid, mixed or cancelled", async () => {
  await load(pack([row(1), row(2)]));
  const dropOn = button("选择 ZIP").closest("section")!;
  await act(async () => { fireEvent.drop(dropOn, { dataTransfer: { types: ["Files"], files: [savedMods(1)] } }); });
  await screen.findByText("已匹配 1 / 2 个模组");
  press("为新实例组包");
  await choosePrevious(savedMods(2), new File(["x"], "PRIVATE.zip"));
  await screen.findByText(/请选方屿下载工具保存的模组 ZIP/);
  expect(button("为新实例组包")).toHaveAttribute("aria-pressed", "true");
  expect(screen.queryByText(/PRIVATE/)).toBeNull();
  fireEvent.drop(dropOn, { dataTransfer: { types: ["Files"], files: [savedMods(2), assembled(1)] } });
  await screen.findByText(/请一次选择 1 至 8 份不同/);
  expect(screen.getByText("已匹配 1 / 2 个模组")).toBeVisible();
  const slow = savedMods(2);
  const slice = slow.slice.bind(slow);
  vi.spyOn(slow, "slice").mockImplementation((...args) => {
    const part = slice(...args);
    return Object.defineProperty(part, "arrayBuffer", { value: () => new Promise(() => {}) });
  });
  await choosePrevious(slow);
  await screen.findByRole("button", { name: "取消核对" });
  press("取消核对");
  await waitFor(() => expect(button("选择 ZIP")).toBeEnabled());
  expect(screen.getByText(/1 份模组 ZIP · 可复用 1 B/)).toBeVisible();
  expect(button("为新实例组包")).toHaveAttribute("aria-pressed", "true");
  expect(get).not.toHaveBeenCalled();
  press("清除核对");
  expect(screen.queryByText(/份模组 ZIP · 可复用/)).toBeNull();
});

it("allows a fully matched ZIP to be rebuilt without asking the CDN and clears counts on a JAR selection", async () => {
  await load(pack([row(1), row(2)]));
  await choosePrevious(savedMods(1, 2));
  await screen.findByText("已匹配 2 / 2 个模组");
  press("为新实例组包");
  press("准备模组包");
  await screen.findByRole("button", { name: "保存 2 个模组 ZIP" });
  press("保存 2 个模组 ZIP");
  await waitFor(() => expect(clicked).toHaveLength(1));
  press("返回选择");
  await chooseLocalJars(assembled(1));
  await screen.findByText("已匹配 1 / 2 个模组");
  expect(screen.queryByText(/份模组 ZIP · 可复用/)).toBeNull();
  expect(get).not.toHaveBeenCalled();
});

it("combines only selected versions offline and keeps the optional selection on return", async () => {
  await load(pack([row(1), row(2), row(3, "optional")]));
  press("合并各批 ZIP");
  expect(screen.getByRole("heading", { name: "合并模组 ZIP" })).toHaveFocus();
  expect(screen.queryByRole("button", { name: "下载并校验" })).toBeNull();
  input("选择要合并的模组 ZIP", savedMods(2, 3), savedMods(1, 2));
  await screen.findByText("2 份 ZIP · 找到 2 / 2 个模组");
  expect(screen.getByText(/跳过 1 个/)).toHaveTextContent(/1 份重复副本/);
  expect(save).not.toHaveBeenCalled();
  press("合并并下载 ZIP");
  await screen.findByText(/已请求浏览器保存合并文件/);
  expect(clicked).toHaveLength(1);
  expect(clicked[0]).toMatch(/^BlockIsle-mods-[a-f0-9]{12}-merged\.zip$/);
  const blob = save.mock.calls[0]![0];
  const output = await readLocalFile(blob, new AbortController().signal);
  expect(Buffer.from(output)).toEqual(storedArchive([[row(1).path, Buffer.from("1")], [row(2).path, Buffer.from("2")]]));
  expect(document.body.textContent).not.toContain("private-previous");
  press("返回选择");
  expect(screen.getByRole("checkbox", { name: "public-3.jar" })).not.toBeChecked();
  fireEvent.click(screen.getByRole("checkbox", { name: "public-3.jar" }));
  press("合并各批 ZIP");
  input("选择要合并的模组 ZIP", savedMods(2), savedMods(1));
  await screen.findByText(/还缺 1 个。请重新选齐/);
  expect(screen.queryByRole("button", { name: "合并并下载 ZIP" })).toBeNull();
  input("选择要合并的模组 ZIP", savedMods(3), savedMods(1, 2));
  await screen.findByText("2 份 ZIP · 找到 3 / 3 个模组");
  input("选择要合并的模组 ZIP", savedMods(3), new File(["invalid"], "private.zip"));
  await screen.findByText(/无法读取模组 ZIP/);
  expect(screen.queryByRole("button", { name: "合并并下载 ZIP" })).toBeNull();
  press("返回选择");
  expect(screen.getByRole("checkbox", { name: "public-3.jar" })).toBeChecked();
  expect(save).toHaveBeenCalledOnce();
  expect(get).not.toHaveBeenCalled();
});

it("allows cancellation during staged writing and never starts a fallback without a click", async () => {
  vi.stubGlobal("isSecureContext", true);
  let release!: () => void;
  const write = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
  const abort = vi.fn(async () => {}), close = vi.fn(async () => {});
  const handle = { name: "chosen.zip", getFile: async () => ({ size: 0, lastModified: 7 }),
    createWritable: async () => ({ write, abort, close }) };
  const pick = vi.fn(async () => handle);
  vi.stubGlobal("showSaveFilePicker", pick);
  await load(pack([row(1), row(2)]));
  press("合并各批 ZIP");
  input("选择要合并的模组 ZIP", savedMods(2), savedMods(1));
  await screen.findByRole("button", { name: "选择位置并合并" });
  expect(pick).not.toHaveBeenCalled();
  press("选择位置并合并");
  await waitFor(() => expect(write).toHaveBeenCalledOnce());
  expect(button("返回选择")).toBeDisabled();
  press("取消合并");
  await act(async () => { release(); });
  await screen.findByText(/已取消，原来的模组 ZIP/);
  expect(clicked).toEqual([]);
  expect(abort).toHaveBeenCalledOnce();
  expect(close).not.toHaveBeenCalled();
  press("改用浏览器下载");
  await screen.findByText(/已请求浏览器保存合并文件/);
  expect(clicked).toHaveLength(1);
  expect(pick).toHaveBeenCalledOnce();
  expect(get).not.toHaveBeenCalled();
});

it("invalidates a pending save on pagehide and prevents a late picker from writing", async () => {
  let resolve!: (handle: unknown) => void;
  const picker = vi.fn(() => new Promise(ready => { resolve = ready; }));
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("showSaveFilePicker", picker);
  await load(pack([row(1), row(2)]));
  press("合并各批 ZIP");
  input("选择要合并的模组 ZIP", savedMods(2), savedMods(1));
  fireEvent.click(await screen.findByRole("button", { name: "选择位置并合并" }));
  expect(picker).toHaveBeenCalledOnce();
  act(() => { window.dispatchEvent(new Event("pagehide")); });
  const getFile = vi.fn();
  await act(async () => { resolve({ name: "test.zip", getFile }); });
  expect(getFile).not.toHaveBeenCalled();
  expect(screen.getByText("选择 .mrpack 或 ZIP")).toBeVisible();
  expect(save).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
});

const setOutput = (value: "browser" | "file" | "separate") =>
  fireEvent.change(screen.getByRole("combobox", { name: "保存方式" }), { target: { value } });
const split = () => fireEvent.change(screen.getByRole("combobox", { name: "每批目标" }), { target: { value: "8" } });
const twoBatches = () => pack([row(1), row(2, "required", 8 * 1024 ** 2)]);

const largeLocalRow = () => {
  const bytes = Buffer.alloc(8 * 1024 ** 2, 9);
  const last = row(2, "required", bytes.length);
  last.hashes.sha1 = createHash("sha1").update(bytes).digest("hex");
  last.hashes.sha512 = createHash("sha512").update(bytes).digest("hex");
  return { bytes, last, file: new File([Uint8Array.from(bytes)], "renamed.jar") };
};

it("builds a complete multi-batch instance locally without offering network controls", async () => {
  const { bytes, last, file } = largeLocalRow();
  await load(pack([row(1), last]));
  await chooseLocalJars(assembled(1), file);
  await screen.findByText("已匹配 2 / 2 个模组", {}, { timeout: 4000 });
  press("为新实例组包");
  split();
  setOutput("browser");
  expect(screen.queryByRole("radiogroup", { name: "同时下载的文件数" })).toBeNull();
  expect(screen.getByText(/全程离线/)).toBeVisible();
  press("离线组包 2 批");
  expect(screen.getByRole("heading", { name: "连续组包" })).toHaveFocus();
  await screen.findByText("可以保存 ZIP 了", {}, { timeout: 4000 });
  expect(screen.getByText(/本机已复用 2 \/ 2 个/)).toBeVisible();
  press("保存合并的 ZIP");
  const data = await readLocalFile(save.mock.calls[0]![0], new AbortController().signal);
  expect(Buffer.from(data).equals(storedArchive([[row(1).path, Buffer.from("1")], [last.path, bytes]]))).toBe(true);
  expect(get).not.toHaveBeenCalled();
});

it("authorizes just the missing batch after a local match and forgets continuous mode on a selection change", async () => {
  const { last, file } = largeLocalRow();
  await load(pack([row(1), last]));
  await chooseLocalJars(file);
  await screen.findByText("已匹配 1 / 2 个模组", {}, { timeout: 4000 });
  press("为新实例组包");
  split();
  setOutput("browser");
  expect(get).not.toHaveBeenCalled();
  expect(screen.queryByText("大文件双路")).toBeNull();
  expect(screen.getByText(/可复用 1 个 · 待补齐 1 个/)).toBeVisible();
  get.mockResolvedValueOnce(response(1));
  press("下载缺少项并组包 2 批");
  await screen.findByText("可以保存 ZIP 了", {}, { timeout: 4000 });
  expect(screen.getByText(/本机已复用 1 \/ 1 个/)).toBeVisible();
  expect(get.mock.calls.map(([url]) => url)).toEqual([source(1)]);
  press("保存合并的 ZIP");
  press("返回选择");
  press("只补缺");
  expect(button("下载并校验")).toBeEnabled();
  press("为新实例组包");
  expect(button("准备第 1 批")).toBeEnabled();
});

it("offers early export instead of silently downloading a changed, previously matched JAR", async () => {
  const { last, file } = largeLocalRow();
  const altered = assembled(1);
  await load(pack([last, row(1)]));
  await chooseLocalJars(altered, file);
  await screen.findByText("已匹配 2 / 2 个模组", {}, { timeout: 4000 });
  Object.defineProperty(altered, "arrayBuffer", { value: async () => Uint8Array.of(55).buffer });
  press("为新实例组包");
  split();
  setOutput("browser");
  press("离线组包 2 批");
  await screen.findByText(/本批尚未联网/, {}, { timeout: 4000 });
  expect(button("重新核对本批")).toBeEnabled();
  press("提前保存 1 个模组");
  press("确认提前结束");
  await screen.findByText("可以保存 ZIP 了");
  expect(screen.getByText(/另有 1 个未保存/)).toBeVisible();
  expect(get).not.toHaveBeenCalled();
});

it("requires a specific continuous gesture and asks for one browser save after every group passes", async () => {
  const { bytes, last } = largeLocalRow();
  await load(pack([row(1), last, row(3, "optional")]));
  split();
  expect(button("下载第 1 批")).toBeEnabled();
  setOutput("browser");
  expect(button("连续下载 2 批")).toBeEnabled();
  press("包含可选");
  expect(button("下载第 1 批")).toBeEnabled();
  expect(screen.getByRole("combobox", { name: "保存方式" })).toHaveValue("separate");
  press("只选必需");
  setOutput("browser");
  expect(get).not.toHaveBeenCalled();
  get.mockResolvedValueOnce(response(1)).mockResolvedValueOnce(Object.defineProperties(
    new Response(Uint8Array.from(bytes)), { url: { value: source(2) }, type: { value: "cors" } }));
  press("连续下载 2 批");
  expect(screen.getByRole("heading", { name: "连续下载" })).toHaveFocus();
  await screen.findByText("可以保存 ZIP 了", {}, { timeout: 4000 });
  expect(get.mock.calls.map(([url]) => url)).toEqual([source(1), source(2)]);
  expect(clicked).toHaveLength(0);
  press("返回选择");
  expect(button("不保存并返回")).toBeEnabled();
  press("留在本页");
  press("保存合并的 ZIP");
  expect(clicked).toHaveLength(1);
  const data = await readLocalFile(save.mock.calls[0]![0], new AbortController().signal);
  expect(Buffer.from(data).equals(storedArchive([[row(1).path, Buffer.from("1")], [last.path, bytes]]))).toBe(true);
  press("返回选择");
  expect(screen.getByLabelText("public-3.jar")).not.toBeChecked();
  expect(get).toHaveBeenCalledTimes(2);
});

const pausedSecondBatch = async () => {
  const { bytes, last } = largeLocalRow();
  const original = pack([row(1), last]);
  await load(original);
  split();
  setOutput("browser");
  let read = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(Uint8Array.from(bytes.subarray(0, 127))); },
    pull() { read = true; },
  });
  get.mockResolvedValueOnce(response(1)).mockResolvedValueOnce(Object.defineProperties(
    new Response(body), { url: { value: source(2) }, type: { value: "cors" } }));
  press("连续下载 2 批");
  await waitFor(() => expect(read).toBe(true));
  press("暂停连续下载");
  await screen.findByRole("button", { name: "保存本批进度" });
  return { bytes, original };
};

it("offers a separate current checkpoint and an earlier ZIP without starting another transfer", async () => {
  await pausedSecondBatch();
  expect(screen.getByText(/前面的批次请另外/)).toBeVisible();
  save.mockImplementationOnce(() => { throw new Error("private path"); });
  press("保存本批进度");
  await screen.findByText(/未能保存本批进度/);
  expect(clicked).toEqual([]);
  expect(screen.queryByText(/private path/)).toBeNull();
  press("保存本批进度");
  await screen.findByText(/已请求保存 .biresume/);
  expect(button("重新保存本批进度")).toBeEnabled();
  expect(clicked[0]).toMatch(/-batch-2\.biresume$/);
  expect(save.mock.calls[1]![0].size).toBe(52 + 112 * 2 + 32 + 127);
  expect(button("继续下载余下批次")).toBeEnabled();
  press("提前保存 1 个模组");
  press("确认提前结束");
  await screen.findByText("可以保存 ZIP 了");
  press("保存合并的 ZIP");
  expect(clicked[1]).toMatch(/-partial\.zip$/);
  const zip = await readLocalFile(save.mock.calls[2]![0], new AbortController().signal);
  expect(Buffer.from(zip)).toEqual(storedArchive([[row(1).path, Buffer.from("1")]]));
  press("返回选择");
  input("选择下载进度文件", new File([save.mock.calls[1]![0]], "my.biresume"));
  expect(await screen.findByText(/已从本机读取/)).toHaveTextContent("127 B");
  expect(get).toHaveBeenCalledTimes(2);
});

const savedSplit = async () => {
  const { bytes } = await pausedSecondBatch();
  press("保存本批进度");
  await screen.findByText(/已请求保存 .biresume/);
  press("提前保存 1 个模组");
  press("确认提前结束");
  await screen.findByText("可以保存 ZIP 了");
  press("保存合并的 ZIP");
  const previous = new File([save.mock.calls[1]![0]], "old.zip");
  press("返回选择");
  input("选择下载进度文件", new File([save.mock.calls[0]![0]], "my.biresume"));
  fireEvent.click(await screen.findByText("续传到一个 ZIP（共 2 批）"));
  return { bytes, previous };
};

it("joins an earlier ZIP and a restored range only after a separate continuous action", async () => {
  const { bytes, previous } = await savedSplit();
  expect(button("续传并合并为 ZIP")).toBeDisabled();
  expect(screen.getByText(/还需联网获取 1 个文件/)).toHaveTextContent("8.0 MiB");
  const wrong = new File([Uint8Array.from(storedArchive([[row(3).path, Buffer.from("3")]]))], "unrelated.zip");
  input("选择此前各批的 ZIP", wrong);
  expect(await screen.findByText(/还缺 1 个/)).toHaveTextContent("public-1.jar");
  expect(button("续传并合并为 ZIP")).toBeDisabled();
  input("选择此前各批的 ZIP", previous);
  await screen.findByText("已匹配前 1 批");
  input("选择此前各批的 ZIP", new File(["x"], "damaged.zip"));
  await screen.findByText(/仍使用上次核对过的文件/);
  expect(get).toHaveBeenCalledTimes(2);
  get.mockResolvedValueOnce(Object.defineProperties(new Response(Uint8Array.from(bytes.subarray(127)), {
    status: 206, headers: { "content-range": "bytes 127-" + (bytes.length - 1) + "/" + bytes.length },
  }), { url: { value: source(2) }, type: { value: "cors" } }));
  press("续传并合并为 ZIP");
  await screen.findByText("可以保存 ZIP 了", {}, { timeout: 5000 });
  expect(get.mock.calls.map(([url]) => url)).toEqual([source(1), source(2), source(2)]);
  expect(new Headers(get.mock.calls[2]![1].headers).get("Range")).toBe("bytes=127-");
  press("保存合并的 ZIP");
  const zip = await readLocalFile(save.mock.calls[2]![0], new AbortController().signal);
  expect(Buffer.from(zip).equals(storedArchive([[row(1).path, Buffer.from("1")], [row(2).path, bytes]]))).toBe(true);
});

it("cannot switch back to the originally restored selection after changing the live batch", async () => {
  const { previous } = await savedSplit();
  input("选择此前各批的 ZIP", previous);
  await screen.findByText("已匹配前 1 批");
  expect(button("续传并合并为 ZIP")).toBeEnabled();
  get.mockImplementationOnce(() => new Promise<Response>(() => {}));
  press("继续下载");
  expect(screen.queryByText("续传到一个 ZIP（共 2 批）")).toBeNull();
  press("暂停下载");
  await screen.findByRole("heading", { name: "第 2 / 2 批 · 已暂停" });
  expect(screen.queryByText("续传到一个 ZIP（共 2 批）")).toBeNull();
});

it("can stop after a verified batch and publish only the selected partial ZIP", async () => {
  await load(twoBatches());
  split();
  setOutput("browser");
  get.mockResolvedValueOnce(response(1)).mockImplementationOnce(() => new Promise<Response>(() => {}));
  press("连续下载 2 批");
  await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  press("暂停连续下载");
  fireEvent.click(await screen.findByRole("button", { name: "提前保存 1 个模组" }));
  expect(get).toHaveBeenCalledTimes(2);
  expect(save).not.toHaveBeenCalled();
  press("确认提前结束");
  await screen.findByText(/这份 ZIP 只含 1 个已校验的模组/);
  press("保存合并的 ZIP");
  expect(clicked[0]).toMatch(/-partial\.zip$/);
  const result = await readLocalFile(save.mock.calls[0]![0], new AbortController().signal);
  expect(Buffer.from(result)).toEqual(storedArchive([[row(1).path, Buffer.from("1")]]));
  expect(get).toHaveBeenCalledTimes(2);
});

it("keeps a source wait across cancellation, including the original per-batch button", async () => {
  await load(twoBatches());
  split();
  setOutput("browser");
  get.mockResolvedValueOnce(Object.defineProperties(
    new Response(null, { status: 429, headers: { "retry-after": "120" } }),
    { url: { value: source(1) }, type: { value: "cors" } }));
  press("连续下载 2 批");
  expect(await screen.findByRole("button", { name: "继续下载余下批次" })).toBeDisabled();
  press("放弃本次下载");
  press("留在本页");
  press("放弃本次下载");
  press("确认放弃下载");
  fireEvent.click(await screen.findByRole("button", { name: "返回选择" }));
  expect(button("连续下载 2 批")).toBeDisabled();
  setOutput("separate");
  expect(button("下载第 1 批")).toBeDisabled();
  expect(get).toHaveBeenCalledTimes(1);
});

it("avoids opening a destination when unsupported and never fetches if the direct picker is cancelled", async () => {
  vi.stubGlobal("isSecureContext", true);
  const picker = vi.fn().mockRejectedValue(new DOMException("private", "AbortError"));
  vi.stubGlobal("showSaveFilePicker", picker);
  await load(pack([row(1), row(2, "required", MAX_BATCH_BYTES)]));
  expect(screen.queryByRole("option", { name: /浏览器保存/ })).toBeNull();
  setOutput("file");
  press("选择位置并下载 2 批");
  expect(picker).toHaveBeenCalledOnce();
  await screen.findByText("已取消");
  expect(get).not.toHaveBeenCalled();
  expect(clicked).toHaveLength(0);
});

it("keeps pagehide and return from silently granting permission to future groups", async () => {
  let signal: AbortSignal | null | undefined;
  get.mockImplementation((_url, options) => {
    signal = options.signal;
    return new Promise<Response>(() => {});
  });
  await load(twoBatches());
  split();
  setOutput("browser");
  press("连续下载 2 批");
  await waitFor(() => expect(signal).toBeDefined());
  const leave = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(leave);
  expect(leave.defaultPrevented).toBe(true);
  await act(async () => { window.dispatchEvent(new Event("pagehide")); });
  expect(signal?.aborted).toBe(true);
  expect(get).toHaveBeenCalledTimes(1);
  expect(screen.getByText("选择 .mrpack 或 ZIP")).toBeVisible();
  expect(save).not.toHaveBeenCalled();
});

it("checks the last ZIP selection again only on request and exports separate batches offline", async () => {
  const bytes = Buffer.alloc(8 * 1024 ** 2, 4);
  const large = row(2, "required", bytes.byteLength);
  large.hashes.sha1 = createHash("sha1").update(bytes).digest("hex");
  large.hashes.sha512 = createHash("sha512").update(bytes).digest("hex");
  const second = new File([Uint8Array.from(storedArchive([[large.path, bytes]]))], "PRIVATE-other.zip");
  await load(pack([row(1), large, row(3)]));
  fireEvent.change(screen.getByRole("combobox", { name: "每批目标" }), { target: { value: "8" } });
  input(pickZip, savedMods(3, 1), second);
  await screen.findByText("第 1 / 3 批 · 全部通过校验");
  expect(screen.queryByRole("button", { name: /用上次的/ })).toBeNull();
  for (const n of [2, 3]) {
    press("保存 1 个模组 ZIP");
    const reuse = await screen.findByRole("button", { name: "用上次的 2 份 ZIP 核对第 " + n + " 批" });
    expect(reuse).toHaveAccessibleDescription(/重新核对/);
    expect(get).not.toHaveBeenCalled();
    fireEvent.click(reuse);
    await screen.findByText("第 " + n + " / 3 批 · 全部通过校验");
    expect(screen.queryByText(/PRIVATE/)).toBeNull();
  }
  expect(screen.queryByRole("button", { name: /用上次的/ })).toBeNull();
  press("保存 1 个模组 ZIP");
  await waitFor(() => expect(save).toHaveBeenCalledTimes(3));
  for (const [i, expected] of [Buffer.from("1"), bytes, Buffer.from("3")].entries()) {
    const actual = await readLocalFile(save.mock.calls[i]![0], new AbortController().signal);
    expect(Buffer.from(actual).equals(storedArchive([[row(i + 1).path, expected]]))).toBe(true);
  }
  expect(get).not.toHaveBeenCalled();
  press("合并各批 ZIP");
  input("选择要合并的模组 ZIP", ...save.mock.calls.map(([data], i) => new File([data], "part-" + i + ".zip")));
  await screen.findByText("3 份 ZIP · 找到 3 / 3 个模组");
  press("合并并下载 ZIP");
  await screen.findByText(/已请求浏览器保存合并文件/);
  const expected = storedArchive([[row(1).path, Buffer.from("1")], [large.path, bytes], [row(3).path, Buffer.from("3")]]);
  const output = await readLocalFile(save.mock.calls[3]![0], new AbortController().signal);
  expect(Buffer.from(output).equals(expected)).toBe(true);
  press("返回最后一批");
  expect(button("重新保存 ZIP")).toBeEnabled();
  expect(get).not.toHaveBeenCalled();
});

it("keeps the last working ZIP set after a malformed selection and waits for missing files", async () => {
  await load(pack([row(1), row(2), row(3, "required", MAX_BATCH_BYTES)]));
  input(pickZip, savedMods(1));
  await screen.findByText(/第 1 \/ 2 批 · 还差 1 个模组/);
  input(moreJars, new File(["not an archive"], "PRIVATE-invalid.zip"), savedMods(2));
  await screen.findByRole("alert");
  input(moreJars, new File(["2"], "two.jar"));
  await screen.findByText("第 1 / 2 批 · 全部通过校验");
  press("保存 2 个模组 ZIP");
  fireEvent.click(await screen.findByRole("button", { name: "用上次的 1 份 ZIP 核对第 2 批" }));
  await screen.findByText("第 2 / 2 批 · 还差 1 个模组");
  expect(screen.getByText(/已核对模组 ZIP/)).toHaveTextContent("已跳过 1 个本批未使用的文件。其他批次可以另行核对。");
  expect(button("下载剩余 1 个")).toBeEnabled();
  expect(get).not.toHaveBeenCalled();
});

it("combines previous ZIPs offline and writes just the matching JARs in new manifest order", async () => {
  await load(pack([row(3), row(1), row(2), row(4, "optional")]));
  expect(button("复用模组 ZIP")).toHaveAccessibleDescription(/8 份 ZIP/);
  input(pickZip, savedMods(2, 5, 4), savedMods(3, 2), savedMods(1));
  await screen.findByText("全部通过校验");
  const summary = screen.getByText(/已核对 3 份模组 ZIP/);
  expect(summary).toHaveTextContent("本次补齐 3 个");
  expect(summary).toHaveTextContent("已跳过 3 个");
  expect(document.body.textContent).not.toContain("my-private");
  expect(get).not.toHaveBeenCalled();
  press("保存 3 个模组 ZIP");
  await waitFor(() => expect(clicked).toHaveLength(1));
  const read = (file: Blob) => readLocalFile(file, new AbortController().signal);
  expect(new Uint8Array(await read(save.mock.calls[0]![0]))).toEqual(new Uint8Array(await read(savedMods(3, 1, 2))));
});

it("keeps the pre-existing batch on a damaged ZIP and cancels while reading a later directory", async () => {
  await load(pack([row(1), row(2), row(3)]));
  input(firstJars, fromDisk("1"));
  await screen.findByText("还差 2 个模组");
  input(moreJars, savedMods(2), new File(["invalid"], "PRIVATE-bad.zip"));
  expect(await screen.findByRole("alert")).toHaveTextContent(/ZIP/);
  expect(document.body.textContent).not.toContain("PRIVATE");
  expect(button("保存 1 个模组 ZIP")).toBeEnabled();
  const slow = savedMods(3);
  const slice = slow.slice.bind(slow);
  vi.spyOn(slow, "slice").mockImplementation((...args) =>
    Object.defineProperty(slice(...args), "arrayBuffer", { value: () => new Promise(() => {}) }));
  input(moreJars, savedMods(2), slow);
  await screen.findByText("正在核对模组 ZIP · 2 / 2");
  expect(button("保存 1 个模组 ZIP")).toBeDisabled();
  press("取消核对");
  await screen.findByText(/已取消本机核对/);
  expect(button("保存 1 个模组 ZIP")).toBeEnabled();
  const area = button("从本机补齐").closest(".pd-local")!;
  fireEvent.drop(area, { dataTransfer: { types: ["Files"], files: [savedMods(3), savedMods(2)] } });
  await screen.findByText("全部通过校验");
  expect(screen.getByText(/已核对 2 份模组 ZIP/)).toHaveTextContent("本次补齐 2 个");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(get).not.toHaveBeenCalled();
});

it("keeps the source cooldown while combining ZIPs and rejects a ninth before opening files", async () => {
  await load(pack([row(1), row(2), row(3)]));
  chooseLanes(1);
  get.mockResolvedValueOnce(unavailable(1, 429, "120"));
  press("下载并校验");
  await screen.findByText("下载源繁忙");
  const files = Array.from({ length: 9 }, () => savedMods(1));
  const slice = vi.spyOn(files[0]!, "slice");
  input(moreJars, ...files);
  expect(await screen.findByRole("alert")).toHaveTextContent(/8/);
  expect(slice).not.toHaveBeenCalled();
  input(moreJars, savedMods(2, 3), savedMods(1));
  await screen.findByText("全部通过校验");
  expect(screen.getByText(/已核对 2 份模组 ZIP/)).toHaveTextContent("本次补齐 3 个");
  press("返回选择");
  press("放弃并返回");
  expect(button("下载并校验")).toBeDisabled();
  expect(get).toHaveBeenCalledTimes(1);
});

it("reuses ZIP entries offline and asks before requesting just the missing selection", async () => {
  await load(pack([row(1), row(2), row(3), row(4, "optional")]));
  expect(button("复用模组 ZIP")).toHaveAccessibleDescription(/方屿保存的模组 ZIP/);
  expect(screen.getByLabelText(pickZip)).toHaveAttribute("accept", ".zip");
  expect(screen.getByLabelText(pickZip)).toHaveAttribute("multiple");
  expect(screen.getByLabelText(firstJars)).toHaveAttribute("accept", ".jar");
  input(pickZip, savedMods(3, 4, 5, 1));
  await screen.findByText("还差 1 个模组");
  expect(screen.getByText(/已核对模组 ZIP/)).toHaveTextContent("本次补齐 2 个");
  expect(screen.getByText(/已核对模组 ZIP/)).toHaveTextContent("已跳过 2 个");
  expect(screen.getAllByText(/本机补齐 · 校验通过/)).toHaveLength(2);
  expect(document.body.textContent).not.toContain("my-private");
  expect(get).not.toHaveBeenCalled();
  expect(screen.getByLabelText(moreJars)).toHaveAttribute("accept", ".jar,.zip");
  get.mockResolvedValueOnce(response(2));
  press("下载剩余 1 个");
  await screen.findByText("全部通过校验");
  expect(get.mock.calls.map(([url]) => url)).toEqual([source(2)]);
  press("保存 3 个模组 ZIP");
  await waitFor(() => expect(clicked).toHaveLength(1));
  const read = (f: Blob) => readLocalFile(f, new AbortController().signal);
  expect(new Uint8Array(await read(save.mock.calls[0]![0]))).toEqual(new Uint8Array(await read(savedMods(1, 2, 3))));
});

it("keeps verified contents after an incompatible ZIP and recovers via a partial ZIP drop", async () => {
  await load(pack([row(1), row(2)]));
  input(firstJars, fromDisk("1"));
  await screen.findByText("还差 1 个模组");
  input(moreJars, new File([pack()], "private-kit.zip"));
  expect(await screen.findByRole("alert")).toHaveTextContent(/ZIP/);
  expect(document.body.textContent).not.toContain("private-kit");
  expect(button("保存 1 个模组 ZIP")).toBeEnabled();
  const area = button("从本机补齐").closest(".pd-local")!;
  fireEvent.drop(area, { dataTransfer: { types: ["Files"], files: [savedMods(1, 2)] } });
  await screen.findByText("全部通过校验");
  expect(screen.getByText(/已核对模组 ZIP/)).toHaveTextContent("已跳过 1 个");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(button("保存 2 个模组 ZIP")).toBeEnabled();
  expect(get).not.toHaveBeenCalled();
});

it("uses a previously saved ZIP while the source is busy, without resetting the source deadline", async () => {
  await load(pack([row(1), row(2)]));
  chooseLanes(1);
  get.mockResolvedValueOnce(unavailable(1, 429, "120"));
  press("下载并校验");
  await screen.findByText("下载源繁忙");
  input(moreJars, savedMods(1, 2));
  await screen.findByText("全部通过校验");
  expect(screen.getByText(/已核对模组 ZIP/)).toHaveTextContent("本次补齐 2 个");
  press("返回选择");
  press("放弃并返回");
  expect(button("下载并校验")).toBeDisabled();
  expect(button("复用模组 ZIP")).toBeEnabled();
  expect(get).toHaveBeenCalledOnce();
});

it("packages an offline selection using manifest paths, excluding wrong, duplicate and unselected files", async () => {
  await load(pack([row(1), row(2), row(3, "optional")]));
  expect(button("先用本地 JAR")).toBeEnabled();
  input(firstJars, fromDisk("2", "私有二.JAR"), fromDisk("x"), fromDisk("2"), fromDisk("3"));
  await screen.findByText("还差 1 个模组");
  expect(screen.getByText(/本次补齐 1 个/)).toHaveTextContent("已跳过 3 个");
  expect(screen.getByText(/本机补齐 · 校验通过/)).toBeVisible();
  expect(document.body.textContent).not.toContain("私有二");
  const area = button("从本机补齐").closest(".pd-local")!;
  fireEvent.drop(area, { dataTransfer: { types: ["text/uri-list"], files: [fromDisk("1")] } });
  expect(screen.getByText("还差 1 个模组")).toBeVisible();
  fireEvent.drop(area, { dataTransfer: { types: ["Files"], files: [fromDisk("1", "renamed.jar")] } });
  await screen.findByText("全部通过校验");
  expect(screen.queryByRole("button", { name: "从本机补齐" })).toBeNull();
  expect(screen.getAllByText(/本机补齐 · 校验通过/)).toHaveLength(2);
  press("保存 2 个模组 ZIP");
  await waitFor(() => expect(clicked[0]).toMatch(/^BlockIsle-mods-[0-9a-f]{12}\.zip$/));
  expect(Buffer.from(await readLocalFile(save.mock.calls[0]![0], new AbortController().signal)))
    .toEqual(storedArchive([[row(1).path, Buffer.from("1")], [row(2).path, Buffer.from("2")]]));
  expect(get).not.toHaveBeenCalled();
});

it("only fetches remaining items after an explicit action, and accepts a local replacement for a bad response", async () => {
  await load(pack([row(1), row(2)]));
  input(firstJars, fromDisk("1"));
  await screen.findByText("还差 1 个模组");
  input(moreJars, fromDisk("x"));
  await screen.findByText(/没有找到本批可补齐的文件/);
  expect(get).not.toHaveBeenCalled();
  get.mockResolvedValueOnce(response(2, "x"));
  press("下载剩余 1 个");
  await screen.findByText("部分文件未通过");
  expect(screen.getByText(/SHA-512 校验未通过/)).toBeVisible();
  press("只看失败");
  input(moreJars, fromDisk("2"));
  await screen.findByText("全部通过校验");
  expect(screen.queryByText(/SHA-512 校验未通过/)).toBeNull();
  expect(screen.getAllByText(/本机补齐 · 校验通过/)).toHaveLength(2);
  expect(get.mock.calls.map(([url]) => url)).toEqual([source(2)]);
});

it("finishes locally while the source is cooling down without lifting its restriction on a later batch", async () => {
  await load(pack([row(1), row(2)]));
  chooseLanes(1);
  get.mockResolvedValueOnce(unavailable(1, 429, "120"));
  press("下载并校验");
  await screen.findByText("下载源繁忙");
  input(moreJars, fromDisk("2"));
  await screen.findByText(/本次补齐 1 个/);
  expect(button("继续下载 1 个文件")).toBeDisabled();
  expect(button("从本机补齐")).toBeEnabled();
  expect(screen.getByText(/HTTP 429/)).toBeVisible();
  input(moreJars, fromDisk("1"));
  await screen.findByText("全部通过校验");
  expect(screen.queryByText(/HTTP 429/)).toBeNull();
  expect(button("保存 2 个模组 ZIP")).toBeEnabled();
  press("返回选择");
  press("放弃并返回");
  expect(button("下载并校验")).toBeDisabled();
  expect(button("先用本地 JAR")).toBeEnabled();
  expect(get).toHaveBeenCalledOnce();
});

it("saves a locally matched file in a progress checkpoint, restores it offline and never includes its local name", async () => {
  const original = pack([row(1), row(2)]);
  await load(original);
  input(firstJars, fromDisk("1"));
  await screen.findByText("还差 1 个模组");
  press("保存下载进度");
  await waitFor(() => expect(clicked[0]).toMatch(/\.biresume$/));
  const file = save.mock.calls[0]![0];
  expect(Buffer.from(await readLocalFile(file, new AbortController().signal)).includes("private-file.jar")).toBe(false);
  fireEvent(window, new Event("pagehide"));
  input("选择方屿清单", original);
  await screen.findByText("选择模组");
  input("选择下载进度文件", new File([file], "my.biresume"));
  await screen.findByText("已暂停");
  expect(screen.getByText(/已验证/)).toHaveTextContent("1 / 2");
  input(moreJars, fromDisk("2"));
  await screen.findByText("全部通过校验");
  expect(button("保存 2 个模组 ZIP")).toBeEnabled();
  expect(get).not.toHaveBeenCalled();
});

it("retains the previous batch across cancellation and local file errors without starting a request", async () => {
  await load(pack([row(1), row(2)]));
  input(firstJars, fromDisk("1"));
  await screen.findByText("还差 1 个模组");
  input(moreJars, fromDisk("2", "wrong.txt"));
  await screen.findByRole("alert");
  expect(button("保存 1 个模组 ZIP")).toBeEnabled();
  const slow = fromDisk("2");
  Object.defineProperty(slow, "arrayBuffer", { value: () => new Promise(() => {}) });
  input(moreJars, slow);
  await screen.findByText("正在核对本机 JAR");
  expect(button("返回选择")).toBeDisabled();
  expect(button("保存 1 个模组 ZIP")).toBeDisabled();
  press("取消核对");
  await screen.findByText(/已取消本机核对/);
  expect(button("保存 1 个模组 ZIP")).toBeEnabled();
  input(moreJars, fromDisk("2"));
  await screen.findByText("全部通过校验");
  expect(get).not.toHaveBeenCalled();
});

it("keeps manifest order, oversized singletons and an absolute cap with a smaller target", () => {
  const mib = 1024 ** 2;
  const files = [11, 2, 6, 1, 128, 129, 3].map((n, i) => ({
    project: id(i), version: "v", title: "mod", size: n * mib, sha512: "x", client: "required" as const,
  }));
  const { groups, total } = planBatches(files, new Set(files.map(f => f.project)), 8);
  expect(groups.map(g => g.map(f => f.size / mib))).toEqual([[11], [2, 6], [1], [128], [3]]);
  expect(total).toBe(151 * mib);
});

it("offers smaller ZIPs without changing the selected files or starting a transfer", async () => {
  await load(pack([row(1), row(2, "required", 10 * 1024 ** 2), row(3)]));
  const setup = screen.getByRole("combobox", { name: "每批目标" });
  expect(setup).toHaveValue("128");
  expect(button("下载并校验")).toBeEnabled();
  fireEvent.change(setup, { target: { value: "8" } });
  expect(setup).toHaveAccessibleDescription(/分 3 批.*1 个文件超过目标/);
  fireEvent.click(screen.getByText("查看每批大小"));
  expect(screen.getByRole("list", { name: "分批预览" })).toHaveTextContent(/第 2 批 · 1 个.*10.0 MiB.*单独打包/);
  expect(button("下载第 1 批")).toBeEnabled();
  expect(screen.getByText(/已选 3 个/)).toBeVisible();
  expect(get).not.toHaveBeenCalled();
  fireEvent.change(setup, { target: { value: "32" } });
  expect(button("下载并校验")).toBeEnabled();
  expect(get).not.toHaveBeenCalled();
});

it("offers dual mode only for selected large files and makes its single connection limit clear", async () => {
  await load(pack([row(1), row(2, "optional", MIN_DUAL_BYTES)]));
  const toggle = () => screen.queryByRole("checkbox", { name: "大文件双路" });
  expect(toggle()).toBeNull();
  fireEvent.click(screen.getByRole("checkbox", { name: "public-2.jar" }));
  expect(toggle()).not.toBeChecked();
  fireEvent.click(toggle()!);
  expect(toggle()).toHaveAccessibleDescription(/至少 4 MiB/);
  chooseLanes(1);
  expect(toggle()).toHaveAccessibleDescription(/只有一条连接/);
  chooseLanes(4);
  expect(toggle()).toHaveAccessibleDescription(/暂停后可保存两段/);
  fireEvent.click(screen.getByRole("checkbox", { name: "public-2.jar" }));
  expect(toggle()).toBeNull();
  expect(get).not.toHaveBeenCalled();
});

it("restores both split runs without auto-enabling dual mode and only requests the two gaps on click", async () => {
  const data = new Uint8Array(MIN_DUAL_BYTES).fill(5);
  const mid = data.length / 2;
  const large = row(1, "required", data.byteLength);
  large.hashes.sha1 = createHash("sha1").update(data).digest("hex");
  large.hashes.sha512 = createHash("sha512").update(data).digest("hex");
  const select = () => screen.getByRole("checkbox", { name: "大文件双路" });
  const segment = (from: number, to: number, body: BodyInit) => Object.defineProperties(new Response(body, {
    status: 206, headers: { "content-range": "bytes " + from + "-" + (to - 1) + "/" + data.length,
      "content-length": String(to - from), etag: '"fixed"' },
  }), { url: { value: source(1) }, type: { value: "cors" } });
  const first = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(data.slice(0, 111)); } });
  const second = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(data.slice(mid, mid + 321)); } });
  get.mockResolvedValueOnce(segment(0, mid, first)).mockResolvedValueOnce(segment(mid, data.length, second));
  await load(pack([large]));
  fireEvent.click(select());
  press("下载并校验");
  const bar = await screen.findByRole("progressbar", { name: "本批已读取" });
  // Both tiny reads can arrive between progress reports, then go quiet.
  await waitFor(() => expect(bar).toHaveValue(432), { timeout: 3000 });
  press("暂停下载");
  await screen.findByRole("button", { name: "保存下载进度" });
  expect(select()).toBeChecked();
  press("保存下载进度");
  await waitFor(() => expect(clicked[0]).toMatch(/\.biresume$/));
  const progress = save.mock.calls[0]![0];
  fireEvent(window, new Event("pagehide"));
  input("选择方屿清单", pack([large]));
  await screen.findByText("选择模组");
  input("选择下载进度文件", new File([progress], "saved.biresume"));
  await screen.findByRole("button", { name: "继续下载" });
  expect(select()).not.toBeChecked();
  fireEvent.click(select());
  expect(select()).toHaveAccessibleDescription(/双路补齐/);
  expect(get).toHaveBeenCalledTimes(2);
  let head!: ReadableStreamDefaultController<Uint8Array>;
  const gap = new ReadableStream<Uint8Array>({ start(c) { head = c; } });
  get.mockResolvedValueOnce(segment(111, mid, gap)).mockResolvedValueOnce(segment(mid + 321, data.length, data.slice(mid + 321)));
  press("继续下载");
  expect(await screen.findByText(/双路续传/)).toBeVisible();
  expect(get.mock.calls.slice(2).map(([, init]) => new Headers(init.headers).get("Range"))).toEqual([
    "bytes=111-" + (mid - 1), "bytes=" + (mid + 321) + "-",
  ]);
  head.enqueue(data.slice(111, mid));
  head.close();
  await screen.findByRole("button", { name: "保存 1 个模组 ZIP" });
  expect(get).toHaveBeenCalledTimes(4);
});

it("offers a single-stream retry only for rejected pairs and keeps verified siblings", async () => {
  const data = new Uint8Array(MIN_DUAL_BYTES).fill(7);
  const large = row(1, "required", data.byteLength);
  large.hashes.sha1 = createHash("sha1").update(data).digest("hex");
  large.hashes.sha512 = createHash("sha512").update(data).digest("hex");
  await load(pack([large, row(2)]));
  chooseLanes(4);
  fireEvent.click(screen.getByRole("checkbox", { name: "大文件双路" }));
  const server = (status: number) => Object.defineProperties(new Response(status === 200 ? data : "", { status }), {
    url: { value: source(1) }, type: { value: "cors" },
  });
  get.mockImplementation(async url => url === source(1) ? server(416) : response(2));
  press("下载并校验");
  await screen.findByRole("button", { name: "单路重试" });
  expect(screen.getByRole("heading", { name: "分段不可用" })).toBeVisible();
  expect(screen.getByText(/文件的分段信息无法核对/)).toHaveTextContent("已通过的文件会保留");
  expect(screen.getByText(/重试时此文件将用单路从头下载/)).toBeVisible();
  expect(screen.queryByRole("checkbox", { name: "大文件双路" })).toBeNull();
  expect(get).toHaveBeenCalledTimes(2);
  get.mockResolvedValueOnce(server(200));
  press("单路重试");
  await screen.findByText("全部通过校验");
  expect(screen.getByText(/已用单路重试/)).toBeVisible();
  expect(get).toHaveBeenCalledTimes(3);
  const [url, request] = get.mock.calls[2]!;
  expect(url).toBe(source(1));
  expect(new Headers(request.headers).has("Range")).toBe(false);
});

async function pausedPair() {
  await load(pack([row(1234), row(2)]));
  let reading = false;
  const content = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(Uint8Array.of(49, 50)); },
    pull() { reading = true; },
  });
  get.mockResolvedValueOnce(Object.defineProperties(new Response(content), {
    url: { value: source(1234) }, type: { value: "cors" },
  })).mockResolvedValueOnce(response(2));
  press("下载并校验");
  await waitFor(() => {
    expect(reading).toBe(true);
    expect(screen.getByText(/已验证/)).toHaveTextContent("1 / 2");
  });
  press("暂停下载");
  await screen.findByText("已暂停");
  expect(screen.getByText(/已保留 2 B 未完成/)).toBeVisible();
}

const longer = "延长等待并重试";
it("lets a slow response arrive past 30 seconds only on request, retaining the verified item", async () => {
  await pausedPair();
  get.mockImplementationOnce(() => new Promise(() => {}))
    .mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(response(1234)), 35_000)));
  vi.useFakeTimers();
  try {
    press("继续下载");
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(button(longer)).toHaveAccessibleDescription(/剩余 1 个文件.*90 秒.*120 秒/);
    expect(screen.getByText("1 个文件下载超时")).toBeVisible();
    expect(button("保存 1 个模组 ZIP")).toBeEnabled();
    expect(get).toHaveBeenCalledTimes(3);
    press(longer);
    await act(() => vi.advanceTimersByTimeAsync(34_999));
    expect(screen.getByText(/本次已延长等待/)).toBeVisible();
    expect(screen.queryByText(longer)).toBeNull();
    expect(get.mock.calls[3]?.[1].headers).toEqual({ Range: "bytes=2-" });
    expect(get.mock.calls[3]?.[1].signal?.aborted).toBe(false);
    await act(() => vi.advanceTimersByTimeAsync(1));
  } finally { vi.useRealTimers(); }
  await screen.findByText("全部通过校验");
  expect(screen.queryByText(/延长等待/)).toBeNull();
  expect(get.mock.calls.map(([u]) => u)).toEqual([1234, 2, 1234, 1234].map(source));
});

it("preserves bytes across an idle body and resets the longer wait on pause", async () => {
  await load(pack([row(1234)]));
  const body = new ReadableStream({ start(c) { c.enqueue(Uint8Array.of(49, 50)); } });
  get.mockResolvedValueOnce(Object.defineProperties(new Response(body), {
    url: { value: source(1234) }, type: { value: "cors" },
  })).mockImplementation(() => new Promise(() => {}));
  vi.useFakeTimers();
  try {
    press("下载并校验");
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(screen.getByText(/60 秒内没有新数据/)).toBeVisible();
    press(longer);
    await act(() => vi.advanceTimersByTimeAsync(31_000));
    expect(get.mock.calls[1]?.[1].headers).toEqual({ Range: "bytes=2-" });
    press("暂停下载");
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.queryByText(/延长等待/)).toBeNull();
    press("继续下载");
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(screen.getByText(/等待续传响应超时.*30 秒/)).toBeVisible();
    expect(get.mock.calls[2]?.[1].headers).toEqual({ Range: "bytes=2-" });
    expect(button(longer)).toBeEnabled();
  } finally { vi.useRealTimers(); }
  input(moreJars, fromDisk("1234"));
  await screen.findByText("全部通过校验");
  expect(screen.queryByText(/延长等待/)).toBeNull();
  expect(get).toHaveBeenCalledTimes(3);
});

it("explains the replacement cost before a full GET and does not redownload verified files", async () => {
  await pausedPair();
  fireEvent.click(screen.getByText("续传一直失败？"));
  expect(screen.getByText(/可改为完整下载/)).toHaveTextContent("剩余 1 个文件（4 B）");
  expect(screen.getByText(/可改为完整下载/)).toHaveTextContent("2 B");
  fireEvent.click(screen.getByRole("checkbox", { name: "中断时自动续传" }));
  expect(get).toHaveBeenCalledTimes(2);
  let finish!: () => void;
  get.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(response(1234)); }));
  press("从头下载未完成项");
  expect(await screen.findByText(/本次从头下载未完成项/)).toBeVisible();
  expect(screen.queryByText("已开启断线续传")).toBeNull();
  expect(screen.queryByRole("button", { name: "从头下载未完成项" })).toBeNull();
  expect(get.mock.calls[2]?.[1].headers).toBeUndefined();
  finish();
  await screen.findByText("全部通过校验");
  expect(screen.getByText(/已按选择从头接收/)).toBeVisible();
  expect(screen.queryByText(/下载源返回完整文件/)).toBeNull();
  expect(screen.queryByText("续传一直失败？")).toBeNull();
  expect(get.mock.calls.map(([url]) => url)).toEqual([1234, 2, 1234].map(source));
  press("保存 2 个模组 ZIP");
  await waitFor(() => expect(clicked).toHaveLength(1));
  expect(Buffer.from(await readLocalFile(save.mock.calls[0]![0], new AbortController().signal)))
    .toEqual(storedArchive([[row(1234).path, Buffer.from("1234")], [row(2).path, Buffer.from("2")]]));
});

it("pausing a full retry before any response leaves the original offset and retry choice intact", async () => {
  await pausedPair();
  fireEvent.click(screen.getByRole("checkbox", { name: "中断时自动续传" }));
  get.mockImplementationOnce(() => new Promise(() => {}));
  fireEvent.click(screen.getByText("续传一直失败？"));
  press("从头下载未完成项");
  expect(get.mock.calls[2]?.[1].headers).toBeUndefined();
  press("暂停下载");
  await screen.findByText("已暂停");
  expect(screen.getByRole("checkbox", { name: "中断时自动续传" })).toBeChecked();
  expect(screen.getByText(/已保留 2 B 未完成/)).toBeVisible();
  get.mockResolvedValueOnce(Object.defineProperties(new Response("34", {
    status: 206, headers: { "Content-Range": "bytes 2-3/4", "Content-Length": "2" },
  }), { url: { value: source(1234) }, type: { value: "cors" } }));
  press("继续下载");
  await screen.findByText("全部通过校验");
  expect(get.mock.calls[3]?.[1].headers).toEqual({ Range: "bytes=2-" });
  expect(screen.getByText(/续传复用 2 B/)).toBeVisible();
  expect(get).toHaveBeenCalledTimes(4);
});

it("a rejected full GET leaves its checkpoint usable locally, with both network choices disabled until allowed", async () => {
  await pausedPair();
  get.mockResolvedValueOnce(unavailable(1234, 429, "120"));
  fireEvent.click(screen.getByText("续传一直失败？"));
  press("从头下载未完成项");
  await screen.findByText("下载源繁忙");
  expect(screen.getByText(/已保留 2 B 未完成/)).toBeVisible();
  fireEvent.click(screen.getByText("续传一直失败？"));
  expect(button("从头下载未完成项")).toBeDisabled();
  expect(button("继续下载 1 个文件")).toBeDisabled();
  expect(button("保存下载进度")).toBeEnabled();
  input(moreJars, fromDisk("1234"));
  await screen.findByText("全部通过校验");
  expect(screen.queryByText(/续传一直失败/)).toBeNull();
  expect(get).toHaveBeenCalledTimes(3);
});

it.each([429, 503])("stops new file requests on %i, keeps verified files and only resumes on click", async status => {
  let finish!: () => void;
  get.mockResolvedValueOnce(unavailable(1, status))
    .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(response(2)); }))
    .mockResolvedValueOnce(response(1)).mockResolvedValueOnce(response(3));
  await load(pack([row(1), row(2), row(3)]));
  press("下载并校验");
  await screen.findByText(new RegExp("HTTP " + status));
  expect(screen.queryByRole("radio")).toBeNull();
  expect(get).toHaveBeenCalledTimes(2);
  finish();
  await screen.findByText("下载源繁忙");
  expect(screen.getByText(/还有 1 个文件在等待/)).toBeVisible();
  expect(button("保存 1 个模组 ZIP")).toBeEnabled();
  expect(document.body.textContent).not.toContain("private error");
  expect(get).toHaveBeenCalledTimes(2);
  press("继续下载 2 个文件");
  await screen.findByText("全部通过校验");
  expect(get.mock.calls.map(([url]) => url)).toEqual([1, 2, 1, 3].map(source));
  expect(screen.queryByText(/HTTP/)).toBeNull();
});

it.each([false, true])("honors a visible Retry-After across back navigation (%s), with no automatic start", async goBack => {
  await load(pack([row(1), row(2)]));
  chooseLanes(1);
  get.mockResolvedValueOnce(unavailable(1, 429, "4")).mockResolvedValueOnce(response(1)).mockResolvedValueOnce(response(2));
  vi.useFakeTimers();
  try {
    press("下载并校验");
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(button("继续下载 2 个文件")).toBeDisabled();
    expect(screen.getByText("4 秒")).toBeVisible();
    expect(screen.queryByText("延长等待并重试")).toBeNull();
    const name = goBack ? "下载并校验" : "继续下载 2 个文件";
    if (goBack) press("返回选择");
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(button(name)).toBeDisabled();
    press(name);
    expect(get).toHaveBeenCalledOnce();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(button(name)).toBeEnabled();
    expect(get).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
  press(goBack ? "下载并校验" : "继续下载 2 个文件");
  await screen.findByText("全部通过校验");
  expect(get.mock.calls.map(([url]) => url)).toEqual([1, 1, 2].map(source));
});

it("applies only explicit concurrency choices and preserves retry consent across a pause", async () => {
  get.mockImplementation(() => new Promise(() => {}));
  await load(pack([row(1), row(2), row(3), row(4), row(5)]));
  const concurrency = (count: number) => screen.getByRole("radio", { name: count + " 个" });
  const reconnect = () => screen.getByRole("checkbox", { name: "中断时自动续传" });
  expect(concurrency(2)).toBeChecked();
  expect(reconnect()).not.toBeChecked();
  fireEvent.click(concurrency(4));
  fireEvent.click(reconnect());
  expect(get).not.toHaveBeenCalled();
  press("下载并校验");
  expect(get).toHaveBeenCalledTimes(4);
  expect(screen.getByText("4 个文件下载中 · 最多 4 个")).toBeVisible();
  expect(concurrency(4)).toBeChecked();
  expect(screen.queryByRole("checkbox", { name: "中断时自动续传" })).toBeNull();
  expect(screen.getByText("已开启断线续传")).toBeVisible();
  press("暂停下载");
  await screen.findByText("已暂停");
  expect(get.mock.calls.every(([, { signal }]) => signal?.aborted)).toBe(true);
  expect(concurrency(4)).toBeChecked();
  expect(reconnect()).toBeChecked();
  fireEvent.click(concurrency(1));
  fireEvent.click(reconnect());
  expect(get).toHaveBeenCalledTimes(4);
  press("继续下载");
  expect(get).toHaveBeenCalledTimes(5);
  expect(screen.getByText("1 个文件下载中 · 最多 1 个")).toBeVisible();
  press("暂停下载");
  await screen.findByText("已暂停");
  press("返回选择");
  expect(concurrency(1)).toBeChecked();
  input("选择方屿清单", pack([row(6)]));
  await screen.findByText("public-6.jar");
  expect(concurrency(2)).toBeChecked();
  expect(reconnect()).not.toBeChecked();
  expect(get).toHaveBeenCalledTimes(5);
});

it("shows a queued automatic resume and records it only when the interrupted body is requested again", async () => {
  const file = row(11);
  await load(pack([file]));
  const cors = (response: Response) => Object.defineProperties(response, {
    url: { value: source(11) }, type: { value: "cors" },
  });
  const broken = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(Uint8Array.of(49)); },
    pull(controller) { controller.error(new TypeError("interrupted")); },
  });
  const headers = { ETag: '"v1"' };
  get.mockResolvedValueOnce(cors(new Response(broken, { headers })));
  get.mockResolvedValueOnce(cors(new Response("1", { status: 206, headers: { ...headers, "Content-Range": "bytes 1-1/2" } })));
  fireEvent.click(screen.getByRole("checkbox", { name: "中断时自动续传" }));
  press("下载并校验");
  expect(await screen.findByText("等待自动续传")).toBeVisible();
  expect(get).toHaveBeenCalledTimes(1);
  await screen.findByText("全部通过校验", {}, { timeout: 4000 });
  expect(get.mock.calls[1]?.[1].headers).toEqual({ Range: "bytes=1-" });
  expect(screen.getByRole("list", { name: "下载文件" })).toHaveTextContent("已尝试自动续传");
  expect(screen.getByRole("list", { name: "下载文件" })).toHaveTextContent("续传复用 1 B");
  expect(button("保存 1 个模组 ZIP")).toBeEnabled();
});

it("moves one queued mod ahead without changing the list, started requests, or saved ZIP", async () => {
  const ids = [1, 22, 333, 4444, 55555];
  const pending = new Map<number, () => void>();
  get.mockImplementation(url => new Promise(resolve => {
    const n = ids.find(v => source(v) === url)!;
    pending.set(n, () => resolve(response(n)));
  }));
  await load(pack(ids.map(n => row(n))));
  fireEvent.click(screen.getByRole("checkbox", { name: "大文件优先" }));
  press("下载并校验");
  const requests = () => get.mock.calls.map(([url]) => url);
  const list = () => Array.from(screen.getByRole("list", { name: "下载文件" }).querySelectorAll("b"), b => b.textContent);
  expect(requests()).toEqual([55555, 4444].map(source));
  expect(button("public-333.jar 已在队首")).toHaveAttribute("aria-disabled", "true");
  expect(screen.queryByRole("button", { name: "优先下载 public-55555.jar" })).toBeNull();
  const move = button("优先下载 public-1.jar");
  move.focus();
  fireEvent.click(move);
  expect(button("public-1.jar 已在队首")).toHaveFocus();
  press("public-1.jar 已在队首");
  expect(button("优先下载 public-333.jar")).toBeVisible();
  expect(list()).toEqual(ids.map(id => "public-" + id + ".jar"));
  expect(requests()).toEqual([55555, 4444].map(source));
  pending.get(55555)!();
  await waitFor(() => expect(requests()).toEqual([55555, 4444, 1].map(source)));
  expect(button("public-333.jar 已在队首")).toBeVisible();
  pending.get(1)!();
  await waitFor(() => expect(requests()).toEqual([55555, 4444, 1, 333].map(source)));
  expect(screen.queryByRole("button", { name: /优先下载|已在队首/ })).toBeNull();
  pending.get(333)!();
  await waitFor(() => expect(requests()).toEqual([55555, 4444, 1, 333, 22].map(source)));
  pending.get(4444)!();
  pending.get(22)!();
  await screen.findByText("全部通过校验");
  press("保存 5 个模组 ZIP");
  await waitFor(() => expect(clicked).toHaveLength(1));
  expect(Buffer.from(await readLocalFile(save.mock.calls[0]![0], new AbortController().signal)))
    .toEqual(storedArchive(ids.map(n => [row(n).path, Buffer.from(String(n))])));
});

it("prioritizes a filtered result across pages for this run only", async () => {
  get.mockImplementation(() => new Promise(() => {}));
  await load(pack(Array.from({ length: 21 }, (_, i) => row(i + 1))));
  chooseLanes(1);
  press("下载并校验");
  fireEvent.change(screen.getByLabelText("搜索下载文件"), { target: { value: "p0000021" } });
  press("优先下载 public-21.jar");
  expect(button("public-21.jar 已在队首")).toBeVisible();
  expect(get).toHaveBeenCalledTimes(1);
  press("暂停下载");
  await screen.findByText("已暂停");
  expect(screen.queryByRole("button", { name: /优先下载|已在队首/ })).toBeNull();
  press("继续下载");
  expect(button("public-2.jar 已在队首")).toBeVisible();
  fireEvent.change(screen.getByLabelText("搜索下载文件"), { target: { value: "p0000021" } });
  expect(button("优先下载 public-21.jar")).toBeVisible();
  expect(get.mock.calls.map(([url]) => url)).toEqual([source(1), source(1)]);
  press("暂停下载");
  await screen.findByText("已暂停");
});

it("pages large batches and lets players find a download without submitting anything else", async () => {
  const count = 21;
  await load(pack(Array.from({ length: count }, (_, i) => row(i + 1))));
  get.mockImplementation(() => new Promise(() => {}));
  press("下载并校验");
  expect(get).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("list", { name: "下载文件" }).children).toHaveLength(10);
  press("下一页");
  expect(screen.getByRole("list", { name: "下载文件" })).toHaveTextContent("public-11.jar");
  press("定位下载中");
  expect(screen.getByRole("list", { name: "下载文件" })).toHaveTextContent("public-1.jar");
  fireEvent.change(screen.getByLabelText("搜索下载文件"), { target: { value: "p0000021" } });
  const files = screen.getByRole("list", { name: "下载文件" });
  expect(files.children).toHaveLength(1);
  expect(files).toHaveTextContent("public-21.jar");
  fireEvent.change(screen.getByLabelText("搜索下载文件"), { target: { value: "missing.jar" } });
  expect(screen.getByText(/搜索只影响列表/)).toBeVisible();
  press("定位下载中");
  expect(get).toHaveBeenCalledTimes(2);
  press("暂停下载");
  await screen.findByText("已暂停");
});

it("excludes oversized files and asks before advancing from a failed batch", async () => {
  await load(pack([row(1, "required", MAX_BATCH_BYTES + 1), row(2, "required", MAX_BATCH_BYTES), row(3)]));
  expect(screen.getByLabelText("public-1.jar")).toBeDisabled();
  expect(screen.getByRole("link", { name: "public-1.jar 的 Modrinth 版本页" }))
    .toHaveAttribute("href", "https://modrinth.com/mod/p0000001/version/v0000001");
  get.mockRejectedValueOnce(new Error("no connection")).mockResolvedValueOnce(response(3));
  press("下载第 1 批");
  await screen.findByText(/第 1 \/ 2 批 · 下载未通过/);
  press("下载第 2 批 · 1 个");
  expect(get).toHaveBeenCalledTimes(1);
  press("跳过并下载下一批");
  await screen.findByText(/第 2 \/ 2 批 · 全部通过校验/);
  expect(get.mock.calls.map(([url]) => url)).toEqual([source(2), source(3)]);
  press("保存 1 个模组 ZIP");
  await waitFor(() => expect(clicked[0]).toMatch(/-02\.zip$/));
});

it("keeps the batch limit exact and stable without silently selecting optional items", () => {
  const files = [1, MAX_BATCH_BYTES - 1, 2, MAX_BATCH_BYTES + 1, 1].map((size, n) => ({
    project: "p" + id(n), version: "v" + id(n), client: n === 2 ? "optional" as const : "required" as const,
    title: "public-" + n + ".jar", size, sha512: row(n).hashes.sha512,
  }));
  const selected = choose(files, new Set(), false);
  const plan = planBatches(files, selected);
  expect(plan.total).toBe(MAX_BATCH_BYTES + 1);
  expect(plan.groups).toEqual([files.slice(0, 2), files.slice(4)]);
  expect(planBatches(files, choose(files, new Set([files[0]!.project]), true)).groups)
    .toEqual([[files[1]], [files[2], files[4]]]);
});

it("preserves the working plan on bad input and never fetches metadata when searching", async () => {
  await load(pack(Array.from({ length: 12 }, (_, i) => row(i + 1))));
  press("下一页");
  input("选择方屿清单", new File(["invalid"], "untrusted.mrpack"));
  await screen.findByRole("alert");
  expect(screen.getByText("public-12.jar")).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("搜索模组"), { target: { value: "public-2.jar" } });
  expect(screen.getByText("public-2.jar")).toBeVisible();
  expect(screen.getByText(/已选 12 个/)).toBeVisible();
  expect(get).not.toHaveBeenCalled();
});

it("enables the receipt bridge only for an opaque subframe at the fixed address", () => {
  const view = (url: string, origin = "null", top = false) => {
    const host = { parent: {}, origin, location: { href: url } };
    if (top) host.parent = host;
    return isClaimView(host as Window);
  };
  const target = "https://server.example" + playerPath;
  expect(view(target)).toBe(true);
  expect(view(target, "https://server.example")).toBe(false);
  expect(view(target, "null", true)).toBe(false);
  for (const url of [target + "?x", target + "#test", "file://" + playerPath,
    "https://server.example/app/BlockIsle-Mods.html", "https://server.example/app/player-mods.html/"]) {
    expect(view(url)).toBe(false);
  }
});

it("independently rechecks the bounded receipt, archive, file name and content before loading it", async () => {
  const { versionId, archive } = clientArchive({ minecraft: "1.21.4", "fabric-loader": "0.16.11" }, [row(1)]);
  const name = "BlockIsle-client-" + versionId.slice(0, 12) + ".mrpack";
  const bytes = Uint8Array.from(archive).buffer;
  const controller = new AbortController();
  expect((await openClaim({ name, bytes }, controller.signal)).versionId).toBe(versionId);
  for (const invalid of [null, { bytes }, { name: "../" + name, bytes }, { name, bytes: new Uint8Array(bytes) },
    { name, bytes: bytes.slice(0, 29) }, { name, bytes: new ArrayBuffer(4194305) },
    { name: "BlockIsle-client-aaaaaaaaaaaa.mrpack", bytes }, { name, bytes: bytes.slice(1) }]) {
    await expect(openClaim(invalid, controller.signal)).rejects.toThrow();
  }
  controller.abort();
  await expect(openClaim({ name, bytes }, controller.signal)).rejects.toThrow();
  expect(get).not.toHaveBeenCalled();
});

it("a pinned manifest cannot be replaced; version URLs need no pop-up permission and no file is fetched on load", async () => {
  const { versionId, archive } = clientArchive({ minecraft: "1.21.4", "fabric-loader": "0.16.11" }, [row(1)]);
  const value = await openClaim({ name: "BlockIsle-client-" + versionId.slice(0, 12) + ".mrpack",
    bytes: Uint8Array.from(archive).buffer }, new AbortController().signal);
  const route = location.href;
  history.replaceState(null, "", playerPath);
  try {
    const changed = vi.fn();
    get.mockResolvedValueOnce(response(1));
    render(<DownloadPage initialManifest={value} onBatchChange={changed} />);
    expect(changed).toHaveBeenLastCalledWith(false);
    expect(screen.queryByLabelText("选择方屿清单")).toBeNull();
    expect(screen.queryByText("换一个包")).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
    fireEvent.click(screen.getByText("版本地址"));
    expect(screen.getByText("https://modrinth.com/mod/p0000001/version/v0000001")).toBeVisible();
    expect(get).not.toHaveBeenCalled();
    press("下载并校验");
    await screen.findByText(/保存 1 个模组 ZIP/);
    expect(changed).toHaveBeenLastCalledWith(true);
    expect(get).toHaveBeenCalledOnce();
    press("返回选择");
    press("放弃并返回");
    expect(changed).toHaveBeenLastCalledWith(false);
    expect(screen.getByLabelText("public-1.jar")).toBeChecked();
  } finally {
    history.replaceState(null, "", route);
  }
});

it("saves a useful local progress file, needs the matching manifest after a fresh visit, then resumes on request", async () => {
  const row1 = row(1);
  const bytes = Buffer.from("abcdefghij");
  row1.fileSize = bytes.length;
  row1.hashes = { sha1: createHash("sha1").update(bytes).digest("hex"), sha512: createHash("sha512").update(bytes).digest("hex") };
  const original = pack([row1, row(2)]);
  await load(original);
  const tag = '"not-persisted"';
  let ready = false;
  const cors = (r: Response) => Object.defineProperties(r, { url: { value: source(1) }, type: { value: "cors" } });
  get.mockResolvedValueOnce(cors(new Response(new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(Uint8Array.from(bytes.subarray(0, 6))); },
    pull() { ready = true; },
  }), { headers: { ETag: tag } })));
  get.mockResolvedValueOnce(response(2));
  press("下载并校验");
  await waitFor(() => { expect(ready).toBe(true); expect(screen.getByText(/已验证/)).toHaveTextContent("1 / 2"); });
  expect(screen.queryByRole("button", { name: "保存下载进度" })).toBeNull();
  press("暂停下载");
  await screen.findByText("已暂停");
  press("保存下载进度");
  await waitFor(() => expect(clicked[0]).toMatch(/^BlockIsle-mods-[0-9a-f]{12}\.biresume$/));
  const progress = save.mock.calls[0]![0];
  const signal = new AbortController().signal;
  const content = Buffer.from(await readLocalFile(progress, signal));
  expect(content.includes(Buffer.from(tag))).toBe(false);
  expect(content.includes(Buffer.from("private-source"))).toBe(false);
  expect(content.includes(Buffer.from("https://"))).toBe(false);
  expect(get).toHaveBeenCalledTimes(2);
  fireEvent(window, new Event("pagehide"));
  expect(screen.queryByText("已暂停")).toBeNull();
  input("选择方屿清单", pack([row(1)]));
  await screen.findByText("选择模组");
  const resume = new File([progress], "saved.biresume");
  input("选择下载进度文件", resume);
  expect(await screen.findByRole("alert")).toHaveTextContent("另一份客户端清单");
  expect(screen.getByLabelText("public-1.jar")).toBeChecked();
  expect(get).toHaveBeenCalledTimes(2);
  input("选择方屿清单", original);
  await screen.findByLabelText("public-2.jar");
  input("选择下载进度文件", resume);
  await screen.findByText("已暂停");
  expect(screen.getByText(/已从本机读取/)).toHaveTextContent("7 B");
  expect(screen.getByText(/已验证/)).toHaveTextContent("1 / 2");
  expect(get).toHaveBeenCalledTimes(2);
  get.mockResolvedValueOnce(cors(new Response(Uint8Array.from(bytes.subarray(6)), {
    status: 206, headers: { "content-range": "bytes 6-9/10", "content-length": "4", etag: tag },
  })));
  press("继续下载");
  await screen.findByText("全部通过校验");
  expect(get).toHaveBeenCalledTimes(3);
  expect(get.mock.calls[2]![1].headers).toEqual({ Range: "bytes=6-" });
  expect(screen.getByText(/续传复用 6 B/)).toBeVisible();
  expect(screen.queryByRole("button", { name: "保存下载进度" })).toBeNull();
  press("保存 2 个模组 ZIP");
  await waitFor(() => expect(clicked).toHaveLength(2));
  const zip = await readLocalFile(save.mock.calls[1]![0], signal);
  expect(Buffer.from(zip).equals(storedArchive([[row1.path, bytes], [row(2).path, Buffer.from("2")]]))).toBe(true);
});

it("ignores a late progress file after cancel or navigation without replacing the original selection", async () => {
  await load();
  const inputFile = new File([new Uint8Array(512)], "untrusted.biresume");
  const unread = (start: number, end: number) => ({ size: end - start, arrayBuffer: () => new Promise(() => {}) });
  Object.defineProperty(inputFile, "slice", { value: unread });
  press("包含可选");
  input("选择下载进度文件", inputFile);
  await screen.findByText("正在本机校验进度文件…");
  expect(button("下载并校验")).toBeDisabled();
  press("取消读取");
  await waitFor(() => expect(button("下载并校验")).toBeEnabled());
  expect(screen.getByLabelText("public-2.jar")).toBeChecked();
  expect(screen.queryByRole("alert")).toBeNull();
  input("选择下载进度文件", inputFile);
  await screen.findByText("正在本机校验进度文件…");
  fireEvent(window, new Event("pagehide"));
  expect(screen.getByText("选择 .mrpack 或 ZIP")).toBeVisible();
  expect(get).not.toHaveBeenCalled();
});
