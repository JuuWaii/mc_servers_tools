import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { SOURCE_CATALOG } from "./catalog.mjs";

const HASH_LENGTHS = { md5: 32, sha1: 40, sha256: 64, sha512: 128 };
const MAX_METADATA = 8 * 1024 * 1024;
const MAX_RECORDS = 200;
const ARCHIVES = {
  mrpack: "Modrinth 整合包归档",
  "server-zip": "服务端 ZIP 归档",
};

function digest(value, name) {
  return typeof value === "string" && value.length === HASH_LENGTHS[name] && /^[a-f0-9]+$/i.test(value)
    ? value.toLowerCase() : null;
}

function hashes(input, algorithms) {
  const output = {};
  for (const algorithm of algorithms) {
    const value = digest(input?.[algorithm], algorithm);
    if (value) output[algorithm] = value;
  }
  return output;
}

function sourceFor(value) {
  if (typeof value !== "string") return null;
  return Object.hasOwn(SOURCE_CATALOG, value) || value === "local" ? value : null;
}

function sourceHost(source, raw) {
  try {
    const url = new URL(raw);
    if (url.protocol === "https:" && !url.username && !url.password && !url.port &&
        (SOURCE_CATALOG[source]?.hosts?.includes(url.hostname) ||
         source === "purpur" && ["purpurmc.org", "cdn.purpurmc.org"].includes(url.hostname))) return url.hostname;
  } catch { /* source host is optional */ }
  return null;
}

const validName = value => typeof value === "string" && /^[\p{L}\p{N} ._+()[\]@-]{1,180}$/u.test(value) &&
  value !== "." && value !== ".." ? value : null;
const versionLabel = value => typeof value === "string" && /^[a-z0-9._+-]{1,90}$/i.test(value) ? value : null;
const size = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const instant = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const timestamp = value => typeof value === "string" ? instant(Date.parse(value)) : null;

function coreRecord(receipt, metadata) {
  const sha256 = digest(receipt?.artifactSha256, "sha256");
  if (!sha256) return null;
  const source = sourceFor(receipt.provider);
  const host = sourceHost(source, receipt.artifactSourceUrl);
  const meta = metadata?.artifact;
  const matched = metadata?.source === source && meta?.sha256 === sha256 &&
    metadata.gameVersion === receipt.gameVersion && meta?.size === receipt.artifactSize &&
    host !== null && meta.url === receipt.artifactSourceUrl;
  const publisher = matched ? hashes(meta.upstreamHashes, SOURCE_CATALOG[source].hashAlgos) : {};
  if (publisher.sha256 && publisher.sha256 !== sha256) delete publisher.sha256;
  if (publisher.sha1 && receipt.artifactSha1 && publisher.sha1 !== digest(receipt.artifactSha1, "sha1")) delete publisher.sha1;
  return {
    kind: "core", name: (matched && validName(meta.fileName)) || (["forge", "neoforge"].includes(source) ? "加载器启动清单" : "server.jar"),
    source, host, version: versionLabel(receipt.gameVersion), size: size(receipt.artifactSize),
    recordedAtMs: instant(receipt.createdAtMs), hashes: { ...publisher, sha256 },
    verification: Object.keys(publisher).length ? "publisher" : "recorded",
  };
}

function componentRecord(entry) {
  const sha256 = digest(entry?.sha256, "sha256");
  if (!sha256) return null;
  const source = sourceFor(entry.source);
  const host = sourceHost(source, entry.artifact?.url);
  const publisher = hashes(entry.artifact?.hashes, ["sha1", "sha512"]);
  const verified = source === "modrinth" && host && entry.unverified === false &&
    digest(entry.artifact?.hashes?.sha256, "sha256") === sha256 && publisher.sha1 && publisher.sha512;
  return {
    kind: "component", name: validName(entry.file) || "组件文件",
    ...(typeof entry.id === "string" && /^[a-z0-9._:@+-]{1,180}$/i.test(entry.id) ? { componentId: entry.id } : {}),
    source, host, version: versionLabel(entry.version), size: size(entry.size),
    recordedAtMs: timestamp(entry.updatedAt ?? entry.installedAt), hashes: { ...(verified ? publisher : {}), sha256 },
    verification: verified ? "publisher" : entry.unverified === true ? "unverified" : "recorded",
  };
}

