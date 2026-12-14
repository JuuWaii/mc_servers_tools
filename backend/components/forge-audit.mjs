// Only conclusions supported by the selected server descriptor can leave the
// worker. Never pass through arbitrary version strings or Maven qualifiers.
import { cycles } from './component-audit-cycles.mjs';

export const validModId = id => typeof id === 'string' && /^[a-z][a-z0-9_]{1,63}$/.test(id) &&
  !/^(?:[a-f0-9]{32,64}|(?:ghp_|github_pat_|sk_)[a-z0-9_]{16,})$/.test(id);

function version(raw) {
  if (typeof raw !== 'string' || raw.length > 80) return null;
  const parts = raw.split('.');
  if (parts.length > 8 || !parts.every(n => /^(?:0|[1-9][0-9]{0,8})$/.test(n))) return null;
  return parts.map(Number);
}

function compare(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const delta = (a[i] ?? 0) - (b[i] ?? 0);
    if (delta) return delta;
  }
  return 0;
}

// A bare Maven version is not an exact requirement. Only decide proper
// numeric restrictions, including [exact] and ordered disjoint unions.
function range(raw) {
  if (raw === undefined || raw === '' || raw === '*') return { matches: () => true };
  if (typeof raw !== 'string' || raw.length > 128 || /[^0-9.,()[\] ]/.test(raw) || raw.includes('..')) return null;
  let rest = raw.trim();
  const intervals = [];
  while (rest) {
    const part = /^([[(])([0-9., ]+)([\])])/.exec(rest);
    if (!part || intervals.length === 8) return null;
    const left = part[1] === '[', right = part[3] === ']';
    const bounds = part[2].split(',').map(n => n.trim());
    if (bounds.length > 2 || (bounds.length === 1 && !(left && right))) return null;
    const lower = bounds[0], upper = bounds.at(-1);
    const lo = version(lower), hi = version(upper);
    if ((!lo && (left || lower !== '')) || (!hi && (right || upper !== '')) || (!lo && !hi)) return null;
    if (lo && hi) {
      const order = compare(lo, hi);
      if (order > 0 || (order === 0 && !(left && right))) return null;
    }
    const prev = intervals.at(-1);
    if (prev && (!prev.hi || !lo || compare(prev.hi, lo) > 0)) return null;
    intervals.push({ lo, hi, left, right });
    rest = rest.slice(part[0].length).trim();
    if (!rest) break;
    if (!rest.startsWith(',')) return null;
    rest = rest.slice(1).trim();
    if (!rest) return null;
  }
  if (!intervals.length) return null;
  function matches(actual) {
    if (!actual) return null;
    return intervals.some(({ lo, hi, left, right }) =>
      (!lo || (left ? compare(actual, lo) >= 0 : compare(actual, lo) > 0)) &&
      (!hi || (right ? compare(actual, hi) <= 0 : compare(actual, hi) < 0)));
  }
  return { display: raw.trim(), matches };
}

function dependency(rule, core) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return null;
  if (rule.side === 'CLIENT') return false;
  const side = rule.side === undefined ? 'BOTH' : rule.side;
  if (!['SERVER', 'BOTH'].includes(side)) return null;
  let type;
  if (core === 'forge') {
    if (typeof rule.mandatory !== 'boolean' || rule.type !== undefined) return null;
    type = rule.mandatory ? 'required' : 'optional';
  } else {
    if (rule.mandatory !== undefined) return null;
    type = rule.type === undefined ? 'required' : typeof rule.type === 'string' && rule.type.toLowerCase();
    if (type === 'discouraged') return false;
  }
  if (!['required', 'optional', 'incompatible'].includes(type) || !validModId(rule.modId)) return null;
  const order = rule.ordering === undefined ? 'NONE' : rule.ordering;
  if (!['BEFORE', 'AFTER', 'NONE'].includes(order)) return null;
  return { id: rule.modId, type, order, constraint: range(rule.versionRange) };
}

export function auditForgeMetadata({ records, core, gameVersion, loaderVersion, complete }) {
  const findings = { duplicate: [], breaks: [], missing: [], version: [], cycle: [], uncertain: [] };
  const seen = new Set();
  let incomplete = !complete;
  function issue(kind, modId, dependency, required, found) {
    if (!validModId(modId) || (dependency !== undefined && !validModId(dependency))) {
      incomplete = true;
      return;
    }
    const key = [kind, modId, dependency].join(':');
    if (seen.has(key)) return;
    seen.add(key);
    if (kind === 'uncertain') incomplete = true;
    if (findings[kind].length < 100) findings[kind].push({ kind, modId, ...(dependency && { dependency }),
      ...(required && { required }), ...(found && { found: found.join('.') }) });
  }

  const builtin = new Map([['minecraft', version(gameVersion)], [core, version(loaderVersion)]]);
  const providers = new Map(), graph = new Map(), clients = new Set();
  records.sort((a, b) => a.modId < b.modId ? -1 : a.modId > b.modId ? 1 : 0);
  for (const record of records) {
    const id = record.modId;
    if (record.clientOnly) { clients.add(id); continue; }
    if (record.versionUnknown) incomplete = true;
    if (record.uncertain) issue('uncertain', id);
    if (providers.has(id) || builtin.has(id)) {
      issue('duplicate', id);
      providers.set(id, null);
    } else providers.set(id, record);
  }

  function verify(owner, id, constraint, found, type, certain) {
    const matches = constraint ? constraint.matches(found) : null;
    const expected = type !== 'incompatible';
    if (matches === expected) return;
    // Forge's 1.21.1 support matrix can also accept 1.21-era dependencies.
    // Do not claim a mismatch if the alternate version would satisfy it.
    const alternate = gameVersion === '1.21.1' && (id === 'minecraft' ? '1.21'
      : core === 'forge' && (id === 'forge' ? '51.0.33' : id === 'javafml' && '51'));
    const unknown = matches === null || !certain || (alternate && constraint.matches(version(alternate)));
    issue(unknown ? 'uncertain' : expected ? 'version' : 'breaks', owner, id, constraint?.display, found);
  }

  for (const [owner, record] of providers) {
    if (!record) continue;
    if (record.language) {
      const { modId, versionRange } = record.language;
      verify(owner, modId, range(versionRange), builtin.get(core)?.slice(0, 1) ?? null, 'required', true);
    }
    for (const raw of record.needs) {
      const rule = dependency(raw, core);
      if (rule === false) continue;
      if (!rule) { issue('uncertain', owner); continue; }
      const { id, type, order, constraint } = rule;
      const target = providers.get(id);
      if (target === null || id === owner) { issue('uncertain', owner, id); continue; }
      if (builtin.has(id)) {
        verify(owner, id, constraint, builtin.get(id), type, true);
      } else if (!target) {
        if (type === 'required') {
          const missing = complete && !clients.has(id) && constraint;
          issue(missing ? 'missing' : 'uncertain', owner, id, constraint?.display);
        }
      } else {
        // Optional dependencies can constrain an installed version, never
        // require installation. Only hard, explicit order contributes edges.
        verify(owner, id, constraint, version(target.version), type, complete);
        if (!complete || type !== 'required' || order === 'NONE' || !constraint) continue;
        const [from, to] = order === 'BEFORE' ? [owner, id] : [id, owner];
        if (!graph.has(from)) graph.set(from, new Set());
        graph.get(from).add(to);
      }
    }
  }
  cycles(graph, modId => issue('cycle', modId));
  return { incomplete, issuesTotal: seen.size, issues: Object.values(findings).flat().slice(0, 100) };
}
