import { ApiError, ERRORS } from '../core/errors.js';
import { catalogFailure } from './catalog-feedback.mjs';
import { SOURCE_CATALOG, allowedHostsFor } from './catalog.mjs';
import { fetchJson, fetchText } from './http.mjs';
import { getManifest } from './providers/mojang.mjs';
import { getProject } from './providers/paper.mjs';

const CACHE_MS = 5 * 60_000;
// Match the numeric game IDs accepted by the existing installation planner.
const RELEASE_VERSION = /^\d{1,4}\.\d{1,4}(?:\.\d{1,4})?$/;
const LOADERS = {
  async mojang({ options }) {
    const { manifest } = await getManifest(options);
    return manifest.versions.filter(entry => entry.type === 'release').map(entry => entry.id);
  },
  async paper({ source, options }) {
    const { json } = await getProject(source, options);
    return Object.values(json.versions).flat();
  },
  async folia(context) { return LOADERS.paper(context); },
  async purpur({ endpoints, options }) {
    const { json } = await fetchJson(endpoints.projects, options);
    return json.versions;
  },
  async fabric({ endpoints, options }) {
    const { json } = await fetchJson(`${endpoints.meta}/versions/game`, options);
    return json.filter(entry => entry.stable === true).map(entry => entry.version);
  },
  async forge({ endpoints, options }) {
    const { json } = await fetchJson(endpoints.promotions, options);
    return Object.keys(json.promos).map(key => key.replace(/-(?:recommended|latest)$/, ''));
  },
  async neoforge({ endpoints, options }) {
    const { text } = await fetchText(`${endpoints.maven}/maven-metadata.xml`, options);
    const releases = [...text.matchAll(/<version>(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?<\/version>/g)];
    return releases.map(([, major, minor, patch, build]) => {
      // Before the calendar scheme, e.g. 21.4.111 targeted Minecraft 1.21.4.
      if (Number(major) < 26) return minor === '0' ? `1.${major}` : `1.${major}.${minor}`;
      return build && patch !== '0' ? `${major}.${minor}.${patch}` : `${major}.${minor}`;
    });
  },
};

export function createCoreVersionCatalog() {
  const queries = new Map();
  return async source => {
    if (!Object.hasOwn(LOADERS, source)) throw ERRORS.BAD_REQUEST('请选择已知的服务端核心来源');
    const cached = queries.get(source);
    if (cached && (cached.running || cached.expiresAt > Date.now())) return cached.result;
    const entry = { running: true, expiresAt: 0 };
    const options = {
      allowedHosts: [...allowedHostsFor([source])],
      maxBytes: 4 * 1024 * 1024,
      timeoutMs: 8_000,
      signal: AbortSignal.timeout(10_000),
    };
    entry.result = LOADERS[source]({ source, endpoints: SOURCE_CATALOG[source].endpoints, options }).then(items => {
      const versions = [...new Set(items.filter(value => typeof value === 'string' && RELEASE_VERSION.test(value)))];
      if (!versions.length) throw new Error('Empty release catalog');
      versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
      entry.running = false;
      entry.expiresAt = Date.now() + CACHE_MS;
      return { source, versions };
    }).catch(cause => {
      queries.delete(source);
      throw catalogFailure(new ApiError('CORE_VERSION_CATALOG_UNAVAILABLE', '无法读取版本目录。', { status: 502 }),
        cause, source, 'versions');
    });
    queries.set(source, entry);
    return entry.result;
  };
}
