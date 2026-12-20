/**
 * URL / DNS / download policy shared by all source providers.
 *
 * Rules (see docs/SOURCES_LICENSES.md §4.2):
 *  - HTTPS only, no credentials in URL, no non-443 port, no IP literals.
 *  - Exact host allowlist from the source catalog.
 *  - Resolve DNS, require every address to be public, then PIN the connection
 *    to one validated address (custom lookup). This closes the usual
 *    check-then-connect DNS-rebinding gap for our own requests.
 *  - Manual redirects, max 5 hops, no https->http downgrade; every hop is
 *    re-resolved, re-validated and re-pinned.
 *  - Hard byte limits + timeout; hash/size verified before returning.
 */

import { createHash, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { SOURCE_CATALOG, USER_AGENT } from "./catalog.mjs";

export const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_REDIRECTS = 5;

export class SourcePolicyError extends Error {
  constructor(code, message, detail = undefined) {
    super(message);
    this.name = "SourcePolicyError";
    this.code = code;
    this.detail = detail;
  }
}

function ipv4Public(ip) {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = p;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && p[2] === 100) return false;
  if (a === 203 && b === 0 && p[2] === 113) return false;
  if (a >= 224) return false;
  return true;
}

function ipv6Public(ip) {
  const s = ip.toLowerCase().split("%")[0];
  if (s === "::" || s === "::1") return false;
  if (s.startsWith("fc") || s.startsWith("fd")) return false;
  if (/^fe[89ab]/.test(s)) return false;
  if (s.startsWith("ff")) return false;
  if (s.startsWith("2001:db8:")) return false;
  if (s.startsWith("2001:0:")) return false;
  const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return ipv4Public(mapped[1]);
  return true;
}

export function isPublicAddress(ip) {
  const v = isIP(ip);
  if (v === 4) return ipv4Public(ip);
  if (v === 6) return ipv6Public(ip);
  return false;
}

/** Validate scheme/host/port/credentials against an exact allowlist. */
export function validateUrl(rawUrl, allowedHosts) {
  const problems = [];
  let u;
  try {
    u = new URL(rawUrl);
  } catch (e) {
    return { ok: false, url: null, host: null, problems: [`malformed URL: ${e.message}`] };
  }
  if (u.protocol !== "https:") problems.push("scheme must be https");
  if (u.username || u.password) problems.push("credentials in URL are forbidden");
  if (u.port && u.port !== "443") problems.push(`non-443 port forbidden: ${u.port}`);
  const host = (u.hostname || "").replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  if (!host) problems.push("missing hostname");
  else if (isIP(host)) problems.push("IP literal hostname forbidden");
  else if (!new Set(allowedHosts).has(host)) problems.push(`host not allowlisted: ${host}`);
  return { ok: problems.length === 0, url: u, host, problems };
}

// Keep enough information to distinguish a transient socket failure from a
// certificate rejection without putting the original exception in public DTOs.
const transientFailures = new WeakSet();
// Preserve just the fact of a certificate rejection for local diagnostics.
// Public errors, details and the retry policy keep their existing contract.
const certificateFailures = new WeakSet();
export function isCertificateFailure(error) { return certificateFailures.has(error); }

const transientCodes = new Set([
  "ECONNRESET", "ECONNABORTED", "EPIPE", "ETIMEDOUT", "ETIMEOUT", "EAI_AGAIN",
  "EHOSTUNREACH", "ENETUNREACH", "ECONNREFUSED", "ERR_STREAM_PREMATURE_CLOSE",
  "ERR_TLS_HANDSHAKE_TIMEOUT", "TIMEOUT",
]);

// Propagate only a coarse cause through sanitization. Keep it separate from
// retry eligibility: a sanitized final failure must not acquire a new budget.
const transportReasons = new WeakMap();
export function metadataTransportReason(error) { return transportReasons.get(error); }
function rememberTransport(error, cause) {
  const known = metadataTransportReason(cause);
  if (known) transportReasons.set(error, known);
  else if (transientCodes.has(cause?.code)) {
    const timeout = ["TIMEOUT", "ETIMEDOUT", "ETIMEOUT", "ERR_TLS_HANDSHAKE_TIMEOUT"].includes(cause.code);
    transportReasons.set(error, timeout ? "timeout" : "network");
  }
}

