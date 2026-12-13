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

const kinds = new Set(['core.install', 'core.library.download', 'core.installer.install', 'core.installer.download',
  'components.install', 'components.upgrade', 'import.commit', 'runtime.provision', 'runtime.library.install']);
export const isTransferKind = kind => kinds.has(kind);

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

export function publicDescription(saved) {
  const kind = isTransferKind(saved.kind) ? saved.kind : null;
  const label = javaKind(kind) && typeof saved.label === 'string' && temurin.test(saved.label) ? saved.label : null;
  return { kind, label };
}
