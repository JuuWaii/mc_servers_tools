// Only an explicit local administrator request reaches this worker. Inspect the
// bytes, never infer the CPU from a directory name or invoke a class loader.
import { macBufferArchitectures } from '../runtime/mac-binary.js';
import { charge, inspectArchive } from './component-audit-jar.mjs';

const library = name => /\.(?:dylib|jnilib)$/i.test(name);
const embedded = name => /\.jar$/i.test(name);
const wanted = name => library(name) || embedded(name);

// The outer JAR is useful for locating a replacement. Never disclose its
// parent, the paths of members, arbitrary manifest text, or control characters.
function label(name) {
  const stem = name.slice(0, -4).normalize('NFC');
  return /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._+@()[\]-]{0,119}$/u.test(stem) && !stem.includes('..') ? stem : null;
}

async function collect(source, size, budget, result, nested) {
  await inspectArchive(source, size, budget, wanted, async (entries, read) => {
    for (const [name, entry] of entries) {
      if (embedded(name)) {
        if (nested) { result.partial = true; continue; }
        try {
          charge(budget, 'children', 1);
          const jar = await read(entry, true);
          await collect(jar, jar.length, budget, result, true);
        } catch { result.partial = true; }
        continue;
      }
      // A damaged entry is not evidence for either CPU. Keep trustworthy
      // findings from its neighbours but do not classify the JAR as complete.
      try {
        const cpus = macBufferArchitectures(await read(entry, true));
        if (cpus?.length === 2) result.universal++;
        else if (cpus?.[0] === 'arm64') result.arm++;
        else if (cpus?.[0] === 'x86_64') result.intel++;
        else result.unknown++;
      } catch { result.unknown++; }
    }
  });
}

export async function inspectMacJar(fd, size, scan, name) {
  const item = { name: label(name), intel: 0, arm: 0, universal: 0, unknown: 0, partial: false };
  await collect(fd, size, scan.budget, item, false);
  if (item.unknown) item.partial = true;
  if (item.partial) scan.complete = false;
  if (item.partial || item.intel || item.arm || item.universal) scan.records.push(item);
  return true; // A readable Java-only archive has no native library to list.
}

function classify(item) {
  if (item.partial) return 'uncertain';
  if (item.universal || (item.intel && item.arm)) return 'both';
  return item.arm ? 'armOnly' : 'intelOnly';
}

export function summarizeMacLibraries({ records, complete }) {
  const totals = { intelOnly: 0, armOnly: 0, both: 0, uncertain: 0 };
  const rank = { intelOnly: 0, uncertain: 1, armOnly: 2, both: 3 };
  const issues = records.map(item => {
    const group = classify(item);
    totals[group]++;
    return { ...item, group };
  });
  issues.sort((a, b) => rank[a.group] - rank[b.group] || (a.name ?? '').localeCompare(b.name ?? ''));
  return { totals, issues, issuesTotal: issues.length, incomplete: !complete };
}
