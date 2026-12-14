// Worker only. Resolve the current loader's descriptor and, when necessary,
// the main Implementation-Version attribute. Never extract a nested JAR.
import { parseTOML } from 'toml-eslint-parser';
import { charge, check, inspectArchive } from './component-audit-jar.mjs';
import { validModId } from './forge-audit.mjs';

const utf8 = new TextDecoder('utf-8', { fatal: true });
const manifest = 'META-INF/MANIFEST.MF';
const placeholder = '${file.jarVersion}';
const nested = name => name === 'META-INF/jarjar/metadata.json' || /\.jar$/i.test(name);
const relevant = new Set(['mods', 'dependencies', 'modLoader', 'loaderVersion', 'clientSideOnly', 'provides']);
const mapping = x => x !== null && typeof x === 'object' && !Array.isArray(x);

// Use the parser's resolved array-table indexes. Untrusted keys go only on
// null-prototype objects, never through the general TOML object converter.
function descriptor(bytes, budget) {
  check(bytes.length <= 128 * 1024);
  const text = utf8.decode(bytes);
  let separators = 0;
  for (const c of text) if ('.=[]{},\n'.includes(c)) check(++separators <= 8192);
  const ast = parseTOML(text, { tomlVersion: '1.0' });
  charge(budget, 'nodes', ast.tokens.length + ast.comments.length);
  function table(nodes, depth) {
    const result = Object.create(null);
    for (const node of nodes) {
      const path = node.resolvedKey ?? node.key.keys.map(key => key.name ?? key.value);
      if (!depth && !relevant.has(path[0])) continue;
      check(depth + path.length <= 16);
      let parent = result;
      for (let i = 0; i < path.length; i++) {
        const key = path[i];
        check((typeof key === 'number' && Array.isArray(parent) && key === parent.length) ||
          (typeof key === 'string' && mapping(parent)));
        if (i === path.length - 1) {
          check(!Object.hasOwn(parent, key));
          parent[key] = node.type === 'TOMLTable' ? table(node.body, depth + path.length)
            : value(node.value, depth + path.length);
        } else {
          if (!Object.hasOwn(parent, key)) parent[key] = typeof path[i + 1] === 'number' ? [] : Object.create(null);
          parent = parent[key];
        }
      }
    }
    return result;
  }
  function value(node, depth) {
    check(depth <= 16);
    if (node.type === 'TOMLInlineTable') return table(node.body, depth);
    if (node.type === 'TOMLArray') return node.elements.map(child => value(child, depth + 1));
    return typeof node.value === 'string' || typeof node.value === 'boolean' ? node.value : null;
  }
  return table(ast.body[0].body, 0);
}

function implementationVersion(bytes) {
  check(bytes.length <= 64 * 1024);
  const lines = utf8.decode(bytes).split(/\r\n?|\n/);
  let key, version;
  for (const line of lines) {
    if (!line) break; // named sections describe individual files
    if (line.startsWith(' ')) {
      check(key);
      if (key === 'implementation-version') version += line.slice(1);
    } else {
      const match = /^([A-Za-z0-9_-]{1,70}): (.*)$/.exec(line);
      check(match);
      key = match[1].toLowerCase();
      check(key !== 'name');
      if (key === 'implementation-version') {
        check(version === undefined);
        version = match[2];
      }
    }
  }
  return version;
}

export async function inspectForgeJar(fd, size, scan) {
  const forge = scan.versions.core === 'forge';
  const target = forge ? 'META-INF/mods.toml' : 'META-INF/neoforge.mods.toml';
  const wanted = name => name === target || name === manifest || nested(name);
  return inspectArchive(fd, size, scan.budget, wanted, async (entries, read) => {
    if (!entries.has(target)) return false;
    const doc = descriptor(await read(entries.get(target)), scan.budget);
    check(Array.isArray(doc.mods) && doc.mods.length > 0 && doc.mods.length <= 128 &&
      scan.records.length + doc.mods.length <= 2048);
    const mods = doc.mods.filter(mod => mapping(mod) && validModId(mod.modId));
    if (!mods.length) return false;
    // JarJar selects among bundled providers at runtime. A top-level inventory
    // cannot establish that an absent ID really is missing in that case.
    if (mods.length !== doc.mods.length || [...entries.keys()].some(nested) || doc.provides !== undefined ||
        mods.some(mod => mod.provides !== undefined)) scan.complete = false;
    if (doc.clientSideOnly !== undefined && (!forge || typeof doc.clientSideOnly !== 'boolean')) return false;
    const dependencies = doc.dependencies === undefined ? Object.create(null) : doc.dependencies;
    const owners = new Set(mods.map(mod => mod.modId));
    if (!mapping(dependencies)) scan.complete = false;
    else {
      // Project each rule set once even if a file repeats the same modId.
      for (const [id, rules] of Object.entries(dependencies)) {
        if (!owners.has(id)) scan.complete = false;
        dependencies[id] = Array.isArray(rules) && rules.length <= 512 ? rules.map(dependencyFields) : null;
      }
    }
    let jarVersion;
    if (mods.some(mod => mod.version === placeholder) && entries.has(manifest)) {
      try { jarVersion = implementationVersion(await read(entries.get(manifest))); }
      catch { /* An unreadable implementation version provides no evidence. */ }
    }
    const records = [];
    for (const mod of mods) {
      const version = mod.version === placeholder ? jarVersion : mod.version === undefined ? '1' : mod.version;
      const dependenciesForMod = mapping(dependencies) ? dependencies[mod.modId] : null;
      const needs = dependenciesForMod === undefined ? [] : dependenciesForMod;
      // A missing manifest attribute obscures this version, not the list of
      // providers. Discard unrelated properties such as URLs and descriptions.
      const versionKnown = typeof version === 'string' && version.length > 0 && version.length <= 80;
      records.push({ modId: mod.modId, version: versionKnown ? version : null,
        clientOnly: doc.clientSideOnly === true, uncertain: needs === null, versionUnknown: !versionKnown,
        needs: needs ?? [] });
    }
    // Forge's bundled language providers use Forge's major version. NeoForge
    // versions its language loaders separately from the neoforge mod.
    if (forge && ['javafml', 'lowcodefml'].includes(doc.modLoader) && doc.loaderVersion !== undefined) {
      records[0].language = { modId: doc.modLoader, versionRange: doc.loaderVersion };
    }
    scan.records.push(...records);
    return true;
  });
}

function dependencyFields(rule) {
  if (!mapping(rule)) return null;
  const { modId, side, type, mandatory, ordering, versionRange } = rule;
  return { modId, side, type, mandatory, ordering, versionRange };
}
