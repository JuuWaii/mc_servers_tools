import { CheckError } from "../client-pack/verify";

const MAX_ENTRIES = 4096;
const MAX_JARS = 1024;
const empty = "文件夹顶层没有 JAR。请选游戏实例的 mods 文件夹，或按空文件夹核对。";
const overflow = "选择的内容过多。请选择 mods 文件夹，最多 4096 项、1024 个 JAR。";
const oneFolder = "请单独拖入一个 mods 文件夹，或只选择要核对的 JAR 文件。";
const unavailable = "无法读取文件夹，请检查访问权限，或改用「选择 JAR 文件」。";
const jar = (name: string) => /^.+\.jar$/i.test(name);
// Finder can leave AppleDouble sidecars, e.g. ._sodium.jar, on shared drives.
const folderJar = (name: string) => !name.startsWith("._") && jar(name);

// A folder picker also lists files in subfolders. Use the path only to
// distinguish direct children. Never open nested files or keep the path.
export function pickedFolder(selection: FileList) {
  if (selection.length > MAX_ENTRIES) throw new CheckError(overflow);
  const files: File[] = [];
  let root: string | undefined;
  for (const file of Array.from(selection)) {
    const parts = file.webkitRelativePath?.split("/");
    const directory = parts?.[0];
    if (!directory || parts.length < 2 || parts.at(-1) !== file.name ||
      parts.some(name => !name || name === "." || name === "..") || (root && directory !== root)) {
      throw new CheckError(unavailable);
    }
    root = directory;
    if (parts.length === 2 && folderJar(file.name)) files.push(file);
    if (files.length > MAX_JARS) throw new CheckError(overflow);
  }
  if (!files.length) throw new CheckError(empty);
  return files;
}

function receive<T>(signal: AbortSignal, request: (done: (data: T) => void, fail: () => void) => void) {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const stop = () => reject(signal.reason);
    const done = (data: T) => { signal.removeEventListener("abort", stop); resolve(data); };
    const fail = () => { signal.removeEventListener("abort", stop); reject(new CheckError(unavailable)); };
    signal.addEventListener("abort", stop, { once: true });
    try { request(done, fail); } catch { fail(); }
  });
}

// readEntries may deliver many batches. Stop on the empty batch, and do not
// publish a partial selection if a later entry becomes inaccessible.
async function folderFiles(directory: FileSystemDirectoryEntry, signal: AbortSignal) {
  const reader = directory.createReader();
  const entries: FileSystemFileEntry[] = [];
  let seen = 0;
  for (;;) {
    const batch = await receive<FileSystemEntry[]>(signal, (yes, no) => reader.readEntries(yes, no));
    if (!batch.length) break;
    seen += batch.length;
    if (seen > MAX_ENTRIES) throw new CheckError(overflow);
    for (const entry of batch) {
      if (!entry.isFile || entry.isDirectory || !folderJar(entry.name)) continue;
      entries.push(entry as FileSystemFileEntry);
      if (entries.length > MAX_JARS) throw new CheckError(overflow);
    }
  }
  if (!entries.length) throw new CheckError(empty);
  const files: File[] = [];
  for (const entry of entries) {
    const file = await receive<File>(signal, (yes, no) => entry.file(yes, no));
    if (file.name !== entry.name) throw new CheckError(unavailable);
    files.push(file);
  }
  return files;
}

// The drag data store is only readable during the drop event.
export async function droppedMods(transfer: DataTransfer, signal: AbortSignal) {
  if (transfer.files.length > MAX_JARS || transfer.items?.length > MAX_ENTRIES) throw new CheckError(overflow);
  const items = Array.from(transfer.items ?? []).filter(item => item.kind === "file");
  const folders = items.map(item => item.webkitGetAsEntry?.()).filter(entry => entry?.isDirectory);
  if (folders.length) {
    if (items.length !== 1 || transfer.files.length > 1) throw new CheckError(oneFolder);
    return folderFiles(folders[0] as FileSystemDirectoryEntry, signal);
  }
  const files = Array.from(transfer.files);
  if (!files.length || (items.length && items.length !== files.length) || files.some(file => !jar(file.name))) {
    throw new CheckError(oneFolder);
  }
  return files;
}
