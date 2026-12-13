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

export function publicFile(url) {
  const match = typeof url === 'string' && url.length <= 1024 && CDN.exec(url);
  check(match, 'SOURCE');
  let filename;
  try { filename = decodeURIComponent(match[3]); } catch { throw new PackIssue('SOURCE'); }
  check(/^[\p{L}\p{N}_+ .()\[\]-]{1,200}\.jar$/iu.test(filename) && !filename.startsWith('.') &&
    !filename.includes('..') && new URL(url).href === url, 'SOURCE');
  return { project: match[1], version: match[2], filename };
}

// Only public IDs already present in a Modrinth URL are sent. Never send
// local files, local filenames, hashes of unknown JARs or session credentials.
export async function publicMetadata(kind, ids, signal) {
  const rows = [];
  for (let i = 0; i < ids.length; i += 40) {
    const batch = ids.slice(i, i + 40);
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

export async function matchFiles(candidates, game, loader, signal, lookup = publicMetadata) {
  if (!candidates.length) return { files: [], mods: [], excluded: 0, exclusions: [] };
  const versions = new Set(candidates.map(c => c.version));
  const projects = new Set(candidates.map(c => c.project));
  check(projects.size === candidates.length && versions.size === candidates.length, 'DUPLICATE');
  // Both sets already come from the local inventory. Keep batching within
  // each feed, and fetch at most one batch of each type concurrently. A
  // failed or cancelled check drains both streams before releasing its slot.
  const stopped = new AbortController();
  const combined = signal ? AbortSignal.any([signal, stopped.signal]) : stopped.signal;
  const load = async (kind, ids) => {
    combined.throwIfAborted();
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
