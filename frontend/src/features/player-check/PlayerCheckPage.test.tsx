import { createHash, webcrypto } from "node:crypto";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
// @ts-expect-error The desktop exporter is a JS module.
import { clientArchive } from "../../../../backend/runtime/client-pack/archive.js";
import { PlayerCheckPage } from "./PlayerCheckPage";

const row = (n: number, client = "required") => {
  const content = String(n);
  const ref = String(n).padStart(7, "0");
  return {
    path: "mods/p" + ref + "-v" + ref + ".jar",
    hashes: { sha1: createHash("sha1").update(content).digest("hex"), sha512: createHash("sha512").update(content).digest("hex") },
    env: { client, server: "required" },
    downloads: ["https://cdn.modrinth.com/data/p" + ref + "/versions/v" + ref + "/public-" + n + ".jar"],
    fileSize: content.length,
  };
};
const jar = (value: number, name: string) => new File([String(value)], name + ".jar");
const pack = (mods = [row(1), row(2, "optional")]) => {
  const { archive } = clientArchive({ minecraft: "1.21.4", "fabric-loader": "0.16.11" }, mods);
  return new File([Uint8Array.from(archive)], "private-source.mrpack");
};
const choose = (title: string, ...files: File[]) => {
  fireEvent.change(screen.getByLabelText(title), { target: { files } });
};
async function load(file = pack()) {
  choose("选择客户端清单", file);
  await screen.findByText("清单校验通过");
}
const select = (...files: File[]) => choose("选择本机模组文件", ...files);
const button = (name: string) => screen.getByRole("button", { name });

async function addPrevious(previous = pack([row(3)])) {
  const summary = screen.getByText("从旧包升级？可选一份旧清单");
  summary.closest("details")!.open = true;
  choose("选择上一份客户端清单", previous);
  await screen.findByText(/已选旧清单/);
}

it("compares two exports locally, following exact bytes rather than either filename", async () => {
  render(<PlayerCheckPage offline />);
  await load();
  const older = row(4);
  older.path = "mods/p0000001-v0000004.jar";
  older.downloads[0] = older.downloads[0]!.replace("p0000004/", "p0000001/");
  await addPrevious(pack([older, row(3), row(2)]));
  select(jar(1, "new"), jar(3, "old library"), jar(4, "renamed"), jar(7, "unrelated"), jar(2, "shared"));
  await screen.findByText("有清单以外的文件");
  expect(button("清单外 3")).toBeVisible();
  expect(button("其中旧包文件 2")).toBeVisible();
  const feedback = screen.getByLabelText<HTMLTextAreaElement>("核对摘要");
  expect(feedback.value).toContain("清单外 3");
  expect(feedback.value).not.toMatch(/old library|renamed|shared|v0000004|p0000003|旧包|private-source/);
  const summary = feedback.value;
  fireEvent.click(button("其中旧包文件 2"));
  expect(screen.getByText("renamed.jar")).toBeVisible();
  expect(screen.getByText(/p0000001.*v0000004.*当前清单改用 v0000001/)).toBeVisible();
  expect(screen.getByText(/p0000003.*当前清单不含这个项目/)).toBeVisible();
  expect(screen.queryByText("unrelated.jar")).toBeNull();
  fireEvent.change(screen.getByLabelText("搜索核对结果"), { target: { value: "v0000004" } });
  expect(screen.queryByText("old library.jar")).toBeNull();
  expect(screen.getByText("renamed.jar")).toBeVisible();
  expect(feedback.value).toBe(summary);
  fireEvent.click(button("移除旧清单"));
  expect(screen.queryByText("renamed.jar")).toBeNull();
  expect(screen.queryByLabelText("核对摘要")).toBeNull();
  select(jar(1, "new"), jar(3, "old library"), jar(4, "renamed"), jar(7, "unrelated"), jar(2, "shared"));
  await screen.findByText("有清单以外的文件");
  expect(screen.getByLabelText("核对摘要")).toHaveValue(summary);
  expect(screen.queryByText(/其中旧包文件/)).toBeNull();
});