function transportFailure(code, cause) {
  const error = new SourcePolicyError(code, code === "DNS_FAILED" ? "DNS resolution failed" : "HTTPS request failed");
  if (transientCodes.has(cause?.code)) transientFailures.add(error);
  rememberTransport(error, cause);
  if (code === "NETWORK_ERROR" && [
    "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "CERT_REVOKED", "ERR_TLS_CERT_ALTNAME_INVALID",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
    "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "CERT_UNTRUSTED", "CERT_REJECTED",
  ].includes(cause?.code)) certificateFailures.add(error);
  return error;
}

/** Resolve a host and require every address to be public. Returns the list. */
export async function resolvePublicAddresses(host, resolver = dnsLookup) {
  let addresses;
  try {
    addresses = await resolver(host, { all: true, verbatim: true });
  } catch (e) {
    throw transportFailure("DNS_FAILED", e);
  }
  if (!addresses || addresses.length === 0) {
    throw new SourcePolicyError("DNS_FAILED", `no addresses resolved for ${host}`);
  }
  for (const a of addresses) {
    if (!isPublicAddress(a.address)) {
      throw new SourcePolicyError(
        "PRIVATE_ADDRESS",
        `${host} resolves to non-public address ${a.address}`,
        { address: a.address }
      );
    }
  }
  return addresses;
}

/** Back-compat alias used by earlier tests/docs. */
export const assertPublicHost = resolvePublicAddresses;

function pickAddress(addresses) {
  // Prefer IPv4 for compatibility; both are public at this point.
  const v4 = addresses.find((a) => a.family === 4 || isIP(a.address) === 4);
  return v4 || addresses[0];
}

export function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name);
  return headers[name] ?? headers[name.toLowerCase()] ?? null;
}

export function retryAfter(headers, stream) {
  const raw = headerValue(headers, 'retry-after');
  if (raw == null) return 0;
  // Fail closed on malformed or combined headers. Date.parse alone treats
  // strings such as "1, 30" as old calendar dates, defeating the cooldown.
  // IncomingMessage.headers can silently discard duplicate Retry-After lines.
  if (typeof raw !== 'string' || raw.length > 64 || stream?.headersDistinct?.['retry-after']?.length > 1) return Infinity;
  const value = raw.trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  if (!Number.isFinite(date) || new Date(date).toUTCString() !== value) return Infinity;
  return Math.max(0, date - Date.now());
}

// Normalize caller cancellation at the source boundary, including native
// AbortError, custom reasons and socket errors raised by destroying a stream.
function abortError(signal) {
  if (signal.reason?.name === "TimeoutError" || signal.reason?.code === "TIMEOUT") {
    return new SourcePolicyError("TIMEOUT", "request timed out");
  }
  return new SourcePolicyError("CANCELED", "request aborted");
}

export function throwIfSourceAborted(signal) {
  if (signal?.aborted) throw abortError(signal);
}

