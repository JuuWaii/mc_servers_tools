import { active, digestHex, MAX_MODS, readCheckedArchive, readLocalFile } from "./compare";

export interface ExpectedMod {
  project: string;
  version: string;
  title: string;
  size: number;
  client: "required" | "optional";
  sha512: string;
}

export interface PlayerManifest {
  dependencies: Record<string, string>;
  versionId: string;
  mods: ExpectedMod[];
}

export interface ModMatch {
  mod: ExpectedMod;
  files: string[];
}

/** Local hints refer to a row, never to a filename, which need not be unique. */
export interface PreviousFile {
  index: number;
  project: string;
  version: string;
  replacement?: string;
  conflict?: true;
}

export interface PlayerCheck {
  matches: ModMatch[];
  extras: string[];
  unreadable: string[];
  previous?: { files: PreviousFile[]; skipped: number };
}

// Web Crypto takes the entire buffer and can make its own copy. Bound the
// actual reads more tightly than the exporter's streaming server-side limit.
const MiB = 1024 * 1024;
const MAX_SELECTION = 1024;
const MAX_READ = 128 * MiB;
const MAX_TOTAL = 4096 * MiB;
const INVALID = "客户端清单不完整或包含重复的模组、版本或文件摘要，无法唯一核对。请重新导出客户端包。";

export class CheckError extends Error {}

function requireCrypto() {
  if (typeof globalThis.crypto?.subtle?.digest !== "function") {
    throw new CheckError("浏览器无法校验文件。请通过 HTTPS、本机地址或桌面应用访问。");
  }
}

// A single digest can only identify one project. Equal filenames and equal
// sizes are fine: neither is evidence of identity.
export function indexMods(mods: readonly ExpectedMod[]) {
  if (!Array.isArray(mods) || mods.length > MAX_MODS) throw new CheckError(INVALID);
  const projects = new Set<string>(), versions = new Set<string>();
  const byHash = new Map<string, ModMatch>();
  for (const { project, version, title, size, sha512, client } of mods) {
    if (typeof project !== "string" || typeof version !== "string" || typeof title !== "string" || typeof sha512 !== "string" ||
        !/^[A-Za-z0-9]{8}$/.test(project) || !/^[A-Za-z0-9]{8}$/.test(version) ||
        !/^[a-f0-9]{128}$/.test(sha512) || !Number.isSafeInteger(size) || size < 1 || size > 512 * MiB ||
        !title || /[\\/:\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(title) || (client !== "required" && client !== "optional") ||
        projects.has(project) || versions.has(version) || byHash.has(sha512)) throw new CheckError(INVALID);
    projects.add(project);
    versions.add(version);
    byHash.set(sha512, { mod: { project, version, title, size, sha512, client }, files: [] });
  }
  return byHash;
}

export async function readPlayerManifest(file: File, signal: AbortSignal): Promise<PlayerManifest> {
  try {
    active(signal);
    requireCrypto();
    const archive = await readCheckedArchive(file, signal);
    active(signal);
    // Kits are identified by their exact layout, even after a rename.
    // A standalone launcher manifest keeps its existing extension check.
    if (!archive.isKit && !/\.mrpack$/i.test(file.name)) {
      throw new CheckError("单独的客户端包应使用 .mrpack 扩展名。也可以直接选择方屿导出的 .zip 玩家套件。");
    }
    const mods = Array.from(archive.mods, ([project, { title, file, sha512 }]) => ({ project, title, ...file, sha512 }));
    // The reader already enforces unique project and release IDs. Local
    // matching also needs a unique digest, unlike comparing two exports.
    if (new Set(mods.map(mod => mod.sha512)).size !== mods.length) throw new CheckError(INVALID);
    return { dependencies: archive.before, versionId: archive.versionId, mods };
  } catch (error) {
    active(signal);
    if (error instanceof CheckError) throw error;
    throw new CheckError("客户端包未通过格式或内容校验。请选择方屿原样导出的 .mrpack（最大 4 MiB）或 .zip 玩家套件（最大 8 MiB），不要重新压缩。");
  }
}

// Only the display name is used, never webkitRelativePath or a file URL.
function selected(files: readonly File[], sizes: Set<number>) {
  if (files.length > MAX_SELECTION) throw new CheckError("一次最多选择 1024 个 JAR 文件。");
  let total = 0;
  const selection = Array.from(files, file => {
    const name = file.name.split(/[\\/:]/).pop()!.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "");
    if (!/^.+\.jar$/i.test(name)) throw new CheckError("请只选择 mods 文件夹中的 .jar 文件。");
    const size = file.size;
    if (!Number.isSafeInteger(size) || size < 0) throw new CheckError("文件大小无效，请重新选择模组。");
    if (sizes.has(size)) {
      if (size > MAX_READ) throw new CheckError("需要核验的单个文件超过 128 MiB，浏览器无法安全地一次读入。");
      total += size;
      if (total > MAX_TOTAL) throw new CheckError("需要核验的文件合计超过 4 GiB，请检查选择范围。");
    }
    return { name, size, file };
  });
  if (total) requireCrypto();
  return selection;
}

