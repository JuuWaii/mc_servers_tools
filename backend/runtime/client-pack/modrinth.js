import { SOURCE_CATALOG } from '../../sources/catalog.mjs';
import { fetchJson } from '../../sources/http.mjs';

export class PackIssue extends Error {
  constructor(code, publicTitle, explanation) {
    super(code);
    this.publicTitle = publicTitle;
    this.explanation = explanation;
  }
}
export function check(value, code = 'UNVERIFIED', publicTitle, explanation) {
  if (!value) throw new PackIssue(code, publicTitle, explanation);
}

const ID = /^[A-Za-z0-9]{8}$/;
const CDN = /^https:\/\/cdn\.modrinth\.com\/data\/([A-Za-z0-9]{8})\/versions\/([A-Za-z0-9]{8})\/([^/?#\s\\]+\.jar)$/i;
const sides = new Set(['optional', 'required', 'unsupported']);
const batchSize = 40;

export function validReferenceVersions(ids) {
  return Array.isArray(ids) && ids.length > 0 && ids.length <= 512 &&
    ids.every(id => typeof id === 'string' && ID.test(id)) && new Set(ids).size === ids.length;
}

export function publicFile(url) {
  const match = typeof url === 'string' && url.length <= 1024 && CDN.exec(url);
  check(match, 'SOURCE');
  let filename;
  try { filename = decodeURIComponent(match[3]); } catch { throw new PackIssue('SOURCE'); }
  check(/^[\p{L}\p{N}_+ .()\[\]-]{1,200}\.jar$/iu.test(filename) && !filename.startsWith('.') &&
    !filename.includes('..') && new URL(url).href === url, 'SOURCE');
  return { project: match[1], version: match[2], filename };
}

// Only public IDs from a validated URL or explicit version selection are sent.
// Never send local files, filenames, hashes or session credentials.
export async function publicMetadata(kind, ids, signal) {
  const rows = [];
  for (let i = 0; i < ids.length; i += batchSize) {
    const batch = ids.slice(i, i + batchSize);
    const params = new URLSearchParams({ ids: JSON.stringify(batch) });
    const { json } = await fetchJson(SOURCE_CATALOG.modrinth.endpoints.api + '/' + kind + '?' + params,
      { signal, allowedHosts: ['api.modrinth.com'], timeoutMs: 10_000, maxBytes: 8 * 1024 * 1024 });
    check(Array.isArray(json) && json.length === batch.length, 'METADATA');
    // Drop large project descriptions, version history and changelogs before
    // fetching the next batch. Only these public fields participate in matching.
    const fields = kind === 'versions'
      ? ['id', 'status', 'project_id', 'game_versions', 'loaders', 'files', 'dependencies', 'version_number']
      : ['id', 'status', 'project_type', 'client_side', 'server_side', 'title', 'license', 'monetization_status'];
    for (const row of json) rows.push(Object.fromEntries(fields.map(key => [key, row[key]])));
  }
  return rows;
}

// Resolve only untracked entries. Inspect the entire selection before
// accepting any hit: the same bytes can be published under several IDs or
// multiple filenames. Unrelated version records are dropped after each batch.
async function matchReferences(candidates, ids, signal, lookup) {
  const pending = new Map(), known = new Set(), records = new Map();
  for (const item of candidates) {
    if (!item.reference) { known.add(item.version); continue; }
    check(!pending.has(item.sha512), 'DUPLICATE');
    pending.set(item.sha512, item);
  }
  if (!pending.size) return records;
  check(!candidates.some(item => !item.reference && pending.has(item.sha512)), 'DUPLICATE', null,
    '手工模组与已有记录的文件内容重复，请核对已安装的组件和原包清单。');
  check(validReferenceVersions(ids), 'SOURCE');
  for (let start = 0; start < ids.length; start += batchSize) {
    const batch = ids.slice(start, start + batchSize);
    const expected = new Set(batch);
    let rows;
    try {
      signal?.throwIfAborted();
      rows = await lookup('versions', batch, signal);
      signal?.throwIfAborted();
    } catch (error) {
      if (error instanceof PackIssue) throw error;
      throw new PackIssue('NETWORK');
    }
    check(Array.isArray(rows) && rows.length === batch.length, 'METADATA');
    for (const version of rows) {
      check(expected.delete(version?.id) && Array.isArray(version.files), 'METADATA');
      if (known.has(version.id)) records.set(version.id, version);
      for (const file of version.files) {
        const item = pending.get(file?.hashes?.sha512);
        if (!item || file.size !== item.size || file.hashes.sha1 !== item.sha1) continue;
        check(!item.version, 'DUPLICATE', null, '同一份手工模组匹配了多个公开文件。请只保留对应的版本编号再核对。');
        const source = publicFile(file.url);
        check(source.project === version.project_id && source.version === version.id &&
          source.filename === file.filename, 'SOURCE');
        check(version.status === 'listed', 'METADATA');
        Object.assign(item, source);
        records.set(version.id, version);
      }
    }
  }
  for (const item of pending.values()) {
    check(item.version, 'SOURCE', null, '有手工模组未匹配到所选的公开文件。请补齐对应的 Modrinth 版本编号，并核对本机文件是否改动。');
  }
  return records;
}

// Only override an explicit client requirement for a verified server install.
// A Fabric '*' environment alone says nothing about whether a client needs it.
function exclusionFor(candidate, project, title) {
  const client = project.client_side, server = project.server_side;
  check(sides.has(client) && sides.has(server), 'SIDE', title, 'Modrinth 未明确说明两端兼容性。');
  check(!candidate.installed || server !== 'unsupported', 'SIDE', title, '已装入服务端，但公开记录不支持服务端。');
  check(client !== 'required' || candidate.client !== 'unsupported' && !candidate.serverOnly,
    'SIDE', title, 'Modrinth 列为客户端必需，但原包或文件声明不支持客户端。');

  const reason = client === 'unsupported' ? 'modrinth' : candidate.serverOnly ? 'fabric'
    : candidate.client === 'unsupported' ? 'pack' : null;
  if (!reason) return null;
  const corrected = candidate.client === 'required';
  if (corrected) {
    check(candidate.installed && candidate.server === 'required' && client === 'unsupported' && server === 'required',
      'SIDE', title, '原包标为客户端必需，现有证据不足以确认可从玩家包中排除。');
  }
  check(candidate.installed || candidate.client === 'unsupported', 'SIDE', title,
    '原包列为客户端模组，但公开记录不支持客户端，且服务端没有可核验的副本。');
  return { title, version: candidate.version, reason, corrected };
}

export async function matchFiles(items, game, loader, signal, lookup = publicMetadata, referenceVersions) {
  if (!items.length) return { files: [], mods: [], excluded: 0, exclusions: [] };
  const candidates = referenceVersions === undefined ? items : items.map(item => item.reference ? { ...item } : item);
  const resolved = referenceVersions === undefined ? null :
    await matchReferences(candidates, referenceVersions, signal, lookup);
  // The manifest digest includes file order. For a supplemented inventory,
  // sort the private copy by public, case-sensitive ASCII project ID so that a
  // local rename cannot change a player's version or reveal filename order.
  // Leave ordinary exports (including zero matches) byte-for-byte compatible.
  if (resolved && candidates.some(item => item.reference)) {
    candidates.sort((a, b) => a.project < b.project ? -1 : a.project > b.project ? 1 : 0);
  }
  const versions = new Set(candidates.map(c => c.version));
  const projects = new Set(candidates.map(c => c.project));
  check(projects.size === candidates.length && versions.size === candidates.length, 'DUPLICATE');
  if (resolved) {
    const paths = new Set(candidates.map(item => (item.project + '-' + item.version).toLowerCase()));
    check(paths.size === candidates.length, 'DUPLICATE');
    for (const id of resolved.keys()) versions.delete(id);
  }
  // Reuse only records from this very check. Fetch at most one batch of
  // each type concurrently, draining both streams before releasing the slot.
  const stopped = new AbortController();
  const combined = signal ? AbortSignal.any([signal, stopped.signal]) : stopped.signal;
  const load = async (kind, ids) => {
    combined.throwIfAborted();
    if (!ids.size) return new Map();
    const rows = await lookup(kind, [...ids], combined);
    combined.throwIfAborted();
    return new Map(rows.map(row => [row.id, row]));
  };
  const feeds = [load('versions', versions), load('projects', projects)];
  let byVersion, byProject;
  try {
    [byVersion, byProject] = await Promise.all(feeds);
  } catch (error) {
    stopped.abort();
    await Promise.allSettled(feeds);
    if (error instanceof PackIssue) throw error;
    throw new PackIssue('NETWORK');
  }
  if (resolved) for (const [id, version] of resolved) byVersion.set(id, version);
  const included = new Map();
  const exclusions = [];
  for (const candidate of candidates) {
    const project = byProject.get(candidate.project);
    const version = byVersion.get(candidate.version);
    check(project?.status === 'approved' && project.project_type === 'mod' &&
      version?.project_id === project.id && version.status === 'listed' &&
      Array.isArray(version.game_versions) && version.game_versions.includes(game) &&
      Array.isArray(version.loaders) && version.loaders.includes(loader) &&
      Array.isArray(version.files) && Array.isArray(version.dependencies), 'METADATA');
    const title = (typeof project.title === 'string' && project.title.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 100)) || project.id;
    const file = version.files.find(f => f.hashes?.sha1 === candidate.sha1 &&
      f.hashes?.sha512 === candidate.sha512 && f.size === candidate.size);
    check(file, 'HASH', title);
    const source = publicFile(file.url);
    check(source.project === project.id && source.version === version.id &&
      source.filename === file.filename && source.filename === candidate.filename, 'SOURCE', title);
    check(file.file_type == null && typeof project.license?.id === 'string' && project.license.id.trim().length > 0 &&
      !/^(unknown|arr|LicenseRef-All-Rights-Reserved)$/i.test(project.license.id.trim()) &&
      project.monetization_status !== 'monetized-only', 'LICENSE', title);
    const exclusion = exclusionFor(candidate, project, title);
    if (exclusion) {
      exclusions.push(exclusion);
      continue;
    }
    const required = project.client_side === 'required' || candidate.client === 'required';
    included.set(project.id, {
      version, file, required, server: candidate.server === 'unsupported' ? 'unsupported' : project.server_side,
      title,
    });
  }

  // Required edges must resolve inside the exact set. Propagate required
  // status through optional projects, including cycles, without choosing builds.
  const required = [];
  for (const item of included.values()) {
    item.needs = [];
    if (item.required) required.push(item);
    for (const dep of item.version.dependencies) {
      if (dep.dependency_type === 'embedded' || dep.dependency_type === 'optional') continue;
      const target = dep.project_id ? included.get(dep.project_id)
        : [...included.values()].find(row => row.version.id === dep.version_id);
      const exact = target && (!dep.version_id || target.version.id === dep.version_id);
      if (dep.dependency_type === 'incompatible') {
        check(!exact, 'CONFLICT', item.title);
        continue;
      }
      if (dep.dependency_type === 'required' && !exact) {
        const excluded = exclusions.find(entry => dep.project_id
          ? byVersion.get(entry.version).project_id === dep.project_id : entry.version === dep.version_id);
        if (excluded) throw new PackIssue('DEPENDENCY', item.title, '依赖已排除的「' + excluded.title + '」。');
      }
      check(dep.dependency_type === 'required' && exact && ID.test(target.version.id), 'DEPENDENCY', item.title);
      item.needs.push(target);
    }
  }
  for (const item of required) {
    for (const dep of item.needs) {
      if (!dep.required) { dep.required = true; required.push(dep); }
    }
  }
  const files = [], mods = [];
  for (const { version, file, required, server, title } of included.values()) {
    const client = required ? 'required' : 'optional';
    files.push({
      path: 'mods/' + version.project_id + '-' + version.id + '.jar',
      hashes: { sha1: file.hashes.sha1, sha512: file.hashes.sha512 },
      env: { client, server }, downloads: [file.url], fileSize: file.size,
    });
    const number = typeof version.version_number === 'string' ? version.version_number.slice(0, 80) : null;
    // Immutable public identities for in-browser comparison with a previous
    // export. No server path, original file name, URL or private data.
    mods.push({ title, version: version.id, number, client,
      project: version.project_id, sha512: file.hashes.sha512, size: file.size });
  }
  return { files, mods, excluded: exclusions.length, exclusions };
}