it("does not replace the current plan on an invalid, identical or empty previous selection", async () => {
  render(<PlayerCheckPage />);
  await load();
  choose("选择上一份客户端清单", pack());
  expect(await screen.findByRole("alert")).toHaveTextContent("与当前清单相同");
  choose("选择上一份客户端清单", pack([]));
  await screen.findByText(/旧清单里没有玩家模组/);
  choose("选择上一份客户端清单", new File(["invalid"], "private-source.mrpack"));
  await screen.findByText(/客户端包未通过格式/);
  expect(screen.queryByText(/已选旧清单/)).toBeNull();
  expect(document.body.textContent).not.toContain("private-source");
  select(jar(1, "match"));
  expect(await screen.findByText("必需模组全部匹配")).toBeVisible();
});

it("keeps old references out of the next run and clears them before pagehide", async () => {
  render(<PlayerCheckPage />);
  await load();
  await addPrevious();
  select(jar(3,"only-in-previous"));
  await screen.findByText("其中旧包文件 1");
  choose("选择客户端清单", pack([row(9)]));
  await waitFor(() => expect(screen.queryByText(/已选旧清单/)).toBeNull());
  expect(screen.queryByText("only-in-previous.jar")).toBeNull();
  await screen.findByText("清单校验通过");
  await addPrevious();
  act(() => { window.dispatchEvent(new Event("pagehide")); });
  expect(screen.queryByText(/已选旧清单/)).toBeNull();
  expect(screen.queryByText("清单校验通过")).toBeNull();
});

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("fetch", vi.fn());
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const zone = (name: string) => screen.getByRole("region", { name });
const modZone = () => zone("核对已安装的模组");
const data = (files: File[]) => ({ dataTransfer: { types: ["Files"], files } });

it("loads one dropped manifest and verifies dropped mods; rejects ambiguous replacements", async () => {
  render(<PlayerCheckPage offline />);
  const target = zone("选择客户端包");
  const file = pack();
  fireEvent.dragEnter(target, data([file]));
  expect(target).toHaveAttribute("data-drop-active", "true");
  fireEvent.drop(target, data([file]));
  expect(await screen.findByText("清单校验通过")).toBeVisible();
  expect(target).not.toHaveAttribute("data-drop-active");
  fireEvent.drop(modZone(), data([jar(1, "one")]));
  expect(await screen.findByText("必需模组全部匹配")).toBeVisible();
  fireEvent.drop(target, data([file, file]));
  expect(await screen.findByRole("alert")).toHaveTextContent("请只拖入一个");
  expect(screen.queryByText("清单校验通过")).toBeNull();
  expect(screen.queryByText("必需模组全部匹配")).toBeNull();
  expect(document.body.textContent).not.toContain(file.name);
});

it("accepts a selected directory and skips subdirectories, disabled files and names of ancestor folders", async () => {
  const path = (f: File, prefix = "sensitive/") => Object.defineProperty(f, "webkitRelativePath", { value: prefix + f.name });
  const original = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "webkitdirectory");
  Object.defineProperty(HTMLInputElement.prototype, "webkitdirectory", { configurable: true, value: false });
  try {
    render(<PlayerCheckPage offline />);
    await load();
    expect(button("选择 mods 文件夹")).toBeEnabled();
    const field = screen.getByLabelText("选择本机模组文件夹");
    expect(field).toHaveAttribute("webkitdirectory");
    choose("选择本机模组文件夹", path(jar(1, "one")), path(jar(2, "ignore"), "sensitive/backup/"),
      path(new File(["2"], "optional.jar.disabled")));
    expect(await screen.findByText("必需模组全部匹配")).toBeVisible();
    expect(button("可选未匹配 1")).toBeVisible();
    expect(field).toHaveValue("");
    expect(document.body.textContent).not.toMatch(/sensitive|backup|ignore|optional.jar/);
    choose("选择本机模组文件夹", path(jar(1, "one"), "sensitive/backup/"));
    expect(await screen.findByRole("alert")).toHaveTextContent("顶层没有 JAR");
    expect(screen.queryByText("必需模组全部匹配")).toBeNull();
  } finally {
    if (original) Object.defineProperty(HTMLInputElement.prototype, "webkitdirectory", original);
    else Reflect.deleteProperty(HTMLInputElement.prototype, "webkitdirectory");
  }
});