function createTimeout(signal, timeoutMs, keepAlive = false) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new SourcePolicyError("TIMEOUT", `request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  if (!keepAlive) timer.unref?.();
  const onAbort = () => controller.abort(abortError(signal));
  if (signal) {
    if (signal.aborted) controller.abort(abortError(signal));
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    clearDeadline() { clearTimeout(timer); },
    dispose() {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    },
  };
}

/**
 * Perform one HTTPS request with the resolved address pinned via `lookup`.
 * Returns { status, headers, stream }. The stream must be consumed or resumed.
 */
export async function pinnedHttpsRequest(rawUrl, {
  allowedHosts,
  headers = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal = undefined,
  resolver = dnsLookup,
  userAgent = USER_AGENT,
  method = "GET",
  body = undefined,
  streamingBody = false,
  connectionPool,
} = {}) {
  if (!allowedHosts || allowedHosts.length === 0) {
    throw new SourcePolicyError("NO_ALLOWLIST", "allowedHosts is required");
  }
  const v = validateUrl(rawUrl, allowedHosts);
  if (!v.ok) throw new SourcePolicyError("URL_NOT_ALLOWED", v.problems.join("; "));
  const addresses = await resolvePublicAddresses(v.host, resolver);
  let chosen = pickAddress(addresses);
  let agent = false;
  if (connectionPool) {
    throwIfSourceAborted(signal);
    // DNS often rotates an unchanged set of answers. An idle peer is only
    // a hint within this fresh, fully checked set and the preferred family.
    const idle = addresses.length > 1 && connectionPool.idleAddress?.(v.host);
    if (idle && isIP(idle) === isIP(chosen.address)) {
      chosen = addresses.find(a => a.address === idle) ?? chosen;
    }
    agent = connectionPool.agentFor(v.url, chosen.address, method, headers, body, userAgent);
  }
  const family = isIP(chosen.address);
  // The idle transfer center shares this policy module. Load Node's HTTPS
  // stack synchronously only when a validated request needs it.
  const https = process.getBuiltinModule("node:https");
  const { signal: combined, dispose, clearDeadline } = createTimeout(signal, timeoutMs);
  if (combined.aborted) {
    dispose();
    throw combined.reason;
  }
  return await new Promise((resolve, reject) => {
    const req = https.request(
      {
        protocol: "https:",
        hostname: v.host,
        port: 443,
        path: `${v.url.pathname}${v.url.search}`,
        method,
        agent,
        servername: v.host,
        timeout: timeoutMs,
        headers: {
          "user-agent": userAgent,
          "accept-encoding": "identity",
          host: v.host,
          ...headers,
        },
        lookup(hostname, options, callback) {
          if (options && options.all) {
            callback(null, [{ address: chosen.address, family }]);
          } else {
            callback(null, chosen.address, family);
          }
        },
      },
      (res) => {
        // For large verified downloads only, the consumer starts a renewable
        // inactivity timer on the final body. Keep redirect and header limits.
        if (streamingBody && (res.statusCode === 200 || res.statusCode === 206)) {
          clearDeadline();
          req.setTimeout(0);
        }
        resolve({ status: res.statusCode, headers: res.headers, stream: res, url: rawUrl });
      }
    );
    const onAbort = () => {
      req.destroy(combined.reason instanceof Error
        ? combined.reason
        : new SourcePolicyError("CANCELED", "request aborted"));
    };
    combined.addEventListener("abort", onAbort, { once: true });
    req.on("close", () => {
      combined.removeEventListener("abort", onAbort);
      dispose();
    });
    req.on("timeout", () => {
      req.destroy(new SourcePolicyError("TIMEOUT", `request timed out after ${timeoutMs}ms`));
    });
    req.on("error", (err) => {
      dispose();
      reject(err instanceof SourcePolicyError
        ? err
        : transportFailure("NETWORK_ERROR", err));
    });
    req.end(body);
  });
}

/**
 * GET with manual redirect validation and DNS pinning per hop.
 * `requestImpl` is injectable for tests only.
 */
export async function safeGet(rawUrl, {
  allowedHosts,
  headers = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRedirects = MAX_REDIRECTS,
  streamingBody = false,
  signal = undefined,
  resolver = dnsLookup,
  requestImpl = pinnedHttpsRequest,
  userAgent = USER_AGENT,
  metadataAddresses,
} = {}) {
  if (!allowedHosts || !allowedHosts.length) {
    throw new SourcePolicyError("NO_ALLOWLIST", "allowedHosts is required");
  }
  const chain = [];
  let current = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    throwIfSourceAborted(signal);
    const v = validateUrl(current, allowedHosts);
    if (!v.ok) {
      throw new SourcePolicyError("URL_NOT_ALLOWED", v.problems.join("; "), {
        url: current, problems: v.problems,
      });
    }
    let res;
    try {
      const addresses = await resolvePublicAddresses(v.host, resolver);
      throwIfSourceAborted(signal);
      const pinned = metadataAddresses ? metadataResolver(v.host, addresses, metadataAddresses, hop)
        : hopResolver(v.host, addresses);
      chain.push(current);
      res = await requestImpl(current, {
        allowedHosts, headers, timeoutMs, signal, resolver: pinned, userAgent, streamingBody,
      });
    } catch (error) {
      throwIfSourceAborted(signal);
      throw error;
    }
    if (signal?.aborted) {
      res.stream?.destroy?.();
      throw abortError(signal);
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = headerValue(res.headers, "location");
      if (metadataAddresses) res.stream?.destroy?.();
      else res.stream?.resume?.();
      if (!loc) throw new SourcePolicyError("REDIRECT_BLOCKED", "redirect without Location");
      if (hop >= maxRedirects) {
        throw new SourcePolicyError("REDIRECT_BLOCKED", "too many redirects", { chain });
      }
      let nextUrl;
      try {
        nextUrl = new URL(loc, current).toString();
      } catch (e) {
        throw new SourcePolicyError("REDIRECT_BLOCKED", `invalid redirect: ${e.message}`);
      }
      const nv = validateUrl(nextUrl, allowedHosts);
      if (!nv.ok) {
        throw new SourcePolicyError("REDIRECT_BLOCKED", nv.problems.join("; "), {
          from: current, to: nextUrl, problems: nv.problems,
        });
      }
      if (nv.url.protocol !== "https:") {
        throw new SourcePolicyError("REDIRECT_BLOCKED", "redirect downgrade to http");
      }
      current = nextUrl;
      continue;
    }
    return { status: res.status, headers: res.headers, stream: res.stream, finalUrl: current, chain };
  }
  throw new SourcePolicyError("REDIRECT_BLOCKED", "too many redirects", { chain });
}

async function readStreamCapped(stream, headers, maxBytes) {
  const declared = headerValue(headers, "content-length");
  if (declared !== null && declared !== undefined) {
    const n = Number(declared);
    if (Number.isFinite(n) && n > maxBytes) {
      stream.destroy?.();
      throw new SourcePolicyError("RESPONSE_TOO_LARGE", `content-length ${n} > ${maxBytes}`);
    }
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > maxBytes) {
      stream.destroy?.();
      throw new SourcePolicyError("RESPONSE_TOO_LARGE", `body exceeds ${maxBytes}`);
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, total);
}

// Cancellation is visible immediately. A queued source operation must also
// keep its worker and retry barrier until the transport has released the
// cancelled reads. Never let a non-cooperative transport extend its deadline.
const draining = new WeakMap();

function trackInterruptedRead(owner, pending, expiresAt) {
  const reads = draining.get(owner);
  if (!reads) return;
  reads.set(pending, expiresAt);
  const remove = () => reads.delete(pending);
  pending.then(remove, remove);
}

export async function withMetadataCleanup(signal, run) {
  // Older operation adapters can omit cancellation altogether. If nested,
  // the outer scope already owns the transport cleanup.
  if (!signal || draining.has(signal)) return run();
  const reads = new Map();
  draining.set(signal, reads);
  try {
    return await run();
  } finally {
    draining.delete(signal);
    if (signal.aborted && reads.size) {
      const left = Math.ceil(Math.max(...reads.values()) - performance.now());
      if (left > 0) {
        let timer;
        const timeout = new Promise(resolve => { timer = setTimeout(resolve, left); });
        try { await Promise.race([Promise.allSettled(reads.keys()), timeout]); }
        finally { clearTimeout(timer); }
      }
    }
  }
}

// The whole GET (including redirects and retries) shares the original 30 s
// default. Four seconds per attempt was too short for healthy, slow releases
// with a second HTTPS handshake. Preserve short budgets supplied by callers.
const METADATA_MAX_MS = DEFAULT_TIMEOUT_MS;
const METADATA_DELAYS = [150, 350];

function officialMetadataHosts(hosts) {
  return Array.isArray(hosts) && hosts.length > 0 && Object.values(SOURCE_CATALOG).some(
    source => source.status !== "disabled" && hosts.every(host => source.hosts.includes(host))
  );
}

// Keep a snapshot just for this request. The HTTPS transport still validates
// every address and pins the socket; it needn't ask the system resolver twice.
// A redirect, retry or new range always goes through a fresh lookup.
function hopResolver(host, addresses) {
  const records = addresses.map(({ address }) => ({ address, family: isIP(address) }));
  return async hostname => {
    if (hostname !== host) throw new SourcePolicyError("URL_NOT_ALLOWED");
    return records;
  };
}

// Revalidate the complete DNS answer on each hop. Then pin the selected public
// IP without a second system lookup. Separate histories for each hop also work
// when a redirect goes back to the same hostname.
function metadataResolver(host, addresses, history, hop) {
  const key = hop + ":" + host;
  const seen = history.get(key) ?? new Set();
  const candidates = addresses.map(({ address }) => {
    const family = isIP(address);
    if (family === 6) {
      // Canonicalize before comparing IPv6 answers. Do not turn a mapped
      // private IPv4, a zone address or a reserved prefix into a fallback.
      if (address.includes("%")) throw new SourcePolicyError("PRIVATE_ADDRESS");
      address = new URL("https://[" + address + "]/").hostname.slice(1, -1);
      if (!/^[23][\da-f]{3}:/.test(address) || /^(2002:|2001::)/.test(address) || !isPublicAddress(address)) {
        throw new SourcePolicyError("PRIVATE_ADDRESS");
      }
    }
    return { address, family };
  });
  const unused = candidates.filter(a => !seen.has(a.address));
  const last = [...seen].at(-1);
  const others = candidates.filter(a => a.address !== last);
  const selected = pickAddress(unused.length ? unused : others.length ? others : candidates);
  seen.delete(selected.address);
  seen.add(selected.address);
  history.set(key, seen);
  return hopResolver(host, [selected]);
}

const metadataFailures = new Set([
  "DNS_FAILED", "PRIVATE_ADDRESS", "PRIVATE_ADDRESS_BLOCKED", "NO_ALLOWLIST", "URL_NOT_ALLOWED",
  "REDIRECT_BLOCKED", "RESPONSE_TOO_LARGE", "SIZE_MISMATCH", "TIMEOUT", "CANCELED",
]);

// Only an actual response to a metadata GET can attest an upstream status.
// Keep the legacy detail shape; never carry headers or the response itself.
export class MetadataHttpError extends SourcePolicyError {
  constructor(status, headers, stream) {
    super("HTTP_ERROR", "HTTP " + status, { status });
    if (status === 429 || status === 503) {
      const wait = retryAfter(headers, stream);
      // A valid, explicit zero on 503 can stop batch admission without
      // advertising a positive cooldown. Absent or malformed headers cannot.
      if (Number.isSafeInteger(wait) && (wait > 0 || (status === 503 && headerValue(headers, 'retry-after') != null))) {
        this.retryAfterMs = wait;
      }
    }
  }
}

function metadataError(error) {
  if (error instanceof MetadataHttpError) return error;
  if (error?.code === "HTTP_ERROR" && Number.isInteger(error.detail?.status)) {
    const status = error.detail.status;
    return new SourcePolicyError("HTTP_ERROR", "HTTP " + status, { status });
  }
  const code = metadataFailures.has(error?.code) ? error.code : "NETWORK_ERROR";
  const clean = new SourcePolicyError(code, "无法读取下载源元数据。");
  if (isCertificateFailure(error)) certificateFailures.add(clean);
  if (code === "NETWORK_ERROR" || code === "DNS_FAILED") rememberTransport(clean, error);
  return clean;
}

// The abort race also bounds DNS resolution and transports that ignore signal.
// safeGet checks the same signal after each await, so a late DNS answer cannot
// start another connection. The body shares the original wall-clock budget.
async function metadataAttempt(url, options, maxBytes, headerMs, owner, expiresAt) {
  const deadline = createTimeout(options.signal, headerMs, true);
  const signal = deadline.signal;
  let stream;
  let interrupt;
  const aborted = new Promise((_, reject) => {
    interrupt = () => {
      reject(abortError(signal));
      stream?.destroy?.();
    };
    signal.addEventListener("abort", interrupt, { once: true });
  });
  async function read() {
    const response = await safeGet(url, { ...options, signal });
    stream = response.stream;
    deadline.clearDeadline();
    throwIfSourceAborted(signal);
    const { status, headers, finalUrl, chain } = response;
    if (status !== 200) {
      if (!Number.isInteger(status) || status < 100 || status > 599) throw new SourcePolicyError("NETWORK_ERROR");
      throw new MetadataHttpError(status, headers, stream);
    }
    const buf = await readStreamCapped(stream, headers, maxBytes);
    throwIfSourceAborted(signal);
    const declared = headerValue(headers, "content-length");
    if (declared != null && Number(declared) !== buf.length) throw new SourcePolicyError("SIZE_MISMATCH");
    return { buf, finalUrl, chain };
  }
  const reading = read();
  try {
    return await Promise.race([reading, aborted]);
  } finally {
    if (signal.aborted) trackInterruptedRead(owner, reading, expiresAt);
    signal.removeEventListener("abort", interrupt);
    deadline.dispose();
    stream?.destroy?.();
  }
}

export async function metadataGet(url, {
  allowedHosts, maxBytes, timeoutMs = DEFAULT_TIMEOUT_MS, headers = {}, signal, resolver, requestImpl,
  retryMetadata = true, method = "GET", body,
}) {
  throwIfSourceAborted(signal);
  if (method !== "GET" || body !== undefined || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new SourcePolicyError("BAD_ARGUMENT", "expected a GET with a positive timeout");
  }
  const official = retryMetadata && officialMetadataHosts(allowedHosts);
  const limit = official ? Math.min(timeoutMs, METADATA_MAX_MS) : timeoutMs;
  const metadataAddresses = official ? new Map() : undefined;
  const end = performance.now() + limit;
  const deadline = createTimeout(signal, limit, true);
  try {
    for (let attempt = 0; ; attempt++) {
      throwIfSourceAborted(deadline.signal);
      const remaining = Math.ceil(end - performance.now());
      if (remaining < 1) throw new SourcePolicyError("TIMEOUT", "request timed out");
      const wait = official ? METADATA_DELAYS[attempt] : undefined;
      const headerMs = wait === undefined ? remaining : Math.min(remaining, Math.max(4000, Math.floor(limit / 4)));
      try {
        return await metadataAttempt(url, {
          allowedHosts, headers, signal: deadline.signal, resolver, requestImpl, metadataAddresses, timeoutMs: remaining,
        }, maxBytes, headerMs, signal, end);
      } catch (error) {
        throwIfSourceAborted(deadline.signal);
        // No retry for HTTP responses (including 429/503), policy, parsing,
        // trust or integrity failures. Never infer transience from error text.
        const transient = transientFailures.has(error) || transientCodes.has(error?.code);
        if (!transient || wait === undefined || performance.now() + wait >= end) throw metadataError(error);
        try { await delay(wait, undefined, { signal: deadline.signal }); }
        catch { throw abortError(deadline.signal); }
      }
    }
  } finally { deadline.dispose(); }
}

export async function fetchJson(rawUrl, { maxBytes = 8 * 1024 * 1024, ...options } = {}) {
  const { buf, finalUrl, chain } = await metadataGet(rawUrl, { ...options, maxBytes });
  let json;
  try { json = JSON.parse(buf.toString("utf8")); }
  catch { throw new SourcePolicyError("BAD_JSON", "下载源返回的 JSON 无效。"); }
  return { json, finalUrl, chain };
}

export async function fetchText(rawUrl, { maxBytes = 64 * 1024, ...options } = {}) {
  const { buf, finalUrl, chain } = await metadataGet(rawUrl, { ...options, maxBytes });
  return { text: buf.toString("utf8").trim(), finalUrl, chain };
}

// Rehash exactly the verified prefix. A short read can be retried, but EOF
// before the boundary or a changing file invalidates this resume attempt.
export async function hashPrefix(fh, before, digests, signal, verification) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  while (position < before.size) {
    throwIfSourceAborted(signal);
    const length = Math.min(buffer.length, before.size - position);
    const { bytesRead } = await fh.read(buffer, 0, length, position);
    throwIfSourceAborted(signal);
    if (!bytesRead) throw new SourcePolicyError("PARTIAL_INVALID", "download prefix truncated");
    const chunk = bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead);
    for (const digest of digests) digest.update(chunk);
    position += bytesRead;
    // Only count bytes consumed by every digest. No network progress events.
    if (verification) verification.checkedBytes = position;
  }
  const after = await fh.stat();
  throwIfSourceAborted(signal);
  if (after.size !== before.size || after.nlink !== 1 ||
      after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
    throw new SourcePolicyError("PARTIAL_INVALID", "download prefix changed");
  }
}

// Check each network chunk before pacing it. Limit consumption at the stream
// boundary so socket backpressure bounds buffering. A local wait must not
// look like a network stall, even when one chunk takes minutes to deliver.
export async function* fileBody(stream, { signal, idleTimeoutMs, deadline, take, maxBytes, size, start = 0, earlyResume, onReceived, onUnspent, onBody }) {
  let timer;
  let stalled = false;
  let received = start;
  const recoveryMs = 12_000;
  // Only a pinned, range-capable first attempt can opt in. A connection
  // that was already slow gets the original minute, as do all retries.
  let quick = idleTimeoutMs === 60_000 && deadline === undefined &&
    Number.isSafeInteger(size) && typeof earlyResume === "function";
  let since;
  let timerMs;
  let waiting = false;
  function expire() {
    // An idle timeout measures waiting for the peer, never disk or quota.
    if (idleTimeoutMs !== undefined && !waiting) return;
    if (quick && timerMs === recoveryMs && (!earlyResume() || stream.readableLength > 0)) {
      // A cap may have appeared since the last chunk. Honour the remainder
      // now, then restore a full minute after any new progress.
      quick = false;
      timerMs = Math.max(1, idleTimeoutMs - (performance.now() - since));
      timer = setTimeout(expire, timerMs);
      return;
    }
    stalled = true;
    stream.destroy?.();
  }
  function arm() {
    waiting = true;
    if (quick) since = performance.now();
    const accelerate = quick && received - start >= 64 * 1024 && received < size && earlyResume();
    const duration = accelerate ? recoveryMs : idleTimeoutMs;
    if (timer && timerMs === duration) {
      if (idleTimeoutMs !== undefined) timer.refresh();
      return;
    }
    clearTimeout(timer);
    timerMs = duration;
    const remaining = deadline === undefined ? timerMs : deadline - performance.now();
    if (remaining === undefined) return;
    if (remaining <= 0) throw new SourcePolicyError("TIMEOUT", "download timed out");
    timer = setTimeout(expire, remaining);
  }
  const closeBody = onBody?.(signal);
  try {
    arm();
    for await (const chunk of stream) {
      throwIfSourceAborted(signal);
      if (!chunk.length) continue;
      waiting = false;
      if (quick && performance.now() - since >= 3_000) quick = false;
      // Count a file response chunk exactly once, before pacing splits it.
      // A later rewind, discarded overlap or failed checksum still cost bytes.
      onReceived?.(chunk.length);
      received += chunk.length;
      if (received > maxBytes) throw new SourcePolicyError("RESPONSE_TOO_LARGE", "body exceeds limit");
      if (received > size) throw new SourcePolicyError("SIZE_MISMATCH", "body exceeds expected length");
      let offset = 0;
      while (offset < chunk.length) {
        const available = chunk.length - offset;
        let count = take ? take(available, signal) : available;
        if (typeof count !== "number") {
          clearTimeout(timer);
          timer = undefined;
          const waitStarted = performance.now();
          try { count = await count; }
          catch (error) {
            // The body was counted, but an interrupted bandwidth request
            // never acquired this slice. Its range owner may still need it.
            if (signal?.aborted && error === signal.reason) onUnspent?.(chunk, offset);
            throw error;
          }
          if (deadline !== undefined) deadline += performance.now() - waitStarted;
          throwIfSourceAborted(signal);
        }
        yield count === chunk.length ? chunk : chunk.subarray(offset, offset + count);
        offset += count;
      }
      arm();
    }
  } finally {
    clearTimeout(timer);
    closeBody?.();
    if (stalled) throw new SourcePolicyError("TIMEOUT", "download stalled");
  }
}

/**
 * Download to a temp file with streaming hashes, enforce size, verify expected
 * hashes, then atomically rename to `dest`. Never executes the file.
 */
export async function downloadVerified(rawUrl, {
  dest,
  allowedHosts,
  hashes = {},
  size = undefined,
  maxBytes = DEFAULT_MAX_BYTES,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal = undefined,
  mode = 0o644,
  resolver,
  requestImpl,
  onProgress = undefined,
  onReceived = undefined,
  onBody = undefined,
  userAgent = USER_AGENT,
  idleTimeoutMs = undefined,
  take = undefined,
  onVerifying = undefined,
  earlyResume = undefined,
  partialPath = undefined,
  keepPartial = false,
  resumeFrom = null,
  headers = {},
} = {}) {
  if (!dest) throw new SourcePolicyError("BAD_ARGUMENT", "dest is required");
  if (idleTimeoutMs !== undefined && (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 1 || idleTimeoutMs > 2147483647)) {
    throw new SourcePolicyError("BAD_ARGUMENT", "invalid idleTimeoutMs");
  }
  throwIfSourceAborted(signal);
  const expected = {};
  for (const algo of ["sha256", "sha512", "sha1", "md5"]) {
    if (hashes[algo]) expected[algo] = String(hashes[algo]).toLowerCase();
  }
  if (size !== undefined) expected.size = Number(size);

  await mkdir(dirname(dest), { recursive: true });
  const tmp = partialPath || join(dirname(dest), `.partial-${randomUUID()}`);
  let start = 0;
  if (resumeFrom?.path === tmp) {
    const st = await lstat(tmp).catch(() => null);
    if (st?.isFile() && st.nlink === 1 && Number(resumeFrom.bytes ?? st.size) === st.size) {
      start = st.size;
    }
  }
  const requestHeaders = { ...headers };
  if (start > 0) requestHeaders.range = `bytes=${start}-`;
  // A managed single-stream GET may acquire a cap mid-response. Keep its
  // original total network budget when no renewable idle policy was requested.
  const deadline = take && idleTimeoutMs === undefined ? performance.now() + timeoutMs : undefined;
  onReceived?.(0);
  const response = await safeGet(rawUrl, {
    allowedHosts, timeoutMs, signal, resolver, requestImpl, userAgent,
    headers: requestHeaders, streamingBody: idleTimeoutMs !== undefined || deadline !== undefined,
  });
  const { status, headers: responseHeaders, stream, finalUrl, chain } = response;
  let append = start > 0;
  if (append && status === 200) {
    // Server ignored Range: restart from byte 0 and truncate the partial.
    append = false;
    start = 0;
  } else if (append && status !== 206) {
    stream?.destroy?.();
    throw new SourcePolicyError("HTTP_ERROR", `HTTP ${status} for ${finalUrl}`, { status, wait: retryAfter(responseHeaders, stream) });
  } else if (!append && status !== 200) {
    stream?.destroy?.();
    throw new SourcePolicyError("HTTP_ERROR", `HTTP ${status} for ${finalUrl}`, { status, wait: retryAfter(responseHeaders, stream) });
  }
  if (append) {
    const cr = headerValue(responseHeaders, "content-range");
    const m = cr && /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(cr));
    if (!m || !Number.isSafeInteger(Number(m[3])) || Number(m[1]) !== start || Number(m[2]) < start || Number(m[2]) + 1 !== Number(m[3])
        || (expected.size !== undefined && Number(m[3]) !== expected.size)) {
      stream?.destroy?.();
      throw new SourcePolicyError("RANGE_INVALID", `invalid Content-Range: ${cr}`);
    }
    if (Number(m[3]) > maxBytes) {
      stream?.destroy?.();
      throw new SourcePolicyError("RESPONSE_TOO_LARGE", "range exceeds the download limit");
    }
    expected.size ??= Number(m[3]);
  }
  const declared = headerValue(responseHeaders, "content-length");
  if (declared !== null && declared !== undefined) {
    const n = Number(declared);
    if (Number.isFinite(n)) {
      if (start + n > maxBytes) {
        stream?.destroy?.();
        throw new SourcePolicyError("RESPONSE_TOO_LARGE", `content-length ${start + n} > ${maxBytes}`);
      }
      if (expected.size !== undefined && start + n !== expected.size) {
        stream?.destroy?.();
        throw new SourcePolicyError("SIZE_MISMATCH", `content-length ${n} != expected ${expected.size}`);
      }
    }
  }

  const digests = {
    sha256: createHash("sha256"),
    sha512: createHash("sha512"),
    sha1: createHash("sha1"),
    md5: createHash("md5"),
  };
  let bytes = start;
  let fh;
  const interrupt = () => stream.destroy?.();
  try {
    signal?.addEventListener("abort", interrupt, { once: true });
    throwIfSourceAborted(signal);
    // Validate before truncating even when the server ignored Range. Rehash and
    // append on one descriptor so reopening a replaced path cannot mix files.
    const flags = append ? fsConstants.O_RDWR | fsConstants.O_APPEND : fsConstants.O_WRONLY | fsConstants.O_CREAT;
    fh = await open(tmp, flags | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK, 0o600);
    const partial = await fh.stat();
    if (!partial.isFile() || partial.nlink !== 1 || (append && partial.size !== start)) {
      throw new SourcePolicyError("PARTIAL_INVALID", "invalid download prefix");
    }
    if (append) {
      await hashPrefix(fh, partial, Object.values(digests), signal);
    } else {
      await fh.truncate(0);
    }
    const ranges = append || String(headerValue(responseHeaders, "accept-ranges")).trim().toLowerCase() === "bytes";
    for await (const chunk of fileBody(stream, { signal, idleTimeoutMs, deadline, take, maxBytes, onReceived, onBody,
      size: expected.size, start, earlyResume: ranges ? earlyResume : undefined })) {
      bytes += chunk.length;
      for (const d of Object.values(digests)) d.update(chunk);
      await fh.writeFile(chunk);
      if (onProgress) onProgress(bytes, expected.size);
    }
    throwIfSourceAborted(signal);
    if (expected.size !== undefined && bytes !== expected.size) {
      throw new SourcePolicyError("SIZE_MISMATCH", `size ${bytes} != expected ${expected.size}`);
    }
    onVerifying?.();
    const observed = {};
    for (const [algo, d] of Object.entries(digests)) observed[algo] = d.digest("hex");
    for (const [algo, want] of Object.entries(expected)) {
      if (algo === "size") continue;
      if (observed[algo] !== want) {
        throw new SourcePolicyError("HASH_MISMATCH", `${algo} ${observed[algo]} != ${want}`, {
          expected: want, observed: observed[algo], url: finalUrl,
        });
      }
    }
    if (append && (await fh.stat()).size !== bytes) {
      throw new SourcePolicyError("PARTIAL_INVALID", "resumed file size changed");
    }
    await fh.chmod(mode);
    await fh.sync();
    await fh.close();
    fh = undefined;
    throwIfSourceAborted(signal);
    await rename(tmp, dest);
    return {
      ok: true, url: rawUrl, finalUrl, chain, dest, size: bytes, hashes: observed,
      resumedFrom: start, verifiedAt: new Date().toISOString(),
    };
  } catch (error) {
    const e = signal?.aborted ? abortError(signal) : error;
    interrupt();
    if (fh) await fh.close().catch(() => {});
    if (keepPartial && bytes > 0 && !signal?.aborted) {
      e.partialPath = tmp;
      e.partialBytes = bytes;
    } else {
      await rm(tmp, { force: true }).catch(() => {});
    }
    throw e;
  } finally {
    signal?.removeEventListener("abort", interrupt);
  }
}
