import { createHash, webcrypto } from "node:crypto";
import { StrictMode } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
// @ts-expect-error The desktop exporter is a JS module.
import { clientArchive, storedArchive } from "../../../../backend/runtime/client-pack/archive.js";
import { readLocalFile } from "../client-pack/compare";
import { DownloadPage } from "./DownloadPage";
import { MAX_BATCH_BYTES } from "./engine";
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
  input("核对已有的 JAR", new File(["1"], "local-name.jar"));
  await screen.findByText("已匹配 1 / 2 个模组");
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

it("keeps mismatched data out of partial ZIPs and retries only failed items", async () => {
  await load(pack([row(1), row(2)]));
  get.mockResolvedValueOnce(response(1)).mockResolvedValueOnce(response(2, "x")).mockResolvedValueOnce(response(2));
  press("下载并校验");
  await screen.findByText("部分文件未通过");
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
