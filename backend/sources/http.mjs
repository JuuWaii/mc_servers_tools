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
import https from "node:https";
import { isIP } from "node:net";
import { dirname, join } from "node:path";

import { USER_AGENT } from "./catalog.mjs";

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

/** Resolve a host and require every address to be public. Returns the list. */
export async function resolvePublicAddresses(host, resolver = dnsLookup) {
  let addresses;
  try {
    addresses = await resolver(host, { all: true, verbatim: true });
  } catch (e) {
    throw new SourcePolicyError("DNS_FAILED", `DNS resolution failed for ${host}: ${e.message}`);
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

export function retryAfter(headers) {
  const raw = headerValue(headers, 'retry-after');
  if (!raw) return 0;
  const ms = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - Date.now();
  return ms > 0 ? ms : 0;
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

function createTimeout(signal, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new SourcePolicyError("TIMEOUT", `request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();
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
  const chosen = pickAddress(addresses);
  const family = isIP(chosen.address);
  let agent = false;
  if (connectionPool) {
    throwIfSourceAborted(signal);
    agent = connectionPool.agentFor(v.url, chosen.address, method, headers, body, userAgent);
  }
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
        : new SourcePolicyError("NETWORK_ERROR", err.message));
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
      await resolvePublicAddresses(v.host, resolver);
      throwIfSourceAborted(signal);
      chain.push(current);
      res = await requestImpl(current, {
        allowedHosts, headers, timeoutMs, signal, resolver, userAgent, streamingBody,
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
      res.stream?.resume?.();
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

export async function fetchJson(rawUrl, {
  allowedHosts,
  maxBytes = 8 * 1024 * 1024,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  headers = {},
  signal,
  resolver,
  requestImpl,
} = {}) {
  const { status, headers: responseHeaders, stream, finalUrl, chain } = await safeGet(rawUrl, {
    allowedHosts, headers, timeoutMs, signal, resolver, requestImpl,
  });
  if (status !== 200) {
    stream?.resume?.();
    throw new SourcePolicyError("HTTP_ERROR", `HTTP ${status} for ${finalUrl}`, { status });
  }
  const buf = await readStreamCapped(stream, responseHeaders, maxBytes);
  let json;
  try {
    json = JSON.parse(buf.toString("utf8"));
  } catch (e) {
    throw new SourcePolicyError("BAD_JSON", `invalid JSON from ${finalUrl}: ${e.message}`);
  }
  return { json, finalUrl, chain };
}

export async function fetchText(rawUrl, {
  allowedHosts,
  maxBytes = 64 * 1024,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  headers = {},
  signal,
  resolver,
  requestImpl,
} = {}) {
  const { status, headers: responseHeaders, stream, finalUrl, chain } = await safeGet(rawUrl, {
    allowedHosts, headers, timeoutMs, signal, resolver, requestImpl,
  });
  if (status !== 200) {
    stream?.resume?.();
    throw new SourcePolicyError("HTTP_ERROR", `HTTP ${status} for ${finalUrl}`, { status });
  }
  const buf = await readStreamCapped(stream, responseHeaders, maxBytes);
  return { text: buf.toString("utf8").trim(), finalUrl, chain };
}

// Rehash exactly the verified prefix. A short read can be retried, but EOF
// before the boundary or a changing file invalidates this resume attempt.
export async function hashPrefix(fh, before, digests, signal) {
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
  }
  const after = await fh.stat();
  throwIfSourceAborted(signal);
  if (after.size !== before.size || after.nlink !== 1 ||
      after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
    throw new SourcePolicyError("PARTIAL_INVALID", "download prefix changed");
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
  userAgent = USER_AGENT,
  idleTimeoutMs = undefined,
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
  const response = await safeGet(rawUrl, {
    allowedHosts, timeoutMs, signal, resolver, requestImpl, userAgent,
    headers: requestHeaders, streamingBody: idleTimeoutMs !== undefined,
  });
  const { status, headers: responseHeaders, stream, finalUrl, chain } = response;
  let append = start > 0;
  if (append && status === 200) {
    // Server ignored Range: restart from byte 0 and truncate the partial.
    append = false;
    start = 0;
  } else if (append && status !== 206) {
    stream?.destroy?.();
    throw new SourcePolicyError("HTTP_ERROR", `HTTP ${status} for ${finalUrl}`, { status, wait: retryAfter(responseHeaders) });
  } else if (!append && status !== 200) {
    stream?.destroy?.();
    throw new SourcePolicyError("HTTP_ERROR", `HTTP ${status} for ${finalUrl}`, { status, wait: retryAfter(responseHeaders) });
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
  let idleTimer;
  let idleError;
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
    if (idleTimeoutMs !== undefined) {
      idleTimer = setTimeout(() => {
        idleError = new SourcePolicyError("TIMEOUT", "download stalled");
        interrupt();
      }, idleTimeoutMs);
    }
    for await (const chunk of stream) {
      throwIfSourceAborted(signal);
      if (!chunk.length) continue;
      idleTimer?.refresh();
      bytes += chunk.length;
      if (bytes > maxBytes) throw new SourcePolicyError("RESPONSE_TOO_LARGE", `body exceeds ${maxBytes}`);
      if (expected.size !== undefined && bytes > expected.size) {
        throw new SourcePolicyError("SIZE_MISMATCH", `body exceeds expected ${expected.size}`);
      }
      for (const d of Object.values(digests)) d.update(chunk);
      await fh.writeFile(chunk);
      if (onProgress) onProgress(bytes, expected.size);
    }
    clearTimeout(idleTimer);
    if (idleError) throw idleError;
    throwIfSourceAborted(signal);
    if (expected.size !== undefined && bytes !== expected.size) {
      throw new SourcePolicyError("SIZE_MISMATCH", `size ${bytes} != expected ${expected.size}`);
    }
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
    const e = idleError ?? (signal?.aborted ? abortError(signal) : error);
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
    clearTimeout(idleTimer);
    signal?.removeEventListener("abort", interrupt);
  }
}
