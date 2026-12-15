import { ERRORS } from '../core/errors.js';
import { SOURCE_CATALOG } from './catalog.mjs';
import { isCertificateFailure, metadataGet, pinnedHttpsRequest, retryAfter } from './http.mjs';

const CHECK_MS = 12_000;
const GAP_MS = 15_000;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isVersion = value => typeof value === 'string' && /^\d{1,4}\.\d{1,4}(?:\.\d{1,4})?$/.test(value);

// This is only a shape check of the same Maven list used by the version
// picker. Never parse entities, fetch schemas, or follow links in any body.
function neoForgeList(xml) {
  const root = xml.trim().replace(/^<\?xml [^?]{1,128}\?>\s*/, '');
  if (!/^<metadata(?:\s[^<>]{1,512})?>/.test(root) || !root.endsWith('</metadata>') ||
      root.includes('<!') || root.includes('<?') || !root.includes('<groupId>net.neoforged</groupId>') ||
      !root.includes('<artifactId>neoforge</artifactId>')) return false;
  const versioning = root.indexOf('<versioning>');
  const start = root.indexOf('<versions>');
  const end = root.indexOf('</versions>');
  return versioning >= 0 && start > versioning && end > start && root.indexOf('</versioning>') > end &&
    /<version>\d+(?:\.\d+){2,3}<\/version>/.test(root.slice(start, end));
}

// Fixed catalog reads, independent of search history, installed games, JVM,
// CPU and OS. No value returned by a directory can select another request.
const catalog = {
  mojang: {
    url: SOURCE_CATALOG.mojang.endpoints.versionManifest,
    valid: data => isVersion(data?.latest?.release) && Array.isArray(data.versions) &&
      data.versions.some(v => v?.type === 'release' && v.id === data.latest.release),
  },
  paper: {
    url: SOURCE_CATALOG.paper.endpoints.projects + '/paper',
    valid: data => isObject(data?.versions) && (data.project?.id ?? data.id ?? 'paper') === 'paper' &&
      Object.values(data.versions).some(group => Array.isArray(group) && group.some(isVersion)),
  },
  fabric: {
    url: SOURCE_CATALOG.fabric.endpoints.meta + '/versions/game',
    valid: data => Array.isArray(data) && data.some(v => v?.stable === true && isVersion(v.version)),
  },
  modrinth: {
    url: SOURCE_CATALOG.modrinth.endpoints.api + '/search?limit=1&offset=0',
    valid: data => Number.isSafeInteger(data?.total_hits) && data.total_hits > 0 &&
      Array.isArray(data.hits) && data.hits.length === 1 && typeof data.hits[0]?.project_id === 'string' &&
      /^[a-zA-Z0-9]{8}$/.test(data.hits[0].project_id),
  },
  adoptium: {
    url: SOURCE_CATALOG.adoptium.endpoints.api + '/assets/latest/21/hotspot?image_type=jdk&vendor=eclipse',
    valid: data => Array.isArray(data) && data.some(v => v?.version?.major === 21 && v.vendor === 'eclipse' &&
      v.binary?.image_type === 'jdk' && v.binary.jvm_impl === 'hotspot' &&
      Number.isSafeInteger(v.binary.package?.size) && v.binary.package.size > 0),
  },
  forge: {
    url: SOURCE_CATALOG.forge.endpoints.promotions,
    valid: data => isObject(data?.promos) && Object.entries(data.promos).some(([key, build]) =>
      /^\d+(?:\.\d+){1,2}-(?:recommended|latest)$/.test(key) &&
      typeof build === 'string' && /^\d+(?:\.\d+){2,3}$/.test(build)),
  },
  neoforge: {
    url: SOURCE_CATALOG.neoforge.endpoints.maven + '/maven-metadata.xml',
    xml: true,
    valid: neoForgeList,
  },
};

function validHeaders({ headers, stream }, xml) {
  const type = headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  return stream.headersDistinct?.['content-type']?.length === 1 &&
    (xml ? type === 'application/xml' || type === 'text/xml' : type === 'application/json') &&
    (headers['content-encoding'] ?? 'identity').toLowerCase() === 'identity';
}

async function inspect(source, signal, authorize, coolDown) {
  const { url, xml, valid } = catalog[source];
  const host = new URL(url).hostname;
  const allowedHosts = SOURCE_CATALOG[source].hosts.filter(name => name === host);
  let status, denied;
  // Keep metadataGet's DNS pinning, retry budget, and single wall-clock
  // deadline. These endpoints are final: even a same-host redirect could
  // lead to a binary, or forward a query supplied by an upstream.
  async function requestImpl(target, options) {
    if (target !== url) throw new Error('Unexpected directory redirect');
    try { authorize(); }
    catch (error) { denied = error; throw error; }
    let response;
    try { response = await pinnedHttpsRequest(target, options); }
    catch (error) {
      if (!options.signal.aborted && isCertificateFailure(error)) status = 'tls';
      throw error;
    }
    if (options.signal.aborted) {
      response.stream.destroy();
      throw options.signal.reason;
    }
    if (response.status !== 200) {
      status = response.status === 429 ? 'rate-limited' : 'unavailable';
      if (response.status === 429 || response.status === 503) coolDown(retryAfter(response.headers, response.stream));
    } else if (!validHeaders(response, xml)) {
      status = 'invalid';
    }
    if (status) {
      response.stream.destroy();
      throw new Error('Directory response rejected');
    }
    return response;
  }

  let buf;
  try {
    ({ buf } = await metadataGet(url, { allowedHosts, requestImpl, signal,
      timeoutMs: CHECK_MS, maxBytes: source === 'mojang' ? 1024 * 1024 : 256 * 1024 }));
  } catch (error) {
    if (denied) throw denied;
    if (status) return status;
    if (error.code === 'TIMEOUT') return 'timeout';
    if (['SIZE_MISMATCH', 'RESPONSE_TOO_LARGE'].includes(error.code)) return 'invalid';
    return 'network';
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return valid(xml ? text : JSON.parse(text)) ? 'ok' : 'invalid';
  } catch { return 'invalid'; }
}

// One bounded gate per daemon, shared by all local administrators. Keep
// only monotonic cooldowns for the seven sources, never results or callers.
export function createSourceChecks() {
  const active = new Set();
  const next = new Map();
  return async (source, signal, authorize) => {
    if (typeof source !== 'string' || !Object.hasOwn(catalog, source)) throw ERRORS.BAD_REQUEST('请选择支持的下载源。');
    authorize();
    const start = performance.now();
    if (active.has(source) || start < (next.get(source) ?? 0)) throw ERRORS.RATE_LIMITED('该来源刚刚检查过或仍在检查，请稍后再试。');
    if (active.size >= 2) throw ERRORS.RATE_LIMITED('已有两项检查进行中，请等待其中一项完成。');
    active.add(source);
    let retryAfterMs;
    try {
      const status = await inspect(source, signal, authorize, wait => {
        // Never reflect an untrusted header. Malformed/duplicate values
        // and throttling without a usable delay get a one-minute cooldown.
        if (wait > 0) retryAfterMs = Number.isSafeInteger(wait) ? Math.max(GAP_MS, wait) : 60_000;
      });
      if (status === 'rate-limited') retryAfterMs ??= 60_000;
      return { source, status, elapsedMs: Math.round(performance.now() - start),
        checkedAtMs: Date.now(), ...(retryAfterMs && { retryAfterMs }) };
    } finally {
      active.delete(source);
      next.set(source, performance.now() + (retryAfterMs ?? GAP_MS));
    }
  };
}
