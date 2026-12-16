import { active } from "../client-pack/compare";
import type { ExpectedMod } from "../client-pack/verify";
import { DownloadError, MAX_BATCH_BYTES, MAX_LOCAL_ARCHIVES, mergeTargets } from "./engine";
import { localJar, readLocalDirectory, type LocalEntry } from "./localArchive";
import { storedZip } from "./zip";

type Candidate = { file: File; entry: LocalEntry };
export type MergeReport = (done: number, count: number) => void;
export type MergePlan = Awaited<ReturnType<typeof prepareMerge>>;

// A directory match is NOT proof of content. Keep the selected File objects
// and byte offsets private. Read and verify each selected body at save time.
export async function prepareMerge(mods: readonly ExpectedMod[], files: readonly File[], signal: AbortSignal) {
  active(signal);
  const targets = mergeTargets(mods);
  if (!Array.isArray(files) || files.length < 2 || files.length > MAX_LOCAL_ARCHIVES ||
    new Set(files).size !== files.length || files.some(f => !(f instanceof File) || !/^.+\.zip$/i.test(f.name))) {
    throw new DownloadError("请同时选择 2 至 8 份不同的方屿模组 ZIP。");
  }
  const inputs = Array.from(files);
  const byProject = new Map(targets.map(mod => [mod.project, { mod, matches: [] as Candidate[] }]));
  let skipped = 0, duplicates = 0;
  for (const file of inputs) {
    active(signal);
    let entries: LocalEntry[];
    try { entries = await readLocalDirectory(file, MAX_BATCH_BYTES, signal); }
    catch {
      active(signal);
      throw new DownloadError("无法读取模组 ZIP。请选择玩家工具按批保存的原文件，每批最多 128 MiB。");
    }
    active(signal);
    for (const entry of entries) {
      const item = byProject.get(entry.project);
      if (!item || item.mod.version !== entry.version || item.mod.size !== entry.size) {
        skipped++;
        continue;
      }
      if (item.matches.length) duplicates++;
      item.matches.push({ file, entry });
    }
  }
  const missing = targets.filter(m => !byProject.get(m.project)!.matches.length);
  const total = targets.reduce((sum, mod) => sum + mod.size, 0);

  async function checked(mod: ExpectedMod, signal: AbortSignal) {
    for (const { file, entry } of byProject.get(mod.project)!.matches) {
      active(signal);
      const result = await localJar(file, entry.size, signal, entry).catch(error => {
        active(signal);
        if (typeof globalThis.crypto?.subtle?.digest !== "function") throw error;
        throw new DownloadError(mod.title + " 无法读取或校验失败。请重新获取该模组所在的那一批。");
      });
      active(signal);
      if (result.hash === mod.sha512) {
        return { project: mod.project, version: mod.version, crc: result.crc, blob: new Blob([result.data]) };
      }
    }
    throw new DownloadError("模组内容与清单不符，请重新获取 " + mod.title + " 所在的那一批。");
  }

  // A sink must be private until this resolves. Never publish a partial
  // archive if verification, writing or the final directory fails.
  let writing = false;
  async function write(sink: (part: Blob) => Promise<void>, signal: AbortSignal, report?: MergeReport) {
    active(signal);
    if (missing.length) throw new DownloadError("选中的模组还没集齐。请补充缺少的批次，或返回调整选择。");
    if (writing) throw new DownloadError("正在合并，请等待本次保存完成。");
    writing = true;
    try {
      const zip = storedZip();
      for (const [i, mod] of targets.entries()) {
        report?.(i, targets.length);
        const jar = await checked(mod, signal);
        active(signal);
        await sink(zip.entry(jar));
        active(signal);
      }
      await sink(zip.finish());
      active(signal);
      report?.(targets.length, targets.length);
      active(signal);
    } finally {
      writing = false;
    }
  }
  async function blob(signal: AbortSignal, report?: MergeReport) {
    if (total > MAX_BATCH_BYTES) throw new DownloadError("合计超过 128 MiB，请选择支持直接保存到本机的浏览器或减少勾选。");
    const parts: Blob[] = [];
    await write(async part => { parts.push(part); }, signal, report);
    active(signal);
    return new Blob(parts, { type: "application/zip" });
  }
  return Object.freeze({
    archives: inputs.length, selected: targets.length, total, missing: Object.freeze(missing),
    skipped, duplicates, write, blob,
  });
}
