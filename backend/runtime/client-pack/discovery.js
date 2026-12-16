// Explicit, one-use disclosure of unregistered mod digests. This module is
// loaded only by the local discovery route, never by export or sharing.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { ApiError, ERRORS } from '../../core/errors.js';
import { isLocalStaticAdmin, readGuestJson } from '../../auth/watch-routes.js';
import { isCertificateFailure, metadataTransportReason, pinnedHttpsRequest, retryAfter, SourcePolicyError } from '../../sources/http.mjs';
import { inventory } from './inventory.js';
import { PackIssue, publicFile } from './modrinth.js';
import { issues } from './service.js';

const ENDPOINT = 'https://api.modrinth.com/v2/version_files';
const BATCH = 40;
const MiB = 1024 * 1024;
const TTL = 5 * 60_000;
const expired = entry => Date.now() >= entry.until || performance.now() >= entry.deadline;
const id = value => typeof value === 'string' && /^[A-Za-z0-9]{8}$/.test(value);
const stale = () => ERRORS.CONFLICT('预览已失效或文件已变化，请重新预览并确认。', { code: 'CHANGED' });

// Only pass through diagnostics constructed here, never transport exceptions,
// response text or a status inferred from the local API's 502.
class DiscoveryFailure extends ApiError {}
function failure(reason, { action = 'lookup', upstreamStatus, wait } = {}) {
  const details = { source: 'modrinth', step: 'files', action, reason };
  if (upstreamStatus !== undefined) details.upstreamStatus = upstreamStatus;
  if (wait !== undefined) {
    // Never round down or advertise a shorter fallback for an impractically
    // large Retry-After. Enforcement uses the original monotonic deadline.
    const retryAfterMs = Math.ceil(wait);
    if (Number.isSafeInteger(retryAfterMs)) details.retryAfterMs = retryAfterMs;
    return new DiscoveryFailure('RATE_LIMITED', '识别请求过于频繁，请稍后重新预览。', { status: 429, details });
  }
  return new DiscoveryFailure('NETWORK', '暂时无法核对 Modrinth 公开文件，请稍后重新预览。', { status: 502, details });
}

function transportReason(error, deadline) {
  if (deadline.aborted) return 'timeout';
  if (isCertificateFailure(error)) return 'tls';
  if (error instanceof SourcePolicyError) {
    if (error.code === 'DNS_FAILED') return 'dns';
    if (error.code === 'TIMEOUT' || metadataTransportReason(error) === 'timeout') return 'timeout';
    if (['PRIVATE_ADDRESS', 'NO_ALLOWLIST', 'URL_NOT_ALLOWED'].includes(error.code)) return 'policy';
  }
  return 'network';
}

function parseRequest(text) {
  const value = JSON.parse(text);
  // None of the allowed keys or values contains a colon. Reject duplicate
  // properties, including escaped spellings that JSON.parse would collapse.
  if (!value || Object.keys(value).length !== text.split(':').length - 1) return null;
  if (value.action === 'preview' && Object.keys(value).length === 1) return value;
  if (value.action === 'lookup' && value.consent === true && typeof value.snapshot === 'string' &&
      /^[a-f0-9]{64}$/.test(value.snapshot) && Object.keys(value).length === 3) return value;
  return null;
}

async function resolve(host, options, signal) {
  // DNS is outside pinnedHttpsRequest's socket timeout. A late resolution
  // must not send a request after cancellation or hold a client-pack slot.
  signal.throwIfAborted();
  let stop;
  const cancelled = new Promise((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
  });
  try { return await Promise.race([lookup(host, options), cancelled]); }
  finally { signal.removeEventListener('abort', stop); }
}

