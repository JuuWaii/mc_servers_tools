import { ApiError } from "./errors";

export const archiveLimit = 2 * 1024 ** 3;
const header = "X-BlockIsle-Backup-Resume";
export type BackupPrefix = { offset: number; sha256: string };

export function invalidArchive(status = 200) {
  return new ApiError({ status, code: "BACKUP_RESPONSE_INVALID", message: "备份不完整或与所选文件不符，已停止下载。请刷新后重试。" });
}

export function resumeHeader(prefix?: BackupPrefix): Record<string, string> {
  if (!prefix) return {};
  const { offset, sha256 } = prefix;
  if (!Number.isSafeInteger(offset) || offset <= 0 || offset > archiveLimit
    || typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) throw invalidArchive(0);
  return { [header]: `v1 ${offset} ${sha256}` };
}

// An acknowledged continuation is a 200 with ONLY the suffix. Never treat a
// legacy full response as that suffix, even when Content-Length is absent.
export async function backupResponse(response: Response, backupId: string, prefix?: BackupPrefix) {
  const h = response.headers;
  const encoding = h.get("content-encoding");
  const length = h.get("content-length");
  const offset = prefix?.offset ?? 0;
  const total = length === null ? null : offset + Number(length);
  const ack = h.get(header);
  if (response.status !== 200 || !response.body || response.redirected || h.has("content-range")
    || h.get("content-type") !== "application/gzip" || (encoding !== null && encoding !== "identity")
    || h.get("content-disposition") !== `attachment; filename="mc001-backup-${backupId}.tar.gz"`
    || (ack !== null && !h.get("cache-control")?.split(",").some(value => value.trim().toLowerCase() === "no-store"))
    || (prefix ? ack !== resumeHeader(prefix)[header] : ack !== null && ack !== "v1")
    || (total !== null && (!Number.isSafeInteger(total) || total < Math.max(offset, 18)
      || total > archiveLimit || String(total - offset) !== length))) {
    await response.body?.cancel().catch(() => {});
    throw invalidArchive(response.status);
  }
  return { body: response.body, total, resumable: ack !== null };
}