it("can cancel a directory read before a late batch, without showing a stale result or path", async () => {
  render(<PlayerCheckPage offline />);
  await load();
  let finish!: (entries: unknown[]) => void;
  const entry = { isDirectory: true, createReader: () => ({ readEntries: (done: typeof finish) => { finish = done; } }) };
  const item = { kind: "file", webkitGetAsEntry: () => entry };
  fireEvent.drop(modZone(), { dataTransfer: { types: ["Files"], files: [], items: [item] } });
  expect(screen.getByText("正在读取文件夹…")).toBeVisible();
  fireEvent.click(button("取消"));
  await act(async () => finish([]));
  expect(screen.getByText(/已取消核对/)).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByText("必需模组全部匹配")).toBeNull();
});

it("checks the actual exported bytes and counts optional mods separately from required ones", async () => {
  render(<PlayerCheckPage />);
  expect(screen.getByRole("link", { name: "保存离线版" })).toHaveAttribute("download", "BlockIsle-Check.html");
  expect(screen.queryByLabelText("选择本机模组文件")).toBeNull();
  await load();
  select(jar(1, "private-custom"));
  expect(await screen.findByText("必需模组全部匹配")).toHaveFocus();
  expect(button("可选未匹配 1")).toBeEnabled();
  expect(screen.getByText("本机文件 ·", { exact: false })).toHaveTextContent("private-custom.jar");
  fireEvent.click(button("清除本页记录"));
  expect(document.body.textContent).not.toContain("private");
  expect(screen.queryByRole("article")).toBeNull();
});

it("focuses each new report before interaction and keeps focus in the current search", async () => {
  render(<PlayerCheckPage offline />);
  await load();
  for (const [file, title] of [[jar(1, "first"), "必需模组全部匹配"],
    [jar(2, "second"), "有必需模组未匹配"], [jar(1, "last"), "必需模组全部匹配"]] as const) {
    select(file);
    const heading = await screen.findByRole("heading", { name: title });
    expect(heading).toHaveFocus();
    const search = screen.getByRole("searchbox", { name: "搜索核对结果" });
    search.focus();
    fireEvent.change(search, { target: { value: "p0000001" } });
    expect(search).toHaveFocus();
  }
});

it("offers only fixed public version pages and keeps replacement checks separate from installed files", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  render(<PlayerCheckPage offline />);
  await load();
  select(jar(9, "local-only"));
  await screen.findByText("有必需模组未匹配");
  fireEvent.click(screen.getByText(/补齐模组/));
  expect(screen.queryByRole("link")).toBeNull();
  const pages = screen.getByLabelText("Modrinth 版本页地址");
  const source = "https://modrinth.com/mod/p0000001/version/v0000001";
  expect(pages).toHaveValue(source);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "private-phrase" } });
  fireEvent.click(button("复制版本页地址"));
  expect(await screen.findByText(/已复制 1 个 Modrinth/)).toBeVisible();
  expect(writeText).toHaveBeenCalledWith(source);
  fireEvent.click(screen.getByLabelText("加上未匹配的可选模组"));
  expect(pages).toHaveValue(source + "\nhttps://modrinth.com/mod/p0000002/version/v0000002");
  expect(screen.queryByText(/已复制 1 个 Modrinth/)).toBeNull();
  choose("选择刚下载的 JAR", jar(1, "copy1"), jar(1, "copy2"), jar(4, "private-extra"));
  expect(await screen.findByText("补充文件匹配 1 / 2")).toBeVisible();
  expect(screen.getByText(/还需核对的版本编号/)).toHaveTextContent("v0000002");
  expect(screen.getByText(/不在本次清单/)).toHaveTextContent("重复 1");
  choose("选择刚下载的 JAR", jar(2, "second"), jar(1, "copy1"));
  expect(await screen.findByText("补充文件匹配 2 / 2")).toBeVisible();
  expect(screen.getByText("有必需模组未匹配")).toBeVisible();
  const summary = (screen.getByLabelText("核对摘要") as HTMLTextAreaElement).value;
  expect(summary).toContain("0 / 1");
  expect(summary).not.toMatch(/https|local-only|copy1|private|second/);
  select(jar(1, "a"), jar(2, "b"));
  await screen.findByText("必需模组全部匹配");
  expect(screen.queryByText(/补齐模组|补充文件匹配/)).toBeNull();
});

