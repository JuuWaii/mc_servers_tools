import { createHash, webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error The production exporter has no TypeScript declarations.
import { storedArchive } from "../../../../backend/runtime/client-pack/archive.js";
import { readLocalFile } from "../client-pack/compare";
import { createDownloadBatch, MAX_BATCH_BYTES, mergeTargets } from "./engine";
import { prepareMerge } from "./merge";
import { saveMerge } from "./mergeSave";

const bytes = (id: number) => Buffer.from("mod-" + id);
const name = (id: number) => "mods/Project" + id + "-Version" + id + ".jar";
const zip = (...ids: number[]) => storedArchive(ids.map(id => [name(id), bytes(id)])) as Buffer;
const file = (data: Buffer) => new File([Uint8Array.from(data)], "private-name.zip");
const source = (...ids: number[]) => file(zip(...ids));
const mod = (id: number) => ({
  title: "m-" + id + ".jar", project: "Project" + id, version: "Version" + id, client: "required" as const,
  size: bytes(id).length, sha512: createHash("sha512").update(bytes(id)).digest("hex"),
});
const mods = () => [mod(1), mod(2)];
const inputs = () => [source(2), source(1)];
const signal = () => new AbortController().signal;
const network = vi.fn();

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("fetch", network);
});
afterEach(() => {
  expect(network).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("离线合并玩家模组 ZIP", () => {
  it("produces the canonical bytes in selection order, ignores unrelated entries and never exposes filenames", async () => {
    const first = source(3, 2), second = source(1, 2);
    const selected = mods(), files = [first, second];
    const prepared = prepareMerge(selected, files, signal());
    files.splice(0);
    selected[0]!.project = "Project4";
    const plan = await prepared;
    expect(plan).toMatchObject({ selected: 2, archives: 2, total: 10, duplicates: 1, skipped: 1, missing: [] });
    expect(JSON.stringify(plan)).not.toContain("private");
    const progress = vi.fn();
    const result = await plan.blob(signal(), progress);
    expect(progress.mock.calls).toEqual([[0, 2], [1, 2], [2, 2]]);
    expect(result.type).toBe("application/zip");
    expect(Buffer.from(await readLocalFile(result, signal()))).toEqual(zip(1, 2));
    // Output up to the normal batch limit can be selected for another batch.
    const again = createDownloadBatch(mods());
    await expect(again.addLocal([new File([result], "export.zip")], signal())).resolves.toMatchObject({ added: 2 });
    expect(again.snapshot().verified).toBe(2);
  });

  it("never saves a partial selection even when a different version is present", async () => {
    const wrong = file(storedArchive([["mods/Project2-Version4.jar", bytes(2)]]));
    const plan = await prepareMerge(mods(), [source(1), wrong], signal());
    expect(plan.missing).toEqual([mod(2)]);
    const write = vi.fn();
    await expect(plan.write(write, signal())).rejects.toThrow(/没有集齐|没集齐/);
    expect(write).not.toHaveBeenCalled();
  });

  it("rechecks SHA-512 after a directory match, even for checksummed ZIPs with the right size", async () => {
    const bad = file(storedArchive([[name(2), bytes(8)]]));
    const plan = await prepareMerge(mods(), [source(1), bad], signal());
    expect(plan.missing).toHaveLength(0);
    await expect(plan.blob(signal())).rejects.toThrow("m-2.jar");
    const fallback = await prepareMerge(mods(), [bad, source(1, 2)], signal());
    const good = await fallback.blob(signal());
    expect(Buffer.from(await readLocalFile(good, signal()))).toEqual(zip(1, 2));
  });

  it("refuses a bad CRC and unsafe names even in the last ZIP", async () => {
    const data = zip(2);
    data[30 + name(2).length] = 1;
    const plan = await prepareMerge(mods(), [source(1), file(data)], signal());
    await expect(plan.blob(signal())).rejects.toThrow(/m-2\.jar 无法读取或校验失败/);
    for (const path of ["../secret.jar", "mods/../ject1-Version1.jar", "mods/Project1-Version2.JAR"]) {
      const invalid = file(storedArchive([[path, bytes(1)]]));
      await expect(prepareMerge(mods(), [source(1, 2), invalid], signal())).rejects.toThrow(/按批保存/);
    }
  });

  it("does not dispatch another body or directory while the writer is blocked or cancelled", async () => {
    const store = await prepareMerge(mods(), inputs(), signal());
    const controller = new AbortController();
    const calls = vi.fn(async () => {
      await expect(store.blob(signal())).rejects.toThrow(/正在合并/);
      controller.abort("private");
    });
    await expect(store.write(calls, controller.signal)).rejects.toMatchObject({ name: "AbortError", message: "已取消。" });
    expect(calls).toHaveBeenCalledTimes(1);
    await expect(store.write(async () => { throw new Error("disk"); }, signal())).rejects.toThrow("disk");
    const parts: Blob[] = [];
    await store.write(async piece => { parts.push(piece); }, signal());
    expect(parts).toHaveLength(3);
    expect(Buffer.from(await readLocalFile(new Blob(parts), signal()))).toEqual(zip(1, 2));
  });

  it("leaves ordinary downloads capped while validating input count, size, duplicates and abort", async () => {
    const cancel = new AbortController();
    cancel.abort("private");
    await expect(prepareMerge(mods(), inputs(), cancel.signal)).rejects.toMatchObject({ name: "AbortError" });
    const f = source(1);
    for (const files of [[], [f], [f, f], Array.from({ length: 9 }, () => source(1)), [f, new File([], "a.jar")]]) {
      await expect(prepareMerge(mods(), files, signal())).rejects.toThrow(/2 至 8/);
    }
    const large = Array.from({ length: 9 }, (_, i) => ({ ...mod(i), size: MAX_BATCH_BYTES }));
    expect(mergeTargets(large.slice(0, 8))).toHaveLength(8);
    expect(() => mergeTargets(large)).toThrow(/1 GiB/);
    expect(() => createDownloadBatch(large.slice(0, 2))).toThrow(/128 MiB/);
    expect(() => mergeTargets([{ ...large[0]!, size: MAX_BATCH_BYTES + 1 }])).toThrow(/128 MiB/);
    expect(() => mergeTargets([mod(1), mod(1)])).toThrow(/重复/);
    const plan = await prepareMerge(large.slice(0, 2), inputs(), signal());
    await expect(plan.blob(signal())).rejects.toThrow(/超过 128 MiB/);
  });
});

const version = "f".repeat(64);
function sink() {
  const write = vi.fn(async (_part: Blob) => {});
  const close = vi.fn(async () => {});
  const abort = vi.fn(async () => {});
  const createWritable = vi.fn(async () => ({ write, close, abort }));
  const getFile = vi.fn(async () => ({ size: 0, lastModified: 7 }));
  const handle = { name: "save.zip", createWritable, getFile };
  const picker = vi.fn(async () => handle);
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("showSaveFilePicker", picker);
  const controller = new AbortController();
  const options = { signal: controller.signal, browser: false, report: vi.fn(), committing: vi.fn() };
  return { options, controller, picker, handle, getFile, createWritable, write, close, abort };
}

describe("合并文件的提交与取消", () => {
  it("does not offer the exposed but inaccessible picker on the sandboxed host", async () => {
    const s = sink();
    vi.stubGlobal("origin", "null");
    const plan = await prepareMerge(mods(), inputs(), signal());
    await expect(saveMerge(plan, version, s.options)).rejects.toThrow(/不支持选择保存位置/);
    expect(s.picker).not.toHaveBeenCalled();
    expect(s.options.committing).not.toHaveBeenCalled();
  });

  it("only closes the chosen destination after the final directory and a second empty check", async () => {
    const s = sink();
    const plan = await prepareMerge(mods(), inputs(), signal());
    expect(s.picker).not.toHaveBeenCalled();
    const output = saveMerge(plan, version, s.options);
    expect(s.picker).toHaveBeenCalledWith(expect.objectContaining({ suggestedName: "BlockIsle-mods-ffffffffffff-merged.zip" }));
    expect(await output).toBe("saved");
    expect(s.createWritable).toHaveBeenCalledWith({ keepExistingData: false, mode: "exclusive" });
    expect(s.write).toHaveBeenCalledTimes(3);
    expect(s.getFile).toHaveBeenCalledTimes(2);
    expect(s.options.committing).toHaveBeenCalledOnce();
    expect(s.close).toHaveBeenCalledOnce();
    expect(s.abort).not.toHaveBeenCalled();
    const data = new Blob(s.write.mock.calls.map(([value]) => value));
    expect(Buffer.from(await readLocalFile(data, signal()))).toEqual(zip(1, 2));
  });

  it("cancels the picker without writing or falling back to an automatic download", async () => {
    const s = sink();
    const plan = await prepareMerge(mods(), inputs(), signal());
    s.picker.mockRejectedValueOnce(new DOMException("private/file", "AbortError"));
    expect(await saveMerge(plan, version, s.options)).toBe("cancelled");
    expect(s.createWritable).not.toHaveBeenCalled();
    expect(s.options.committing).not.toHaveBeenCalled();
  });

  it("refuses unwanted extensions, nonempty or replaced targets", async () => {
    const s = sink();
    const plan = await prepareMerge(mods(), inputs(), signal());
    s.handle.name = "save.jar";
    await expect(saveMerge(plan, version, s.options)).rejects.toThrow(/扩展名/);
    s.handle.name = "save.ZIP";
    s.getFile.mockResolvedValueOnce({ size: 1, lastModified: 7 });
    await expect(saveMerge(plan, version, s.options)).rejects.toThrow(/已有内容/);
    expect(s.createWritable).not.toHaveBeenCalled();
    s.getFile.mockResolvedValueOnce({ size: 0, lastModified: 7 }).mockResolvedValueOnce({ size: 0, lastModified: 8 });
    await expect(saveMerge(plan, version, s.options)).rejects.toThrow(/已经变化/);
    expect(s.abort).toHaveBeenCalledOnce();
    expect(s.close).not.toHaveBeenCalled();
  });

  it.each(["write", "cancel", "hash", "quota", "close"])("aborts staging on %s", async failure => {
    const s = sink();
    const bad = file(storedArchive([[name(2), bytes(9)]]));
    const plan = await prepareMerge(mods(), failure === "hash" ? [source(1), bad] : inputs(), signal());
    if (failure === "write") s.write.mockRejectedValueOnce(new Error("private/path/x"));
    if (failure === "cancel") s.write.mockImplementationOnce(async () => { s.controller.abort("private"); });
    if (failure === "quota") s.write.mockRejectedValueOnce(new DOMException("private", "QuotaExceededError"));
    if (failure === "close") s.close.mockRejectedValueOnce(new Error("private/path"));
    const saving = saveMerge(plan, version, s.options);
    if (failure === "cancel") expect(await saving).toBe("cancelled");
    else await expect(saving).rejects.toThrow(failure === "quota" ? /空间不足/ : failure === "hash" ? /内容与清单/ : /无法保存合并文件/);
    expect(s.abort).toHaveBeenCalledOnce();
    expect(s.close).toHaveBeenCalledTimes(failure === "close" ? 1 : 0);
    if (failure !== "close") expect(s.write).toHaveBeenCalledTimes(1);
  });

  it("never prompts for a broken selection and makes the browser fallback explicit", async () => {
    const s = sink();
    const incomplete = await prepareMerge(mods(), [source(1), source(3)], signal());
    await expect(saveMerge(incomplete, version, s.options)).rejects.toThrow(/先核对/);
    const plan = await prepareMerge(mods(), inputs(), signal());
    await expect(saveMerge(plan, "../x", s.options)).rejects.toThrow(/先核对/);
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const makeURL = vi.fn(() => "blob:test");
    vi.stubGlobal("URL", class extends URL {
      static override createObjectURL = makeURL;
      static override revokeObjectURL = vi.fn();
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      expect(await saveMerge(plan, version, { ...s.options, browser: true })).toBe("browser");
      expect(click).toHaveBeenCalledOnce();
      expect(s.picker).not.toHaveBeenCalled();
      vi.advanceTimersByTime(30_000);
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:test");
    } finally { vi.useRealTimers(); }
  });
});
