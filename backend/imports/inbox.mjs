/**
 * Read-only import inbox browser. Fixed exact `<dataDir>/imports` root only.
 * Names use the same validator as inspect `inboxName`; responses contain
 * literal names only, never paths. No symlinks, hardlinks or staging roots.
 */
import { lstat, opendir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";

export const INBOX_MAX_ENTRIES = 200;
export const INBOX_SCAN_LIMIT = 1024;
/** Single name validator shared by inbox listing and inspect(inboxName). */
export const INBOX_NAME_RE = /^[\p{L}\p{N}_. -]{1,128}$/u;
export function isValidInboxName(name) {
  return typeof name === "string"
    && INBOX_NAME_RE.test(name)
    && !name.startsWith('.')
    && !/\.(?:tmp|partial|part)$/i.test(name)
    && name.trim() === name;
}

export class InboxError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "InboxError";
    this.code = code;
  }
}

function sameIdentity(a, b) {
  return a && b && a.dev === b.dev && a.ino === b.ino;
}

async function resolveRoot(dataDir) {
  let dataReal;
  try { dataReal = await realpath(dataDir); } catch { throw new InboxError("INBOX_UNAVAILABLE", "import inbox unavailable"); }
  const root = join(dataReal, "imports");
  let rootStat;
  try { rootStat = await lstat(root); } catch (e) {
    if (e.code === "ENOENT") return { root, dataReal, missing: true };
    throw new InboxError("INBOX_UNAVAILABLE", "import inbox unavailable");
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new InboxError("INBOX_UNSAFE", "import inbox is not a plain directory");
  let rootReal;
  try { rootReal = await realpath(root); } catch { throw new InboxError("INBOX_UNAVAILABLE", "import inbox unavailable"); }
  if (rootReal !== root) throw new InboxError("INBOX_UNSAFE", "import inbox root is not canonical");
  const parentStat = await lstat(dataReal);
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) throw new InboxError("INBOX_UNSAFE", "import inbox parent is unsafe");
  return { root, dataReal, missing: false, rootStat, parentStat };
}

/**
 * List only immediate, safe literal names under the exact imports root.
 * Scans are capped by INBOX_SCAN_LIMIT; output is capped by INBOX_MAX_ENTRIES.
 */
export async function listInboxNames(dataDir) {
  const resolved = await resolveRoot(dataDir);
  if (resolved.missing) return { items: [], count: 0, truncated: false, skippedUnsafe: 0, scanned: 0, scanLimit: INBOX_SCAN_LIMIT };
  const { root, dataReal, rootStat, parentStat } = resolved;
  let dir;
  try { dir = await opendir(root); } catch { throw new InboxError("INBOX_UNAVAILABLE", "import inbox unreadable"); }
  const items = [];
  let scanned = 0;
  let truncated = false;
  let skippedUnsafe = 0;
  try {
    while (true) {
      if (scanned >= INBOX_SCAN_LIMIT) { truncated = true; break; }
      const entry = await dir.read();
      if (!entry) break;
      scanned += 1;
      const name = entry.name;
      if (!isValidInboxName(name) || entry.isSymbolicLink()) { skippedUnsafe += 1; continue; }
      let st;
      try { st = await lstat(join(root, name)); } catch { skippedUnsafe += 1; continue; }
      if (st.isSymbolicLink()) { skippedUnsafe += 1; continue; }
      if (st.isFile()) {
        if (st.nlink !== 1) { skippedUnsafe += 1; continue; }
      } else if (!st.isDirectory()) { skippedUnsafe += 1; continue; }
      if (items.length >= INBOX_MAX_ENTRIES) { truncated = true; continue; }
      items.push(name);
    }
  } finally {
    await dir.close().catch(() => {});
  }
  // Cheap post-scan identity: exact root, parent and canonical root must not change.
  let postRoot; let postParent; let postReal;
  try { postRoot = await lstat(root); postParent = await lstat(dataReal); postReal = await realpath(root); } catch { throw new InboxError("INBOX_UNSAFE", "import inbox changed during scan"); }
  if (!sameIdentity(rootStat, postRoot) || !sameIdentity(parentStat, postParent) || postReal !== root) {
    throw new InboxError("INBOX_UNSAFE", "import inbox changed during scan");
  }
  items.sort((a, b) => a.localeCompare(b));
  return { items, count: items.length, truncated, skippedUnsafe, scanned, scanLimit: INBOX_SCAN_LIMIT };
}