async function fileHash(file: File, size: number, signal: AbortSignal) {
  try {
    const bytes = await readLocalFile(file, signal);
    active(signal);
    if (bytes.byteLength !== size) return null;
    return await digestHex("SHA-512", bytes, signal);
  } catch {
    active(signal);
    return null;
  }
}

export async function checkPlayerMods(
  plan: PlayerManifest,
  files: readonly File[],
  signal: AbortSignal,
  onProgress: (checked: number, total: number) => void,
  previous?: PlayerManifest,
  onFirstMatch?: (project: string, file: File) => void,
): Promise<PlayerCheck> {
  try {
    active(signal);
    const byHash = indexMods(plan.mods);
    const matches = Array.from(byHash.values());
    const sizes = new Set(matches.map(match => match.mod.size));
    const before = previous && indexMods(previous.mods);
    const current = new Map(matches.map(({ mod }) => [mod.project, mod]));
    const allSizes = new Set(sizes);
    for (const { mod } of before?.values() ?? []) allSizes.add(mod.size);
    // Old-only files can now need a digest. Count them against the same
    // selection limits and read each chosen file at most once.
    const selection = selected(files, allSizes);
    const older: PreviousFile[] = [];
    let skipped = 0;
    const extras: string[] = [], unreadable: string[] = [];
    let checked = 0;
    if (!selection.length) onProgress(0, 0);
    for (const { file, name, size } of selection) {
      active(signal);
      if (!allSizes.has(size)) extras.push(name);
      else {
        const hash = await fileHash(file, size, signal);
        active(signal);
        const match = hash === null ? undefined : byHash.get(hash);
        if (hash === null && sizes.has(size)) unreadable.push(name);
        else if (match?.mod.size === size) {
          // A display name cannot identify a File. The downloader keeps a
          // reference to one exact candidate, never the bytes or a path.
          if (!match.files.length) onFirstMatch?.(match.mod.project, file);
          match.files.push(name);
        } else {
          const index = extras.push(name) - 1;
          const prior = hash === null ? undefined : before?.get(hash)?.mod;
          if (hash === null) skipped++;
          if (prior?.size === size) {
            const { project, version } = prior;
            const next = current.get(project);
            // A reused version with different contents is inconsistent.
            // Never infer which copy to keep from its name or its date.
            older.push({ index, project, version,
              ...(next?.version === version ? { conflict: true as const } :
                next ? { replacement: next.version } : {}) });
          }
        }
      }
      onProgress(++checked, selection.length);
    }
    active(signal);
    return { matches, extras, unreadable, ...(before && { previous: { files: older, skipped } }) };
  } catch (error) {
    active(signal);
    if (error instanceof CheckError) throw error;
    throw new CheckError("未能完成本地模组核对，请重新选择文件。");
  }
}