it("withholds the supplemental list if the original selection could not be read", async () => {
  render(<PlayerCheckPage offline />);
  await load();
  const jarFile = jar(1, "broken");
  Object.defineProperty(jarFile, "arrayBuffer", { value: async () => { throw new Error("private"); } });
  select(jarFile);
  await screen.findByText("部分文件没能读取");
  expect(screen.queryByText(/补齐模组/)).toBeNull();
});

it.each(["中止核对补充文件", "清除本页记录"])("discards a pending replacement on %s", async action => {
  render(<PlayerCheckPage offline />);
  await load();
  select(jar(2, "old"));
  fireEvent.click(await screen.findByText(/补齐模组/));
  const delayed = jar(1, "new");
  let done!: (b: ArrayBuffer) => void;
  const pending = new Promise<ArrayBuffer>(resolve => { done = resolve; });
  const read = vi.fn(() => pending);
  Object.defineProperty(delayed, "arrayBuffer", { value: read });
  choose("选择刚下载的 JAR", delayed);
  await waitFor(() => expect(read).toHaveBeenCalledOnce());
  fireEvent.click(button(action));
  await act(async () => { done(Uint8Array.of(49).buffer); await pending; });
  expect(screen.queryByText(/补充文件匹配/)).toBeNull();
});

it("an offline check surfaces files to review but never copies personal names or the pack", async () => {
  render(<PlayerCheckPage offline />);
  expect(screen.queryByRole("link")).toBeNull();
  await load();
  select(jar(3, "only-here"), jar(2, "custom-a"), jar(2, "custom-b"));
  await screen.findByText("有必需模组未匹配");
  fireEvent.click(button("清单外 1"));
  expect(screen.getByText("only-here.jar")).toBeVisible();
  expect(screen.queryByText("public-1.jar")).toBeNull();
  fireEvent.click(screen.getByText("向服主反馈"));
  const summary = (screen.getByLabelText("核对摘要") as HTMLTextAreaElement).value;
  expect(summary).toContain("p0000001");
  expect(summary).toContain("p0000002");
  expect(summary).not.toMatch(/only-here|custom|private|\.jar|\.mrpack|http/);
  fireEvent.click(button("复制核对摘要"));
  expect(await screen.findByText("已选中摘要，请手动复制。")).toBeVisible();
  fireEvent.click(button("全部"));
  expect(screen.getByText("custom-b.jar")).toBeVisible();
  act(() => { window.dispatchEvent(new Event("pagehide")); });
  expect(document.body.textContent).not.toMatch(/only-here|custom|private|p0000001/);
});

it("replaces an old result on failed selection and accepts empty client manifests", async () => {
  render(<PlayerCheckPage />);
  await load();
  select(jar(1, "private"));
  await screen.findByText("必需模组全部匹配");
  choose("选择客户端清单", new File(["broken"], "private-pack.mrpack"));
  await screen.findByRole("alert");
  expect(screen.queryByRole("article")).toBeNull();
  expect(screen.queryByLabelText("选择本机模组文件")).toBeNull();
  expect(document.body.textContent).not.toContain("private");
  await load(pack([]));
  expect(screen.getByRole("status")).toHaveTextContent("清单里没有玩家模组");
  expect(screen.queryByLabelText("选择本机模组文件")).toBeNull();
});

