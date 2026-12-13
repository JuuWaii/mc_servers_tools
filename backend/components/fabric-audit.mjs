// Static schema-1 server checks. No class loading, recursive dependency solver,
// or assumption that a nested IF_POSSIBLE mod will actually be selected.
const MAX_RECORDS = 4096;
const MAX_ALIASES = 16384;
const MAX_RULES = 32768;
const MAX_TERMS = 32768;
const MAX_COMPARISONS = 131072;
const MAX_ISSUES = 100;

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const field = (obj, key) => Object.getOwnPropertyDescriptor(obj, key)?.value;
// Even a syntactically valid identifier can resemble a credential or UUID.
const validId = id => typeof id === 'string' && id.length <= 64 && /^[a-z][a-z0-9_-]{1,63}$/.test(id) &&
  !/^(?:[a-f0-9]{32,64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|(?:ghp_|github_pat_|sk-)[a-z0-9_-]{16,})$/.test(id);
const numeric = part => /^(?:0|[1-9][0-9]*)$/.test(part);

// Fabric's numeric components are Java ints, padded with zeroes for comparison.
// An empty prerelease ("1.21-") sorts before every prerelease of that version.
function version(raw) {
  if (typeof raw !== 'string' || !raw.length || raw.length > 96) return null;
  const [main, build, extra] = raw.split('+');
  if (extra !== undefined || (build !== undefined && !/^[a-zA-Z0-9.-]+$/.test(build))) return null;
  const dash = main.indexOf('-');
  const parts = (dash < 0 ? main : main.slice(0, dash)).split('.');
  if (parts.length > 8 || !parts.every(p => /^[0-9]{1,10}$/.test(p) && Number(p) <= 2147483647)) return null;
  const numbers = parts.map(Number);
  const pre = dash < 0 ? null : dash === main.length - 1 ? [] : main.slice(dash + 1).split('.');
  if (pre && !pre.every(p => /^[a-zA-Z0-9-]+$/.test(p))) return null;
  // Reconstruct only short release numbers. Never copy mod-supplied suffixes.
  const display = !pre && build === undefined && numbers.length <= 4 && numbers.every(n => n < 1000000)
    ? numbers.join('.') : undefined;
  return { numbers, pre, display };
}

function compare(a, b) {
  for (let i = 0; i < Math.max(a.numbers.length, b.numbers.length); i++) {
    const delta = (a.numbers[i] ?? 0) - (b.numbers[i] ?? 0);
    if (delta) return delta;
  }
  if (!a.pre || !b.pre) return Number(!a.pre) - Number(!b.pre);
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i];
    if (x === y) continue;
    const nx = numeric(x), ny = numeric(y);
    if (nx !== ny) return nx ? -1 : 1;
    if (nx && x.length !== y.length) return x.length - y.length;
    return x < y ? -1 : 1;
  }
  return a.pre.length - b.pre.length;
}

function term(token) {
  if (token === '*') return { op: '*', display: '*' };
  const op = /^(?:>=|<=|[=><~^])/.exec(token)?.[0] ?? '';
  const raw = token.slice(op.length);
  const wildcard = /^([0-9]+(?:\.[0-9]+)?)(?:\.[xX*])+$/.exec(raw);
  if (wildcard && op !== '' && op !== '=') return null;
  const ref = version(wildcard ? wildcard[1] : raw);
  if (!ref) return null;
  const display = ref.display && op + ref.display + (wildcard ? '.x' : '');
  return { op: wildcard ? 'prefix' : op || '=', ref, display };
}