function archiveRecord(metadata) {
  const from = metadata?.source;
  const sha256 = digest(from?.sha256, "sha256");
  if (!sha256 || typeof from.kind !== "string" || !Object.hasOwn(ARCHIVES, from.kind)) return null;
  return {
    kind: "archive", name: ARCHIVES[from.kind], source: null, host: null, version: versionLabel(metadata.versionId),
    size: size(from.size), recordedAtMs: timestamp(metadata.importedAt), hashes: { sha256 }, verification: "recorded",
  };
}

function installerRecord(metadata) {
  const artifact = metadata?.installer;
  const sha256 = digest(artifact?.sha256, "sha256");
  const sha1 = digest(artifact?.upstreamHashes?.sha1, "sha1");
  const source = metadata?.source;
  const host = sourceHost(source, artifact?.url);
  if (metadata?.schemaVersion !== 1 || metadata.status !== "staged-not-executed" ||
      !["forge", "neoforge"].includes(source) || !sha256 || !sha1 || !host) return null;
  return {
    kind: "installer", name: validName(artifact.fileName) || "加载器安装器",
    source, host, version: null, size: size(artifact.size), recordedAtMs: timestamp(metadata.stagedAt),
    hashes: { sha256, sha1 }, verification: "publisher",
  };
}

// The caller passes a canonical manager-owned instance root. Read fixed
// receipts only, bounded and no-follow. Never open an artifact path in a receipt.
export async function readDownloadMetadata(root, ...segments) {
  const path = join(root, ...segments);
  let fd;
  try {
    const candidate = await lstat(path);
    if (!candidate.isFile() || candidate.nlink !== 1 || candidate.size > MAX_METADATA ||
        await realpath(path) !== path) return { unavailable: true };
    fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = await fd.stat();
    if (before.dev !== candidate.dev || before.ino !== candidate.ino || before.size !== candidate.size || before.nlink !== 1) {
      return { unavailable: true };
    }
    const buffer = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await fd.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) return { unavailable: true };
      offset += bytesRead;
    }
    const after = await fd.stat();
    if (before.mtimeMs !== after.mtimeMs || after.size !== before.size || after.nlink !== 1 ||
        await realpath(path) !== path) return { unavailable: true };
    const data = JSON.parse(buffer.toString("utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? { data } : { unavailable: true };
  } catch (error) {
    return error.code === "ENOENT" ? {} : { unavailable: true };
  } finally {
    await fd?.close().catch(() => {});
  }
}

export async function instanceDownloadRecords({ dataDir, instance, coreReceipts }) {
  const receipt = coreReceipts?.getActive(instance.id);
  const base = await realpath(dataDir);
  const expected = join(base, "instances", instance.id);
  const root = await realpath(instance.rootDir).catch(() => null);
  const rootIsManaged = root === expected;
  const [core, components, archive, installer] = rootIsManaged
    ? await Promise.all([
        readDownloadMetadata(root, ".mc-core.json"),
        readDownloadMetadata(root, ".mc-components", "index.json"),
        readDownloadMetadata(root, ".mc-import.json"),
        readDownloadMetadata(root, ".mc-installer.json"),
      ])
    : [{ unavailable: true }, {}, {}, {}];
  const entries = components.data?.components;
  const componentEntries = entries && typeof entries === "object" && !Array.isArray(entries) ? entries : null;
  const items = [
    coreRecord(receipt, core.data), archiveRecord(archive.data), installerRecord(installer.data),
    ...Object.values(componentEntries ?? {}).map(componentRecord),
  ].filter(Boolean);
  const records = items.sort((a, b) => (b.recordedAtMs ?? 0) - (a.recordedAtMs ?? 0));
  return {
    instanceId: instance.id, records: records.slice(0, MAX_RECORDS), truncated: records.length > MAX_RECORDS,
    incomplete: Boolean(core.unavailable || components.unavailable || archive.unavailable || installer.unavailable || components.data && !componentEntries),
  };
}
