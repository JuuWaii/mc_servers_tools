export const sourceIds = ["mojang", "paper", "fabric", "forge", "neoforge", "modrinth", "adoptium"] as const;
export type DownloadSource = (typeof sourceIds)[number];

const statuses = ["ok", "timeout", "network", "tls", "rate-limited", "unavailable", "invalid"] as const;
export type SourceStatus = (typeof statuses)[number];
export interface SourceResult {
  source: DownloadSource;
  status: SourceStatus;
  elapsedMs: number;
  checkedAtMs: number;
  retryAfterMs?: number;
}

function milliseconds(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// Keep only the fixed wire vocabulary. A proxy error, an unexpected response
// or a result belonging to another row must never become a green checkmark.
export function readSourceResult(reply: unknown, expected: DownloadSource): SourceResult {
  const result: unknown = (reply as { result?: unknown } | null)?.result;
  if (result && typeof result === "object") {
    const { source, status, elapsedMs, checkedAtMs, retryAfterMs } = result as Partial<SourceResult>;
    if (source === expected && status && statuses.includes(status) &&
        milliseconds(elapsedMs) && milliseconds(checkedAtMs) && checkedAtMs > 0 && checkedAtMs <= 8.64e15 &&
        (retryAfterMs === undefined || (milliseconds(retryAfterMs) && retryAfterMs > 0))) {
      return { source, status, elapsedMs, checkedAtMs, retryAfterMs };
    }
  }
  throw new Error("无法确认下载源检查结果");
}