it.each(["取消", "清除本页记录"])("does not restore a late read or raw errors after %s", async action => {
  render(<PlayerCheckPage />);
  await load();
  let done!: (buffer: ArrayBuffer) => void;
  const pending = new Promise<ArrayBuffer>(resolve => { done = resolve; });
  const delayed = jar(1, "private");
  const read = vi.fn(() => pending);
  Object.defineProperty(delayed, "arrayBuffer", { value: read });
  select(delayed);
  await waitFor(() => expect(read).toHaveBeenCalledOnce());
  fireEvent.click(button(action));
  if (action === "取消") {
    select(jar(3, "later"));
    await screen.findByText("有必需模组未匹配");
  }
  await act(async () => { done(Uint8Array.of(49).buffer); await pending; });
  expect(document.body.textContent).not.toContain("private");
  expect(screen.queryByRole("progressbar")).toBeNull();
  expect(screen.queryByText("必需模组全部匹配")).toBeNull();
  if (action === "取消") expect(screen.getByText("later.jar")).toBeVisible();
  else expect(screen.queryByRole("article")).toBeNull();
});

it("searches across pages by project, version or renamed file without filtering the shared summary", async () => {
  render(<PlayerCheckPage offline />);
  await load(pack(Array.from({ length: 18 }, (_, i) => row(i + 1))));
  select(jar(8, "私密-backUP"), jar(8, "本地-renamed"));
  await screen.findByText("有必需模组未匹配");
  const input = screen.getByRole("searchbox", { name: "搜索核对结果" });
  const search = (value: string) => fireEvent.change(input, { target: { value } });
  fireEvent.click(button("下一页"));
  search(" V0000001 ");
  expect(screen.getByText("public-1.jar")).toBeVisible();
  expect(screen.queryByText("下一页")).toBeNull();
  search("p0000017");
  expect(screen.getByText("public-17.jar")).toBeVisible();
  search("私密-backup");
  expect(screen.getByText("本地-renamed.jar")).toBeVisible();
  fireEvent.click(button("必需未匹配 17"));
  expect(screen.getByText(/没有符合的结果/)).toBeVisible();
  const summary = (screen.getByLabelText("核对摘要") as HTMLTextAreaElement).value;
  expect(summary).toContain("p0000008");
  expect(summary).toContain("p0000001");
  expect(summary).not.toMatch(/私密|renamed|backup/i);
  fireEvent.keyDown(input, { key: "Escape" });
  expect(input).toHaveValue("");
  expect(screen.getByText("1–12 / 17")).toBeVisible();
  fireEvent.click(button("清除本页记录"));
  expect(screen.queryByRole("searchbox")).toBeNull();
});

it("supports an intentionally empty folder and resets filtered pagination", async () => {
  render(<PlayerCheckPage />);
  await load(pack(Array.from({ length: 19 }, (_, i) => row(i, i === 18 ? "optional" : "required"))));
  fireEvent.click(screen.getByText("文件夹是空的？"));
  fireEvent.click(button("按空文件夹核对"));
  await screen.findByText("有必需模组未匹配");
  fireEvent.click(button("下一页"));
  expect(screen.getByText("13–19 / 19")).toBeVisible();
  fireEvent.click(button("可选未匹配 1"));
  expect(screen.getByText("public-18.jar")).toBeVisible();
  expect(screen.queryByText("public-17.jar")).toBeNull();
  expect(screen.queryByText("上一页")).toBeNull();
});

it("drops the old filter after an instantaneous empty selection", async () => {
  render(<PlayerCheckPage />);
  await load();
  select(jar(3, "local-only"));
  await screen.findByText("有必需模组未匹配");
  fireEvent.click(button("清单外 1"));
  expect(screen.getByText("local-only.jar")).toBeVisible();
  fireEvent.click(screen.getByText("文件夹是空的？"));
  fireEvent.click(button("按空文件夹核对"));
  await waitFor(() => expect(button("全部")).toHaveAttribute("aria-pressed", "true"));
  expect(screen.getByText("public-1.jar")).toBeVisible();
  expect(screen.queryByText("local-only.jar")).toBeNull();
});

it("explains secure-context requirements without accepting files", () => {
  vi.stubGlobal("crypto", {});
  render(<PlayerCheckPage />);
  expect(screen.getByRole("alert")).toHaveTextContent("HTTPS");
  expect(button("选择 .mrpack 或 ZIP")).toBeDisabled();
});
