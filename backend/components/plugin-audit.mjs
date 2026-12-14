// Worker only. Read one root descriptor, never plugin classes, settings or
// bundled libraries. Only validated plugin names survive the YAML parse.
import { isMap, isScalar, isSeq, Lexer, parseDocument } from 'yaml';
import { charge, check, inspectArchive } from './component-audit-jar.mjs';

const paper = 'paper-plugin.yml';
const bukkit = 'plugin.yml';
const utf8 = new TextDecoder('utf-8', { fatal: true });
const valid = name => typeof name === 'string' && /^[a-zA-Z0-9_.-]{1,64}$/.test(name) &&
  !name.includes('..') && /[a-zA-Z0-9]/.test(name);
const mapping = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const phases = ['bootstrap', 'server'];

function parse(bytes, budget) {
  const text = utf8.decode(bytes);
  check(!text.includes('\0'));
  // Cap the work before constructing an AST, including compact flow lists.
  let tokens = 0, flow = 0;
  for (const token of new Lexer().lex(text)) {
    check(++tokens <= 32_768);
    if (token === '[' || token === '{') check(++flow <= 32);
    if (token === ']' || token === '}') check(--flow >= 0);
  }
  // Check duplicate keys in linear time below. Never resolve anchors, YAML
  // merges or tags, and never assign a key to an object with a prototype.
  const doc = parseDocument(text, { prettyErrors: false, strict: true, uniqueKeys: false,
    stringKeys: true, merge: false, schema: 'core', resolveKnownTags: false });
  check(!doc.errors.length && !doc.warnings.length && isMap(doc.contents));
  function read(node, depth) {
    charge(budget, 'nodes', 1);
    check(depth <= 32 && node && !node.anchor && !node.tag);
    if (isScalar(node)) return node.value;
    if (isSeq(node)) return node.items.map(child => read(child, depth + 1));
    check(isMap(node));
    const out = Object.create(null);
    for (const { key, value } of node.items) {
      const name = read(key, depth + 1);
      check(typeof name === 'string' && name !== '<<' && !Object.hasOwn(out, name));
      out[name] = read(value, depth + 1);
    }
    return out;
  }
  return read(doc.contents, 0);
}

function describe(doc, modern) {
  check(valid(doc.name));
  const flag = doc['folia-supported'];
  const record = { name: doc.name, aliases: [], needs: [], uncertain: false, providersKnown: true,
    folia: flag === undefined || typeof flag === 'boolean' ? flag : null,
    bootstrap: modern && typeof doc.bootstrapper === 'string' && !!doc.bootstrapper };
  function names(list, visit) {
    if (list === undefined) return true;
    if (!Array.isArray(list) || list.length > 256 || !list.every(valid)) return false;
    for (const name of new Set(list)) visit(name);
    return true;
  }
  record.providersKnown = names(doc.provides, name => record.aliases.push(name));
  if (!modern) {
    record.uncertain = !names(doc.depend, name => record.needs.push({ name, phase: 'server', load: 'BEFORE' }));
    return record;
  }
  // Paper gives paper-plugin.yml precedence even in a dual-format JAR.
  // Presence and load order are independent. Omitted order adds no edge.
  const deps = doc.dependencies;
  if (deps === undefined) return record;
  if (!mapping(deps) || Object.keys(deps).some(key => !phases.includes(key))) record.uncertain = true;
  if (!mapping(deps)) return record;
  for (const phase of phases) {
    const section = deps[phase];
    if (section === undefined) continue;
    if (!mapping(section) || Object.keys(section).length > 256) { record.uncertain = true; continue; }
    for (const [name, rule] of Object.entries(section)) {
      if (mapping(rule) && rule.required === false) continue;
      if (!valid(name) || !mapping(rule)) { record.uncertain = true; continue; }
      if (rule.required !== undefined && rule.required !== true) { record.uncertain = true; continue; }
      const load = rule.load === undefined ? 'OMIT' : rule.load;
      if (!['BEFORE', 'AFTER', 'OMIT'].includes(load)) { record.uncertain = true; continue; }
      record.needs.push({ name, phase, load });
    }
  }
  return record;
}

