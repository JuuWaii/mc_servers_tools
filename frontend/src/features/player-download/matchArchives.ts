import { active } from "../client-pack/compare";
import { CheckError, indexMods, type ExpectedMod } from "../client-pack/verify";
import { MAX_BATCH_BYTES, MAX_JOINED_BYTES, MAX_LOCAL_ARCHIVES } from "./engine";
import { localJar, readLocalDirectory, type LocalEntry } from "./localArchive";

type Progress = (step: "directory" | "jar", index: number, count: number) => void;
type Match = { file: File; entry: LocalEntry; mod: ExpectedMod };

// Keep a reference to the selected ZIP slice, never the buffer used to hash it.
// Downstream assembly treats it like any other local JAR and rechecks its hash.
async function matchBody({ file, entry, mod }: Match, signal: AbortSignal) {
  const part = file.slice(entry.offset, entry.offset + entry.size);
  if (part.size !== entry.size) throw new CheckError("模组 ZIP 读取不完整，请重新选择文件。");
  const candidate = new File([part], mod.project + "-" + mod.version + ".jar");
  const { hash, crc } = await localJar(candidate, entry.size, signal);
  active(signal);
  if (crc !== entry.crc) throw new CheckError("模组 ZIP 内容损坏。请重新保存原文件后再试。");
  return hash === mod.sha512 ? candidate : undefined;
}

/** Check all directories first. A partial result must never replace the player's previous selection. */
export async function matchArchives(
  mods: readonly ExpectedMod[], files: readonly File[], signal: AbortSignal, progress?: Progress,
) {
  active(signal);
  if (!Array.isArray(files) || !files.length || files.length > MAX_LOCAL_ARCHIVES ||
    new Set(files).size !== files.length || files.some(file => !(file instanceof File) || !/^.+\.zip$/i.test(file.name))) {
    throw new CheckError("请一次选择 1 至 8 份不同的方屿模组 ZIP。");
  }
  const inputs = Array.from(files);
  const desired = new Map(Array.from(indexMods(mods).values(), ({ mod }) => [mod.project, mod]));
  const candidates: Match[] = [];
  let remaining = MAX_JOINED_BYTES;
  try {
    for (const [i, file] of inputs.entries()) {
      active(signal);
      progress?.("directory", i + 1, inputs.length);
      active(signal);
      const entries = await readLocalDirectory(file, remaining, signal, MAX_BATCH_BYTES);
      active(signal);
      for (const entry of entries) {
        remaining -= entry.size;
        const mod = desired.get(entry.project);
        if (!mod || mod.version !== entry.version || mod.size !== entry.size) continue;
        candidates.push({ file, entry, mod });
      }
    }
  } catch {
    active(signal);
    throw new CheckError("请选方屿下载工具保存的模组 ZIP。每个模组最多 128 MiB，所有包内模组合计最多 1 GiB。玩家套件请在打开清单时选择。");
  }

  const copies = new Map<string, File>();
  let bytes = 0;
  for (const [i, candidate] of candidates.entries()) {
    active(signal);
    const { mod } = candidate;
    progress?.("jar", i + 1, candidates.length);
    active(signal);
    if (copies.has(mod.project)) continue;
    try {
      const match = await matchBody(candidate, signal);
      if (match) {
        copies.set(mod.project, match);
        bytes += mod.size;
      }
    } catch (error) {
      active(signal);
      if (error instanceof CheckError) throw error;
      throw new CheckError("无法读取模组 ZIP 内的文件，请检查原文件和读取权限。");
    }
  }
  active(signal);
  return { copies, bytes, archives: inputs.length };
}