async function readBatch(hashes, { signal, recheck, budget, coolDown }) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const body = Buffer.from(JSON.stringify({ algorithm: 'sha512', hashes }));
  let stream, rejected;
  try {
    const response = await pinnedHttpsRequest(ENDPOINT, {
      allowedHosts: ['api.modrinth.com'], method: 'POST', signal: deadline, timeoutMs: 10_000, body,
      headers: { 'content-type': 'application/json', 'content-length': body.length, accept: 'application/json' },
      resolver: async (host, options) => {
        const addresses = await resolve(host, options, deadline);
        // The shared transport validates every address and pins one of
        // them. Recheck the actual inventory after DNS, just before send.
        try { await recheck(); }
        catch (error) { rejected = error; throw error; }
        deadline.throwIfAborted();
        return addresses;
      },
    });
    stream = response.stream;
    const { headers, status } = response;
    if (status !== 200) {
      if (!Number.isInteger(status) || status < 100 || status > 599) throw failure('invalid');
      const wait = status === 429 || status === 503 ? coolDown(retryAfter(headers, stream)) : undefined;
      throw failure('http', { upstreamStatus: status, wait });
    }
    const maxBytes = Math.min(4 * MiB, budget.left);
    const declared = headers['content-length'];
    if (!/^application\/json(?:\s*;|$)/i.test(headers['content-type'] ?? '') ||
        (headers['content-encoding'] ?? 'identity') !== 'identity' ||
        maxBytes <= 0 || Number(declared) > maxBytes) throw failure('invalid');
    const chunks = [];
    let size = 0;
    for await (const chunk of stream) {
      deadline.throwIfAborted();
      size += chunk.length;
      if (size > maxBytes || chunks.length >= 8192) throw failure('invalid');
      chunks.push(chunk);
    }
    if (!stream.complete || (declared != null && Number(declared) !== size)) throw failure('invalid');
    budget.left -= size;
    let rows;
    try { rows = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))); }
    catch { throw failure('invalid'); }
    if (!rows || typeof rows !== 'object' || Array.isArray(rows) ||
        Object.keys(rows).some(hash => !hashes.includes(hash))) throw failure('invalid');
    return rows;
  } catch (error) {
    if (rejected) throw rejected;
    if (error instanceof DiscoveryFailure) throw error;
    throw failure(transportReason(error, deadline));
  } finally { stream?.destroy(); }
}

async function identify(items, options) {
  const pending = new Map(items.map(item => [item.sha512, item]));
  // Never reveal the local filename order to either side.
  const hashes = [...pending.keys()].sort();
  const matches = new Map(), ambiguous = new Set(), seen = new Set();
  const budget = { left: 16 * MiB };
  for (let i = 0; i < hashes.length; i += BATCH) {
    const batch = hashes.slice(i, i + BATCH);
    if (budget.left <= 0) throw failure('invalid');
    options.signal.throwIfAborted();
    options.authorize();
    const rows = await readBatch(batch, { ...options, budget });
    for (const [key, row] of Object.entries(rows)) {
      if (row?.status !== 'listed' || !id(row.id) || !id(row.project_id) ||
          !Array.isArray(row.files) || row.files.length > 512) continue;
      for (const file of row.files) {
        const hash = file?.hashes?.sha512;
        const item = pending.get(hash);
        if (!item) continue;
        // A second listing of the same content, including in another batch,
        // cannot establish a unique version. Never accept an unkeyed hit.
        if (hash !== key || seen.has(hash)) ambiguous.add(hash);
        seen.add(hash);
        if (hash !== key || file.size !== item.size || file.hashes.sha1 !== item.sha1 || file.file_type != null) continue;
        let source;
        try { source = publicFile(file.url); } catch { continue; }
        if (source.project === row.project_id && source.version === row.id && source.filename === file.filename) {
          matches.set(hash, row.id);
        }
      }
    }
  }
  const versions = [], used = new Set(), duplicates = new Set();
  for (const version of matches.values()) {
    if (used.has(version)) duplicates.add(version);
    used.add(version);
  }
  for (const [hash, version] of matches) {
    if (!ambiguous.has(hash) && !duplicates.has(version)) versions.push(version);
  }
  return { count: items.length, versions: versions.sort(), unmatched: items.length - versions.length };
}