// Space-separated terms are AND; distinct array entries are OR. Unsupported
// expressions stay unknown, including opaque non-semantic version strings.
function predicate(value, budget) {
  const alternatives = Array.isArray(value) ? value : [value];
  if (!alternatives.length || alternatives.length > 16) return null;
  const ranges = [];
  let count = 0;
  for (let i = 0; i < alternatives.length; i++) {
    const raw = field(alternatives, i);
    if (typeof raw !== 'string' || raw.length > 128 || /[^a-zA-Z0-9 .+*<>=~^-]/.test(raw)) return null;
    const tokens = raw.split(' ').filter(Boolean);
    if (!tokens.length || tokens.length > 8) return null;
    budget.terms -= tokens.length;
    if (budget.terms < 0) return null;
    const terms = tokens.map(term);
    if (terms.includes(null)) return null;
    ranges.push(terms);
    count += terms.length;
  }
  const parts = ranges[0];
  const display = ranges.length === 1 && parts.every(t => t.display) ? parts.map(t => t.display).join(' ') : '';
  return { ranges, count, display: display.length <= 48 ? display : '' };
}

function matchesTerm({ op, ref }, actual, majorOnly) {
  if (op === '*') return true;
  if (!actual) return null;
  const [major, minor = 0] = actual.numbers;
  const sameMajor = major === ref.numbers[0];
  if (op === 'prefix') {
    if (majorOnly && sameMajor && ref.numbers.length > 1) return null;
    return ref.numbers.every((n, i) => n === (actual.numbers[i] ?? 0));
  }
  const cmp = compare(actual, ref);
  // The Java feature number only gives a lower bound inside that major.
  if (majorOnly && sameMajor) {
    if (cmp < 0 || op === '~') return null;
    if (cmp === 0 && (op === '=' || op === '>' || op === '<=')) return null;
  }
  switch (op) {
    case '=': return cmp === 0;
    case '>': return cmp > 0;
    case '>=': return cmp >= 0;
    case '<': return cmp < 0;
    case '<=': return cmp <= 0;
    case '^': return cmp >= 0 && sameMajor;
    case '~': return cmp >= 0 && sameMajor && minor === (ref.numbers[1] ?? 0);
  }
}

function matches(rule, candidate) {
  let result = false;
  for (const terms of rule.ranges) {
    let match = true;
    for (const part of terms) {
      const ok = matchesTerm(part, candidate.version, candidate.majorOnly);
      if (ok === false) { match = false; break; }
      if (ok === null) match = null;
    }
    if (match === true) return true;
    if (match === null) result = null;
  }
  return result;
}

