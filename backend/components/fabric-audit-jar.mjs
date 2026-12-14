import { charge, check, inspectArchive } from './component-audit-jar.mjs';

const descriptor = 'fabric.mod.json';
const utf8 = new TextDecoder('utf-8', { fatal: true });

// Bound object expansion before JSON.parse. A tiny descriptor can otherwise
// turn into tens of thousands of arrays, even in ignored custom metadata.
function readRecord(bytes, nested, budget) {
  const text = utf8.decode(bytes);
  let depth = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted && c === '\\') { i++; continue; }
    if (c === '"') quoted = !quoted;
    if (quoted) continue;
    if (c === '{' || c === '[') {
      check(++depth <= 64);
      charge(budget, 'nodes', 1);
    } else if (c === '}' || c === ']') depth--;
    else if (c === ',' || c === ':') charge(budget, 'nodes', 1);
  }
  const record = JSON.parse(text);
  check(record?.schemaVersion === 1 && typeof record.id === 'string' && /^[a-z][a-z0-9_-]{1,63}$/.test(record.id) &&
    typeof record.version === 'string' && record.version.trim().length > 0 && record.version.length <= 128 &&
    (record.environment === undefined || (typeof record.environment === 'string' &&
      ['', '*', 'server', 'client'].includes(record.environment.toLowerCase()))));
  // JSON.parse creates own data properties even for "__proto__". Never merge
  // untrusted properties into the scan context or use them for bookkeeping.
  record.__nested = nested;
  return record;
}

function nestedName(name) {
  return typeof name === 'string' && name.length <= 512 && name.endsWith('.jar') &&
    !/[\\:\x00-\x1f\x7f]/.test(name) && name.split('/').every(p => p && p !== '.' && p !== '..');
}

export async function inspectFabricJar(source, size, scan, depth = 0) {
  const wanted = name => name === descriptor || name.endsWith('.jar');
  return inspectArchive(source, size, scan.budget, wanted, async (relevant, read) => {
    const main = relevant.get(descriptor);
    if (!main) return false;
    const record = readRecord(await read(main), depth !== 0, scan.budget);
    scan.records.push(record);
    // Fabric Loader checks the parent's environment before visiting its jars.
    if (record.environment?.toLowerCase() === 'client' || record.jars === undefined) return true;
    if (!Array.isArray(record.jars) || record.jars.length > 256 || (depth >= 3 && record.jars.length)) {
      scan.complete = false;
      return true;
    }
    const seen = new Set();
    for (const declared of record.jars) {
      if (!scan.budget.children) { scan.complete = false; break; }
      const name = declared?.file;
      if (!nestedName(name) || !relevant.has(name)) {
        scan.complete = false;
        continue;
      }
      if (seen.has(name)) continue;
      seen.add(name);
      try {
        charge(scan.budget, 'children', 1);
        const data = await read(relevant.get(name), true);
        // A plain Java library without fabric.mod.json supplies no mod id.
        await inspectFabricJar(data, data.length, scan, depth + 1);
      } catch {
        scan.complete = false;
      }
    }
    return true;
  });
}
