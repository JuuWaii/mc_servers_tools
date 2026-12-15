// Substitute only payload sizes and digests in the isolated clone test
// process. Keep the official profiles, coordinates and receipt selection.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as release from '../../runtime/managed-loader-spec.js?official';
import * as inputs from '../../sources/loader-library-pins.mjs?official';
export * from '../../runtime/managed-loader-spec.js?official';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const bound = new Map();
export function content(spec, file) {
  if (file === spec.argsFile) {
    if (spec.bootstrap) return readFileSync(new URL('./' + spec.source + '-' + spec.gameVersion + '-unix-args.txt', import.meta.url));
    if (!spec.shim) return Buffer.from('a b c d e f -classpath libraries/test/runtime.jar h i j k l m n');
  }
  return Buffer.from('inert data for ' + file);
}

function pin(spec, file) {
  const bytes = content(spec, file.path);
  return { ...file, size: bytes.length, sha256: digest(bytes) };
}

function scaled(spec) {
  if (!spec) return null;
  if (!bound.has(spec)) {
    bound.set(spec, {
      ...spec,
      shim: spec.shim && pin(spec, spec.shim),
      argsSha256: digest(content(spec, spec.argsFile)),
      vanilla: pin(spec, { path: spec.serverJarPath }),
    });
  }
  return bound.get(spec);
}
export const managedLoaderSpec = (...args) => scaled(release.managedLoaderSpec(...args));
export const installedLoaderSpec = (...args) => scaled(release.installedLoaderSpec(...args));
export const loaderLibraries = spec => inputs.loaderLibraries(spec).map(file => pin(spec, file));
export function serverMappings(spec) {
  const mapping = inputs.serverMappings(spec);
  return mapping && pin(spec, mapping);
}

export function inventory(spec) {
  const files = new Set([spec.argsFile, spec.serverJarPath, ...loaderLibraries(spec).map(item => item.path)]);
  if (spec.shim) files.add(spec.shim.path);
  else if (!spec.bootstrap) files.add('libraries/test/runtime.jar');
  else {
    const args = content(spec, spec.argsFile).toString().split('\n');
    const modules = args[0].slice(3);
    const legacy = args.find(line => line.startsWith('-DlegacyClassPath=')).split('=')[1];
    for (const file of [...modules.split(':'), ...legacy.split(':')]) files.add(file);
    const build = spec.source === 'forge' ? spec.gameVersion + '-' + spec.build : spec.build;
    for (const suffix of ['-server.jar', '-universal.jar']) {
      files.add(spec.argsFile.replace('unix_args.txt', spec.source + '-' + build + suffix));
    }
    const mapping = serverMappings(spec).path;
    files.add(mapping);
    files.add(mapping.replace('-mappings.txt', '-extra.jar'));
  }
  return [...files].sort().map(path => pin(spec, { path }));
}
