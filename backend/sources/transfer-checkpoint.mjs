import { createHash } from 'node:crypto';

// The downloader and the retained-checkpoint view must agree on which
// intervals can be reused. A sparse file's length is never a byte counter.
export const MIN_RANGE_BYTES = 8 * 1024 ** 2;
export const strongTag = value => typeof value === 'string' && /^"[a-z0-9._:+-]{1,120}"$/i.test(value) ? value : null;
export const received = parts => parts.reduce((sum, part) => sum + (part.next - part.start), 0);

export function checkpointBytes(saved, length, expectedSize) {
  if (!Number.isSafeInteger(expectedSize) || expectedSize < MIN_RANGE_BYTES || saved?.size !== expectedSize ||
      !Number.isSafeInteger(length) || length <= 0 || length > expectedSize || !Array.isArray(saved.parts) ||
      !saved.parts.length || saved.parts.length > 16 || (saved.tag !== null && !strongTag(saved.tag))) return 0;
  let end = 0;
  for (const part of saved.parts) {
    if (part?.start !== end || !Number.isSafeInteger(part.next) || !Number.isSafeInteger(part.end)
        || part.end <= end || part.end > expectedSize || part.next < end || part.next > part.end
        || (part.next > end && part.next > length)) return 0;
    end = part.end;
  }
  const bytes = received(saved.parts);
  return end === expectedSize && bytes > 0 && bytes < expectedSize ? bytes : 0;
}

const kinds = new Set(['core.install', 'core.fabric.prepare', 'core.library.download', 'core.installer.install', 'core.installer.download',
  'components.install', 'components.upgrade', 'import.commit', 'runtime.provision', 'runtime.library.install']);
export const isTransferKind = kind => kinds.has(kind);

// Only a single verified file can hand off its response. Keep this list
// shared by the transfer engine and HTTP permission projection.
const reconnectKinds = new Set(['core.install', 'core.library.download', 'core.fabric.prepare',
  'core.installer.download', 'runtime.provision', 'runtime.library.install']);
export const isReconnectKind = kind => reconnectKinds.has(kind);

// Do not copy a display name or a filename to disk. Accept a version only if
// the public Adoptium repository, release tag and Java major agree exactly.
const temurin = /^Temurin ((11|17|21|25)(?:\.\d{1,3}){0,3}\+\d{1,4})(?:-LTS)?$/;
const javaKind = kind => kind === 'runtime.provision' || kind === 'runtime.library.install';

export function checkpointDescription(kind, url, displayName) {
  if (!isTransferKind(kind)) return {};
  const version = javaKind(kind) && typeof displayName === 'string' && temurin.exec(displayName);
  if (version && typeof url === 'string') {
    const [, build, major] = version;
    const prefix = 'https://github.com/adoptium/temurin' + major + '-binaries/releases/download/';
    const release = 'jdk-' + build;
    const directory = [release, encodeURIComponent(release)].map(tag => prefix + tag + '/')
      .find(base => url.startsWith(base));
    if (directory && /^[a-zA-Z0-9._+-]{1,180}\.tar\.gz$/.test(url.slice(directory.length))) {
      return { kind, label: version[0] };
    }
  }
  return { kind };
}

export function checkpointDetails(key, saved) {
  const choice = readLibrarySelection(key, saved);
  const kind = isTransferKind(saved.kind) ? saved.kind : null;
  const label = javaKind(kind) && typeof saved.label === 'string' && temurin.test(saved.label) ? saved.label : null;
  // A saved display name or path must never become a public core label.
  // Only the normalized version hint is suitable for distinguishing rows.
  if (choice?.source) {
    const { source, gameVersion, build } = choice;
    const title = source === 'mojang' ? 'Mojang 原版 ' + gameVersion
      : (source === 'paper' ? 'Paper ' : 'Folia ') + gameVersion + ' · 构建 ' + build;
    return { choice, description: { kind, label: title, resumeKind: 'core' } };
  }
  return { choice, description: { kind, label, ...(choice && { resumeKind: 'java' }) } };
}

// A selection is only a hint for a fresh official lookup. Never serialize a
// provider response, request body, filename, URL or operation into a checkpoint.
function selection(kind, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (kind === 'runtime.library.install') {
    const { major, architecture, version } = value;
    if (!['arm64', 'x86_64'].includes(architecture) || typeof version !== 'string') return null;
    const valid = major === 8 ? /^(?:1\.8\.0_|8u)\d{1,4}-b\d{1,3}$/.test(version)
      : Number(temurin.exec('Temurin ' + version)?.[2]) === major;
    if (!valid) return null;
    return { major, architecture, version };
  }
  if (kind === 'core.library.download') {
    const { source, gameVersion, build } = value;
    if (typeof gameVersion !== 'string' || !/^\d{1,4}\.\d{1,4}(?:\.\d{1,4})?$/.test(gameVersion) ||
        typeof build !== 'string') return null;
    if (source === 'mojang' ? build !== gameVersion
      : !['paper', 'folia'].includes(source) || !/^\d{1,10}$/.test(build)) return null;
    return { source, gameVersion, build };
  }
  return null;
}

// Detect accidental edits and mismatched sidecars before lookup. This is
// not authority to download: the fresh artifact must reproduce the full key.
function binding(key, kind, choice) {
  return createHash('sha256').update(JSON.stringify([key, kind, choice])).digest('hex');
}

export function checkpointLibrary(key, { kind, instanceId }, input) {
  const choice = instanceId === null && selection(kind, input);
  return choice ? { ...choice, binding: binding(key, kind, choice) } : undefined;
}

export function readLibrarySelection(key, { kind, library }) {
  const choice = selection(kind, library);
  if (!choice || Object.keys(library).length !== 4 || library.binding !== binding(key, kind, choice)) return null;
  return choice;
}
