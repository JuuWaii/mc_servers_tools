import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { scanBudget } from './component-audit-jar.mjs';

const MiB = 1024 ** 2;
const changed = Symbol('changed');
const stat = path => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const safe = info => info.isFile() && info.nlink === 1n && info.uid === BigInt(process.getuid());
const same = (a, b) => a?.dev === b?.dev && a?.ino === b?.ino && a?.mode === b?.mode &&
  a?.ctimeNs === b?.ctimeNs && a?.mtimeNs === b?.mtimeNs && a?.size === b?.size && a?.nlink === b?.nlink;

function directory(path) {
  const info = stat(path);
  if (!info?.isDirectory() || info.uid !== BigInt(process.getuid()) || realpathSync(path) !== path) throw changed;
  return info;
}

// Check every managed path component, not just the final JAR. Directory
// membership and every candidate's identity must still match at publication.
function inventory(dataDir, instanceId, scan) {
  if (!stat(dataDir)?.isDirectory()) throw changed;
  const base = realpathSync(dataDir);
  const instances = join(base, 'instances');
  const root = join(instances, instanceId);
  const plugins = scan.kind === 'plugin' || (scan.kind === 'mac' && scan.versions.plugins);
  const folder = join(root, plugins ? 'plugins' : 'mods');
  const parents = [base, instances, root].map(path => ({ path, info: directory(path) }));
  const before = stat(folder) && directory(folder);
  function verifyRoot() {
    if (!stat(dataDir)?.isDirectory() || realpathSync(dataDir) !== base) throw changed;
    for (const { path, info } of parents) {
      const current = directory(path);
      if (info.dev !== current.dev || info.ino !== current.ino) throw changed;
    }
    if (!same(before, stat(folder))) throw changed;
  }
  const files = [];
  if (before) {
    const dir = opendirSync(folder);
    try {
      verifyRoot();
      let count = 0;
      for (let entry; (entry = dir.readSync());) {
        if (++count > 4096) { scan.complete = false; break; }
        const name = entry.name;
        const jar = scan.kind === 'mac' ? /\.jar$/i.test(name) : name.endsWith('.jar');
        if (name.startsWith('.') || !jar || entry.isDirectory()) continue;
        if (files.length >= 512) { scan.complete = false; break; }
        if (name.includes('\uFFFD')) { scan.complete = false; continue; }
        const path = join(folder, name);
        const info = stat(path);
        if (!info) throw changed;
        files.push({ path, info });
      }
    } finally {
      dir.closeSync();
    }
  }
  return {
    files, verifyRoot,
    verify() {
      verifyRoot();
      for (const file of files) if (!same(file.info, stat(file.path))) throw changed;
      verifyRoot();
    },
  };
}

async function inspect(file, verifyRoot, scan) {
  const { info, path } = file;
  const size = Number(info.size);
  if (!safe(info) || size < 22 || size > 256 * MiB || size > scan.remaining) return false;
  scan.remaining -= size;
  let fd;
  try {
    verifyRoot();
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const check = () => {
      const actual = fstatSync(fd, { bigint: true });
      if (!safe(actual) || !same(info, actual) || !same(info, stat(path))) throw changed;
    };
    verifyRoot();
    check();
    const recognized = await scan.inspectJar(fd, size, scan, scan.kind === 'mac' ? basename(path) : undefined);
    check();
    return recognized;
  } catch (error) {
    if (error === changed) throw error;
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function adapter(kind) {
  if (kind === 'mac') {
    const { inspectMacJar, summarizeMacLibraries } = await import('./mac-audit.mjs');
    return { inspectJar: inspectMacJar, analyze: summarizeMacLibraries };
  }
  if (kind === 'forge') {
    const { inspectForgeJar } = await import('./forge-audit-jar.mjs');
    const { auditForgeMetadata } = await import('./forge-audit.mjs');
    return { inspectJar: inspectForgeJar, analyze: auditForgeMetadata };
  }
  if (kind === 'plugin') {
    const { inspectPluginJar, auditPluginMetadata } = await import('./plugin-audit.mjs');
    return { inspectJar: inspectPluginJar, analyze: auditPluginMetadata };
  }
  if (kind !== 'fabric') throw new Error();
  const { inspectFabricJar } = await import('./fabric-audit-jar.mjs');
  const { auditFabricMetadata } = await import('./fabric-audit.mjs');
  return { inspectJar: inspectFabricJar, analyze: auditFabricMetadata };
}

async function run({ dataDir, instanceId, versions, kind }) {
  const { inspectJar, analyze } = await adapter(kind);
  const scan = { records: [], complete: true, remaining: 2048 * MiB, budget: scanBudget(),
    kind, versions, inspectJar };
  const snapshot = inventory(dataDir, instanceId, scan);
  let recognized = 0;
  for (const file of snapshot.files) {
    if (await inspect(file, snapshot.verifyRoot, scan)) recognized++;
    else scan.complete = false;
  }
  const result = analyze({ records: scan.records, ...versions, complete: scan.complete });
  snapshot.verify();
  const scanned = snapshot.files.length;
  return { scanned, recognized, skipped: scanned - recognized,
    ...(kind === 'fabric' && { nested: scan.records.length - recognized }),
    ...(kind === 'forge' && { declared: scan.records.length }),
    ...(kind === 'mac' && { totals: result.totals }),
    incomplete: !scan.complete || result.incomplete, issuesTotal: result.issuesTotal, issues: result.issues.slice(0, 100) };
}

try {
  parentPort.postMessage({ audit: await run(workerData) });
} catch (error) {
  // A failed scan discloses no paths, archive names or exception text.
  parentPort.postMessage({ changed: error === changed });
}
