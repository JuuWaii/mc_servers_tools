import { lookup } from "node:dns/promises";
import { BlockList } from "node:net";
import { isPublicAddress, pinnedHttpsRequest, validateUrl } from "../sources/http.mjs";

export const DEEPSEEK_FLASH_LOW = Object.freeze({
  kind: "deepseek-flash-low", baseURL: "https://api.deepseek.com", model: "deepseek-flash", reasoningEffort: "low",
});

const MAX_RESPONSE_BYTES = 512 * 1024;
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const DNS_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const GLOBAL_IPV6 = new BlockList();
GLOBAL_IPV6.addSubnet("2000::", 3, "ipv6");
const SPECIAL_IPV6 = new BlockList();
SPECIAL_IPV6.addSubnet("2001::", 23, "ipv6");
SPECIAL_IPV6.addSubnet("2002::", 16, "ipv6");
SPECIAL_IPV6.addSubnet("3fff::", 20, "ipv6");

export function managedBaseURL(raw, kind) {
  if (kind === DEEPSEEK_FLASH_LOW.kind) {
    return raw === DEEPSEEK_FLASH_LOW.baseURL || raw === DEEPSEEK_FLASH_LOW.baseURL + "/"
      ? DEEPSEEK_FLASH_LOW.baseURL : null;
  }
  if (typeof raw !== "string" || raw.length > 256 || /[\u0000-\u0020\u007f?#%@\\]/u.test(raw) ||
      raw.split("/").includes("..")) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.username || url.password || !/^\/[A-Za-z0-9._/-]*$/.test(url.pathname) ||
      url.pathname.includes("//") || /\/chat\/completions\/?$/.test(url.pathname)) return null;
  if (kind === "ollama") {
    if (url.protocol !== "http:" || !LOCAL_HOSTS.has(url.hostname)) return null;
    // Never resolve a user-provided alias before putting the key on the wire.
    if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  } else if (kind !== "openai-compatible" || !DNS_NAME.test(url.hostname) ||
      url.hostname.endsWith(".localhost") || url.hostname.endsWith(".local") ||
      !validateUrl(url.href, [url.hostname]).ok) {
    return null;
  }
  return url.href.replace(/\/+$/, "");
}

async function readResponse(stream, status) {
  if (status < 200 || status >= 300) {
    if (stream?.destroy) stream.destroy();
    else await stream?.cancel();
    return new Response(null, { status: status >= 200 && status <= 599 ? status : 502 });
  }
  if (!stream) return new Response(null, { status });
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > MAX_RESPONSE_BYTES) throw new Error("AI_RESPONSE_TOO_LARGE");
    chunks.push(chunk);
  }
  return new Response(Buffer.concat(chunks), { status, headers: { "content-type": "application/json" } });
}

async function abortable(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  let onAbort;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    })]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export function managedAiFetch(baseURL, kind, { fetchImpl = globalThis.fetch, resolveHost = lookup, requestImpl = pinnedHttpsRequest } = {}) {
  const endpoint = `${baseURL}/chat/completions`;
  const host = new URL(baseURL).hostname;
  return async (url, init) => {
    if (url !== endpoint || init?.method !== "POST") throw new Error("AI_DESTINATION_BLOCKED");
    init.signal?.throwIfAborted();
    if (kind === "ollama") {
      const response = await fetchImpl(endpoint, { ...init, redirect: "error" });
      return readResponse(response.body, response.status);
    }
    const resolver = async (hostname, options) => {
      const rows = await abortable(resolveHost(hostname, options), init.signal);
      if (!Array.isArray(rows) || rows.some(({ address }) => !isPublicAddress(address) ||
        (address.includes(":") && (!GLOBAL_IPV6.check(address, "ipv6") || SPECIAL_IPV6.check(address, "ipv6"))))) {
        throw new Error("AI_ADDRESS_BLOCKED");
      }
      return rows;
    };
    const body = init.body;
    const response = await requestImpl(endpoint, {
      allowedHosts: [host], method: "POST", body, signal: init.signal, resolver,
      headers: { ...init.headers, "content-length": Buffer.byteLength(body), accept: "application/json" },
    });
    return readResponse(response.stream, response.status);
  };
}