export async function inspectPluginJar(fd, size, scan) {
  return inspectArchive(fd, size, scan.budget, name => name === paper || name === bukkit, async (entries, read) => {
    const entry = entries.get(paper) ?? entries.get(bukkit);
    if (!entry) return false;
    scan.records.push(describe(parse(await read(entry), scan.budget), entry.fileName === paper));
    return true;
  });
}

// A vertex lies on a load-order cycle iff its strongly connected component
// has more than one member. Depth is bounded by the 512-JAR inventory.
function cycles(graph, report) {
  const order = new Map(), low = new Map(), stack = [], pending = new Set();
  function visit(name) {
    low.set(name, order.size);
    order.set(name, order.size);
    stack.push(name);
    pending.add(name);
    for (const next of graph.get(name) ?? []) {
      if (!order.has(next)) {
        visit(next);
        low.set(name, Math.min(low.get(name), low.get(next)));
      } else if (pending.has(next)) low.set(name, Math.min(low.get(name), order.get(next)));
    }
    if (low.get(name) !== order.get(name)) return;
    const cyclic = stack.at(-1) !== name;
    let member;
    do {
      member = stack.pop();
      pending.delete(member);
      if (cyclic) report(member);
    } while (member !== name);
  }
  for (const name of graph.keys()) if (!order.has(name)) visit(name);
}

export function auditPluginMetadata({ records, folia, complete }) {
  const direct = new Map(), aliases = new Map(), folded = new Set();
  const graphs = { server: new Map(), bootstrap: new Map() };
  const findings = { duplicate: [], folia: [], cycle: [], missing: [], uncertain: [] };
  const seen = new Set();
  let incomplete = !complete;
  function issue(kind, plugin, dependency) {
    const key = [kind, plugin, dependency].join(':');
    if (seen.has(key)) return;
    seen.add(key);
    if (kind === 'uncertain') incomplete = true;
    if (findings[kind].length < 100) findings[kind].push({ kind, plugin, ...(dependency && { dependency }) });
  }
  function provide(index, name, record) {
    folded.add(name.toLowerCase());
    index.set(name, index.has(name) ? null : record);
  }
  records.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  for (const record of records) {
    const { name, providersKnown } = record;
    if (direct.has(name)) issue('duplicate', name);
    provide(direct, name, record);
    for (const alias of record.aliases) provide(aliases, alias, record);
    if (!providersKnown) complete = false;
    if (!providersKnown || record.uncertain) issue('uncertain', name);
    if (folia && record.folia !== true) {
      issue(record.folia === false || record.folia === undefined ? 'folia' : 'uncertain', name);
    }
  }
  for (const [plugin, record] of direct) {
    if (!record) continue;
    for (const { name, phase, load } of record.needs) {
      const match = direct.has(name) ? direct.get(name) : aliases.get(name);
      if (!match || match === record || !direct.get(match.name)) {
        // A skipped JAR or unreadable provides list could satisfy any name.
        const absent = complete && !folded.has(name.toLowerCase());
        issue(absent ? 'missing' : 'uncertain', plugin, name);
        continue;
      }
      // Do not infer load order from an alias, optional relationship,
      // absent bootstrap entrypoint, or an ambiguous provider.
      if (!complete || load === 'OMIT' || match.name !== name || aliases.has(name) ||
          (phase === 'bootstrap' && !(record.bootstrap && match.bootstrap))) continue;
      const [from, to] = load === 'BEFORE' ? [plugin, name] : [name, plugin];
      const graph = graphs[phase];
      if (!graph.has(from)) graph.set(from, new Set());
      graph.get(from).add(to);
    }
  }
  for (const graph of Object.values(graphs)) cycles(graph, plugin => issue('cycle', plugin));
  return { incomplete, issuesTotal: seen.size, issues: Object.values(findings).flat().slice(0, 100) };
}
