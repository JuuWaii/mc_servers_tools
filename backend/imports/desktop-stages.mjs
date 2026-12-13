// The daemon must reap abandoned native stages even if no archive is imported.
import { lstat, readdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";

export const STAGE_ID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;

export async function privateDesktopImportRoot(dataDir) {
  const root = join(await realpath(dataDir), "runtime", "desktop-imports");
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.()
      || (info.mode & 0o777) !== 0o700 || await realpath(root) !== root) throw new Error("unsafe desktop stage root");
  return root;
}

export async function reapDesktopImportStages(dataDir) {
  const root = await privateDesktopImportRoot(dataDir).catch(() => null);
  if (!root) return;
  const deadline = Date.now() - 60 * 60 * 1000;
  for (const id of await readdir(root)) {
    if (!STAGE_ID.test(id)) continue;
    const stage = join(root, id);
    const info = await lstat(stage).catch(() => null);
    if (info?.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o777) === 0o700 && info.mtimeMs < deadline) {
      await rm(stage, { recursive: true, force: true }).catch(() => {});
    }
  }
}
