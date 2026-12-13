import { pairingAllowed } from "../../api/pairingOrigin";
import { normalizeCode, uncertain, type Result } from "./transport";

export function browserProblem(): string {
  const handlers = (window as Window & { webkit?: { messageHandlers?: unknown } }).webkit?.messageHandlers;
  const ua = navigator.userAgent;
  if (window.top !== window || handlers || (/(Macintosh|iPhone|iPad|iPod)/.test(ua) && /AppleWebKit/.test(ua) && !/Safari\//.test(ua))) {
    return "请在独立浏览器中打开服主给的领取页。应用内窗口可能无法下载，本次未使用领取码。";
  }
  if (!pairingAllowed(new URL(location.href)).ok || !window.isSecureContext) {
    return "请用受信任的 HTTPS 地址或本机回环地址打开领取页。";
  }
  if (!globalThis.crypto?.subtle?.digest || typeof Worker !== "function" || typeof ReadableStream === "undefined" ||
      typeof URL.createObjectURL !== "function" || typeof URL.revokeObjectURL !== "function" ||
      !("download" in document.createElement("a"))) {
    return "浏览器缺少安全校验或文件下载功能，请换用新版浏览器。领取码尚未使用。";
  }
  return "";
}

export function redeem(input: string, signal: AbortSignal): Promise<Result> {
  const problem = browserProblem();
  if (problem) return Promise.resolve({ error: problem });
  if (location.hash !== "#get-pack" || location.search) return Promise.resolve({ error: "请使用不带参数的领取页。" });
  const code = normalizeCode(input);
  if (!code) return Promise.resolve({ error: "请输入以 BP1 开头的完整领取码，不能使用链接或登录令牌。" });
  if (signal.aborted) return Promise.resolve({ error: uncertain });

  return new Promise<Result>(resolve => {
    const worker = new Worker(new URL("./receive.worker.ts", import.meta.url), { type: "module", credentials: "omit" });
    function finish(reply: Result) {
      signal.removeEventListener("abort", stop);
      worker.terminate();
      resolve(reply);
    }
    function stop() { finish({ error: uncertain }); }
    signal.addEventListener("abort", stop, { once: true });
    worker.onmessage = (event: MessageEvent<Result>) => finish(event.data);
    worker.onerror = event => { event.preventDefault(); stop(); };
    worker.onmessageerror = stop;
    try { worker.postMessage(code); } catch { stop(); }
  }).catch(() => ({ error: "当前浏览器无法安全启动领取，请换用新版浏览器。领取码尚未使用。" }));
}