export function auditFabricMetadata({ records, gameVersion, loaderVersion, javaMajor, complete }) {
  const roots = new Map();
  const providers = new Map();
  const disabled = new Map();
  const disabledAliases = new Set();
  let covered = complete === true && Array.isArray(records) && records.length <= MAX_RECORDS;
  let incomplete = !covered;
  let issuesTotal = 0;
  // Keep the highest-priority rows even when a large pack has many notices.
  const buckets = { duplicate: [], missing: [], breaks: [], version: [], 'client-only': [], uncertain: [] };
  function issue(kind, modId, dependency, required, found) {
    if (kind === 'uncertain') incomplete = true;
    issuesTotal++;
    if (buckets[kind].length >= MAX_ISSUES) return;
    const row = { kind, modId };
    if (dependency) row.dependency = dependency;
    if (required) row.required = required;
    if (found) row.found = found;
    buckets[kind].push(row);
  }

  function add(index, id, candidate) {
    if (!index.has(id)) index.set(id, []);
    index.get(id).push(candidate);
  }
  const game = version(gameVersion);
  // Snapshot and prerelease game names may be normalized by the game provider.
  add(providers, 'minecraft', { version: game?.display ? game : null });
  add(providers, 'fabricloader', { version: version(loaderVersion) });
  add(providers, 'java', { version: Number.isSafeInteger(javaMajor) && javaMajor > 0
    ? version(String(javaMajor)) : null, majorOnly: true });

  let aliasesLeft = MAX_ALIASES;
  for (let i = 0; Array.isArray(records) && i < Math.min(records.length, MAX_RECORDS); i++) {
    const mod = field(records, i);
    if (!object(mod)) { covered = false; continue; }
    const id = field(mod, 'id');
    const nested = field(mod, '__nested');
    const env = field(mod, 'environment');
    const environment = env === undefined ? '*' : typeof env === 'string' && env.length <= 6 && env.toLowerCase();
    if (field(mod, 'schemaVersion') !== 1 || !validId(id) || typeof nested !== 'boolean' ||
        !['*', '', 'client', 'server'].includes(environment)) {
      covered = false;
      continue;
    }
    const raw = field(mod, 'version');
    if (typeof raw !== 'string' || !raw.length) { covered = false; continue; }
    const candidate = { version: version(raw), nested };
    if (environment === 'client') {
      if (!nested) issue('client-only', id);
      add(disabled, id, candidate);
    } else {
      add(providers, id, candidate);
      if (!nested) {
        if (!roots.has(id)) roots.set(id, mod);
        else if (roots.get(id)) { issue('duplicate', id); roots.set(id, null); }
      }
    }
    const aliases = field(mod, 'provides');
    if (aliases === undefined) continue;
    if (!Array.isArray(aliases) || aliases.length > 256 || aliases.length > aliasesLeft) {
      covered = false;
      continue;
    }
    aliasesLeft -= aliases.length;
    const unique = new Set();
    for (let j = 0; j < aliases.length; j++) unique.add(field(aliases, j));
    for (const alias of unique) {
      if (!validId(alias)) covered = false;
      else if (environment === 'client') disabledAliases.add(alias);
      else if (alias !== id) add(providers, alias, candidate);
    }
  }
  if (!covered) incomplete = true;

  const budget = { terms: MAX_TERMS, comparisons: MAX_COMPARISONS };
  function check(modId, dependency, rule, breaks) {
    const active = providers.get(dependency);
    const candidates = active ?? disabled.get(dependency);
    const report = (kind, found) => issue(kind, modId, dependency, rule?.display, found);
    if (!rule) return report('uncertain');
    if (!candidates) {
      if (!breaks) report(covered && !disabledAliases.has(dependency) ? 'missing' : 'uncertain');
      return;
    }
    if (!active && breaks) return;
    const cost = rule.count * candidates.length;
    if (candidates.length > 32 || budget.comparisons < cost) return report('uncertain');
    budget.comparisons -= cost;
    const results = candidates.map(candidate => matches(rule, candidate));
    // Schema 1: Loader softens a dependency satisfied only by an environment-
    // disabled mod. This does not make it a server provider for breaks.
    if (!active) {
      if (!results.includes(true)) report('uncertain');
      return;
    }
    if (results.every(value => value === !breaks)) return;
    // A nested candidate may never be loaded, and competing versions require
    // solving the whole pack. Neither is evidence of a definite conflict.
    if (candidates.length !== 1 || candidates[0].nested || results[0] === null || (!breaks && !covered)) {
      return report('uncertain');
    }
    report(breaks ? 'breaks' : 'version', candidates[0].version?.display);
  }

  let rulesLeft = MAX_RULES;
  mods: for (const [id, mod] of roots) {
    if (!mod) continue;
    for (const kind of ['depends', 'breaks']) {
      const rules = field(mod, kind);
      if (rules === undefined) continue;
      if (!object(rules)) { issue('uncertain', id); continue; }
      let count = 0;
      for (const dep in rules) {
        if (!Object.hasOwn(rules, dep)) continue;
        if (!rulesLeft--) { incomplete = true; break mods; }
        if (++count > 4096) { incomplete = true; break; }
        if (!validId(dep)) { incomplete = true; continue; }
        const rule = predicate(field(rules, dep), budget);
        if (budget.terms < 0) { incomplete = true; break mods; }
        check(id, dep, rule, kind === 'breaks');
      }
    }
  }
  return { issues: Object.values(buckets).flat().slice(0, MAX_ISSUES), issuesTotal, incomplete };
}
