import { pairingAllowed } from "../../api/pairingOrigin";

const endpoint = "/api/v1/pack-shares/redeem";
const limit = 4 * 1024 * 1024;
export const uncertain = "未能确认领取结果，领取码可能已使用。请向服主索取新码。";
const invalidFile = "客户端包未通过校验，未保存文件。领取码可能已使用，请联系服主。";

export function normalizeCode(input: string) {
  if (input.length > 64 || !/^[A-Za-z0-9 -]+$/.test(input)) return null;
  const compact = input.replace(/[ -]/g, "").toUpperCase();
  if (!/^BP1[0-9A-F]{24}$/.test(compact)) return null;
  return "BP1-" + compact.slice(3).match(/.{4}/g)!.join("-");
}

export type VerifiedPack = { name: string; blob: Blob };
export type Result = { file: VerifiedPack } | { error: string };

// Never use the console client. Drop server error bodies without decoding them.
function rejectResponse(response: Response, error: string) {
  void response.body?.cancel().catch(() => {});
  return { error };
}

async function verify(response: Response): Promise<Result> {
  if (response.redirected || (response.url && response.url !== location.origin + endpoint)) {
    return rejectResponse(response, uncertain);
  }
  if (response.status === 404) return rejectResponse(response, "领取码无效、过期或已使用。请向服主索取新码。");
  if (response.status === 429) return rejectResponse(response, "尝试过于频繁，请稍后再试。");
  if (response.status !== 200) return rejectResponse(response, uncertain);
  const h = response.headers;
  const tag = h.get("etag") ?? "";
  const expected = h.get("x-blockisle-sha256") ?? "";
  const length = h.get("content-length") ?? "";
  const size = Number(length);
  const name = "BlockIsle-client-" + tag.slice(1, 13) + ".mrpack";
  if (!/^"[0-9a-f]{64}"$/.test(tag) || !/^[0-9a-f]{64}$/.test(expected) ||
      !/^[1-9][0-9]{0,6}$/.test(length) || size < 30 || size > limit ||
      h.get("content-type") !== "application/zip" || (h.get("content-encoding") ?? "identity") !== "identity" ||
      h.get("content-disposition") !== 'attachment; filename="' + name + '"' ||
      !h.get("cache-control")?.split(",").some(value => value.trim().toLowerCase() === "no-store") || !response.body) {
    return rejectResponse(response, invalidFile);
  }

  // Enforce the declared length even when the peer keeps sending data.
  const data = new Uint8Array(size);
  const reader = response.body.getReader();
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();

      if (done) break;
      if (value.byteLength > size - offset) {
        void reader.cancel().catch(() => {});
        return { error: invalidFile };
      }
      data.set(value, offset);
      offset += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (offset !== size || data[0] !== 80 || data[1] !== 75 || data[2] !== 3 || data[3] !== 4) return { error: invalidFile };
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));

  const actual = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  if (actual !== expected) return { error: invalidFile };
  return { file: { name, blob: new Blob([data], { type: "application/zip" }) } };
}

// Executed only by the short-lived guest worker, never through window.fetch.
export async function fetchPack(code: string): Promise<Result> {
  if (!self.isSecureContext || !pairingAllowed(new URL(location.href)).ok || !self.crypto?.subtle?.digest ||
      typeof ReadableStream === "undefined" || typeof fetch !== "function" || normalizeCode(code) !== code) {
    return { error: "无法在当前环境安全领取，请换用受信任的浏览器。领取码尚未使用。" };
  }
  try {
    const response = await fetch(location.origin + endpoint, {
      method: "POST", mode: "same-origin", credentials: "omit", redirect: "error", cache: "no-store",
      // WebKit serializes Origin as "null" on same-origin worker POSTs
      // with no-referrer. Send just the fixed site root back to that same
      // origin. Never send the page location, code or worker file name.
      referrer: location.origin + "/", referrerPolicy: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "application/zip" },
      body: JSON.stringify({ code }),
    });
    return await verify(response);
  } catch {
    return { error: uncertain };
  }
}
