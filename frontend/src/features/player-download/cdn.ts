export class DownloadError extends Error {}
/** A validated source refused the requested range or supplied an unusable range description. */
export class RangeRejected extends DownloadError {}
export class AttemptError extends DownloadError {
  constructor(message: string, readonly interruptedBody: boolean, readonly timeout?: "response" | "body") {
    super(message);
  }
}

export const extendedSeconds = { response: 90, body: 120 } as const;
export const wrongSize = "文件大小与清单不符，请核对版本或向服主索取新清单。";
export const wrongRange = "无法核对续传范围或文件已变化。";
export const network = "连接中断或浏览器无法读取官方文件。请检查网络后重试，或到 Modrinth 版本页下载。";
export const busySource = "下载源繁忙，请稍后重试。";

// Abort even if the browser hasn't yet settled the fetch/read. Remove listeners
// on each read instead of accumulating pending Promise.race handlers per chunk.
export function interruptible<T>(pending: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new DOMException("已取消。", "AbortError"));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

// A hidden/absent ETag is allowed only on both sides of a splice. Never
// forward opaque header values to the CDN or expose them in progress events.
export function resumableTag(tag: string | null) {
  return tag === null || (tag.length <= 256 && /^"[\x21\x23-\x7e]*"$/.test(tag));
}

// CORS may hide Retry-After. Do not invent a deadline or let Date.parse
// interpret malformed/combined fields such as "1, 30" as calendar dates.
function retryDeadline(value: string | null) {
  if (!value || value.length > 64) return;
  const now = Date.now();
  const digits = /^\d+$/.test(value);
  const at = digits ? now + Number(value) * 1000 : Date.parse(value);
  if (!digits && new Date(at).toUTCString() !== value) return;
  if (Number.isSafeInteger(at) && at > now && at <= 8.64e15) return at;
}

export type Throttled = (status: 429 | 503, deadline?: number) => void;

export function requestFile(url: string, signal: AbortSignal, range?: string) {
  return interruptible(fetch(url, {
    method: "GET", mode: "cors", credentials: "omit", referrer: "", referrerPolicy: "no-referrer",
    redirect: "error", cache: "no-store", signal,
    ...(range && { headers: { Range: range } }),
  }), signal);
}

function isTransient(response: Response) {
  return response.status === 408 || response.status === 429 || response.status >= 500;
}

export function checkResponse(response: Response, url: string, throttled: Throttled) {
  if (response.redirected || response.url !== url || response.type !== "cors") throw new DownloadError(network);
  if (isTransient(response)) {
    if (response.status === 429 || response.status === 503) {
      throttled(response.status, retryDeadline(response.headers.get("retry-after")));
    }
    throw new AttemptError(busySource, false);
  }
  if (response.status === 416) throw new RangeRejected(wrongRange);
  if ((response.status !== 200 && response.status !== 206) || !response.body) {
    throw new DownloadError("官方文件暂时不可用，请稍后重试或检查 Modrinth 版本页。");
  }
}