export function createDiscovery({ services, config, tokenStore, withSlot, listening }) {
  const { instances } = services;
  const secret = randomBytes(32);
  const challenges = new Map();
  const recent = { preview: [], lookup: [] };
  let retryAt = 0;
  const coolDown = wait => {
    const delay = Number.isFinite(wait) ? Math.max(60_000, wait) : 60_000;
    const now = performance.now();
    const remaining = Math.max(delay, retryAt - now);
    retryAt = Math.max(retryAt, now + delay);
    return remaining;
  };
  function charge(action) {
    const now = performance.now();
    const times = recent[action];
    while (times.length && times[0] <= now - 60_000) times.shift();
    const quotaWait = times.length >= (action === 'preview' ? 24 : 4) ? times[0] - (now - 60_000) : 0;
    const wait = Math.max(quotaWait, action === 'lookup' ? retryAt - now : 0);
    if (wait > 0) throw failure('local', { action, wait });
    times.push(now);
  }

  return async (req, res, instanceId, session) => {
    const abort = new AbortController();
    const disconnect = () => abort.abort();
    let signal = abort.signal, action;
    const { sessionId, actor } = session;
    const checkIdentity = () => {
      const current = tokenStore.verify(req.headers.authorization);
      if (abort.signal.aborted || req.aborted || req.socket.destroyed || res.destroyed || !listening() ||
          services.isClosing?.() || instances !== services.instances || !current || current.sessionId !== sessionId ||
          current.actor !== actor || !isLocalStaticAdmin(req, current, tokenStore)) throw ERRORS.FORBIDDEN();
    };
    const authorize = () => {
      checkIdentity();
      if (signal.aborted) throw failure('timeout', { action });
    };
    res.once('close', disconnect);
    let monitor;
    try {
      authorize();
      if (req.rawHeaders.length > 128 || ['trailer', 'cookie', 'proxy-authorization', 'content-encoding', 'range']
        .some(key => req.headers[key] !== undefined)) throw ERRORS.BAD_REQUEST();
      const body = await readGuestJson(req, Math.min(config.limits.maxBodyBytes ?? 512, 512), parseRequest);
      action = body.action;
      authorize();
      if (req.rawTrailers?.length) throw ERRORS.BAD_REQUEST();
      const instance = instances.get(instanceId);
      if (!instance || instance.deletedAtMs != null || instance.id !== instanceId) throw ERRORS.INSTANCE_NOT_FOUND();
      const owner = createHmac('sha256', secret).update(JSON.stringify([instanceId, sessionId, actor])).digest();
      const discovery = await withSlot(instanceId, async () => {
        for (const [key, entry] of challenges) if (expired(entry)) challenges.delete(key);
        const preview = action === 'preview';
        let prior;
        if (!preview) {
          prior = challenges.get(body.snapshot);
          if (!prior || !timingSafeEqual(prior.owner, owner)) throw stale();
          // Consume before any asynchronous work. Even failed lookups require
          // a fresh local preview and explicit consent.
          challenges.delete(body.snapshot);
        }
        charge(action);
        signal = AbortSignal.any([abort.signal, AbortSignal.timeout(45_000)]);
        monitor = setInterval(() => {
          if (signal.aborted) return;
          try { authorize(); } catch { disconnect(); }
        }, 250).unref();
        const discoveryMac = createHmac('sha256', secret);
        const state = await inventory({ services, dataDir: config.dataDir, instanceId, signal, discoveryMac });
        const seal = discoveryMac.digest();
        const items = state.candidates.filter(item => item.reference === true && item.installed === true);
        const recheck = async () => {
          await state.recheck();
          authorize();
          if (prior && expired(prior)) throw stale();
          const wait = retryAt - performance.now();
          if (prior && wait > 0) throw failure('local', { wait });
        };
        await recheck();
        if (preview) {
          const snapshot = randomBytes(32).toString('hex');
          // Store no filenames, raw inventory, per-file hashes or credentials.
          if (items.length) {
            if (challenges.size >= 32) challenges.delete(challenges.keys().next().value);
            challenges.set(snapshot, { owner, seal, until: Date.now() + TTL, deadline: performance.now() + TTL });
          }
          return { count: items.length, snapshot };
        }
        if (!items.length || !timingSafeEqual(prior.seal, seal)) throw stale();
        const result = await identify(items, { signal, authorize, recheck, coolDown });
        await recheck();
        return result;
      });
      authorize();
      return discovery;
    } catch (error) {
      if (abort.signal.aborted) throw ERRORS.FORBIDDEN();
      // A response can fail between the periodic session checks.
      if (error instanceof DiscoveryFailure || signal.aborted) checkIdentity();
      if (error instanceof ApiError) throw error;
      if (signal.aborted) throw failure('timeout', { action });
      const code = error instanceof PackIssue && Object.hasOwn(issues, error.message) ? error.message : 'UNVERIFIED';
      throw ERRORS.CONFLICT(issues[code], { code });
    } finally {
      clearInterval(monitor);
      res.off('close', disconnect);
    }
  };
}
