import { describe, expect, it, vi } from "vitest";
import { droppedMods, pickedFolder } from "./folder";

const jar = (name = "a.jar") => new File(["a"], name);
const asList = (files: File[]) => files as unknown as FileList;
const put = (file: File, path = "private/") => Object.defineProperty(file, "webkitRelativePath", { value: path + file.name });
const offer = (entry: object) => ({ kind: "file", webkitGetAsEntry: () => entry });
const signal = () => new AbortController().signal;
const drag = (...entries: object[]) => ({ files: [], items: entries.map(offer) }) as unknown as DataTransfer;
const entry = (value: File) => ({ name: value.name, isFile: true, file: vi.fn((ok: (file: File) => void) => ok(value)) });

function folder(batches: object[][]) {
  const readEntries = vi.fn((ok: (entries: object[]) => void) => ok(batches.shift() ?? []));
  return { isDirectory: true, createReader: vi.fn(() => ({ readEntries })) };
}

describe("bounded read of the top level of mods", () => {
  it("reads all directory batches and skips disabled files, subfolders and non-JARs", async () => {
    const first = jar();
    const last = jar("B.JAR");
    const skip = entry(jar("backup.jar.disabled"));
    const meta = entry(jar("._a.jar"));
    expect(pickedFolder(asList([put(jar("._meta.jar")), put(jar("mod.jar"))]))).toHaveLength(1);
    const sub = { ...folder([[entry(first)]]), name: "sub.jar" };
    const source = folder([[entry(first), skip, meta], [sub, entry(last)]]);
    expect(await droppedMods(drag(source), signal())).toEqual([first, last]);
    expect(source.createReader).toHaveBeenCalledOnce();
    expect(sub.createReader).not.toHaveBeenCalled();
    expect(meta.file).not.toHaveBeenCalled();
    expect(skip.file).not.toHaveBeenCalled();
  });

  it("rejects different roots, empty, ambiguous, oversized and overly broad folder selections", async () => {
    expect(pickedFolder(asList([put(jar("A.JAR"))]))).toHaveLength(1);
    for (const list of [[put(jar()), put(jar(), "other/")], [jar()], [put(jar(), "private/../")]]) {
      expect(() => pickedFolder(asList(list))).toThrow(/无法读取文件夹/);
    }
    expect(() => pickedFolder(asList(Array(4097).fill(put(jar()))))).toThrow(/4096/);
    expect(() => pickedFolder(asList(Array(1025).fill(put(jar()))))).toThrow(/1024/);
    await expect(droppedMods(drag(folder([])), signal())).rejects.toThrow(/顶层没有 JAR/);
    await expect(droppedMods(drag(folder([]), entry(jar())), signal())).rejects.toThrow(/单独/);
    const valid = entry(jar());
    await expect(droppedMods(drag(folder([Array(1024).fill(valid), [valid]])), signal())).rejects.toThrow(/1024/);
    await expect(droppedMods(drag(folder([Array(4097).fill({})])), signal())).rejects.toThrow(/4096/);
    expect(valid.file).not.toHaveBeenCalled();
  });

  it("does not treat an unreadable file or changed filename as a partial success", async () => {
    const first = entry(jar());
    for (const broken of [{ ...entry(jar()), name: "missing.jar" },
      { ...entry(jar()), file: () => { throw Error("/private/hidden"); } }]) {
      await expect(droppedMods(drag(folder([[first, broken]])), signal())).rejects.toThrow(/^无法读取文件夹/);
    }
    expect(first.file).toHaveBeenCalledTimes(2);
  });
});
