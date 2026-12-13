export interface PackShare {
  id: string;
  versionId: string;
  createdAtMs: number;
  expiresAtMs: number;
  size: number;
  sha256: string;
}
export interface IssuedPackShare {
  code: string;
  item: PackShare;
}

const hash = /^[a-f0-9]{64}$/;

// The list carries metadata only. Never retain additional response fields,
// including a code accidentally present on an older or malformed list.
function metadata({ id, versionId, createdAtMs, expiresAtMs, size, sha256 }: PackShare): PackShare {
  if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id) ||
      typeof versionId !== "string" || !hash.test(versionId) || typeof sha256 !== "string" || !hash.test(sha256) ||
      !Number.isSafeInteger(createdAtMs) || createdAtMs <= 0 || !Number.isSafeInteger(expiresAtMs) ||
      expiresAtMs <= createdAtMs || expiresAtMs > 8.64e15 || expiresAtMs - createdAtMs > 900000 ||
      !Number.isSafeInteger(size) || size <= 0 || size > 4 * 1024 * 1024) throw new Error();
  return { id, versionId, createdAtMs, expiresAtMs, size, sha256 };
}

export function readShares(items: PackShare[]) {
  if (!Array.isArray(items) || items.length > 8) throw new Error();
  const rows = items.map(metadata);
  if (new Set(rows.map(item => item.id)).size !== rows.length) throw new Error();
  return rows.filter(item => item.expiresAtMs > Date.now()).sort((a, b) => b.createdAtMs - a.createdAtMs);
}

export function readIssuedShare(result: IssuedPackShare, versionId: string): IssuedPackShare {
  const item = metadata(result.item);
  if (item.versionId !== versionId || item.expiresAtMs <= Date.now() ||
      typeof result.code !== "string" || !/^BP1(?:-[A-F0-9]{4}){6}$/.test(result.code)) throw new Error();
  return { code: result.code, item };
}
