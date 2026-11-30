import yauzl from "yauzl";
import { entryIsDirectory, ZIP_LIMITS } from "../imports/zip.mjs";

const MAX_DEFAULT_BYTES = 256 * 1024;
const DEFAULT_FILE = /^config\.(?:json|ya?ml)$/;
const DESCRIPTOR_FILES = new Set(["plugin.yml", "paper-plugin.yml"]);

function openJar(buffer) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, {
      lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true,
    }, (error, zip) => error ? reject(error) : resolve(zip));
  });
}

function findUniqueEntry(zip, file) {
  return new Promise((resolve, reject) => {
    let found;
    zip.once("error", reject);
    zip.once("end", () => resolve(found));
    zip.on("entry", entry => {
      if (entry.fileName === file) {
        if (found) { reject(new Error("Ambiguous bundled default")); return; }
        found = entry;
      }
      zip.readEntry();
    });
    zip.readEntry();
  });
}

function openEntry(zip, entry) {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => error ? reject(error) : resolve(stream));
  });
}

async function readJarText(jarBuffer, file) {
  if (!Buffer.isBuffer(jarBuffer)) return null;
  let zip;
  try {
    zip = await openJar(jarBuffer);
    if (zip.entryCount > ZIP_LIMITS.maxEntries) return null;
    const entry = await findUniqueEntry(zip, file);
    if (!entry || entryIsDirectory(entry) || entry.uncompressedSize > MAX_DEFAULT_BYTES ||
        (entry.generalPurposeBitFlag & 1) !== 0 || ![0, 8].includes(entry.compressionMethod)) return null;
    const fileType = (entry.externalFileAttributes >>> 16) & 0xf000;
    if (fileType !== 0 && fileType !== 0x8000) return null;
    const stream = await openEntry(zip, entry);
    let size = 0;
    const chunks = [];
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > MAX_DEFAULT_BYTES) return null;
      chunks.push(chunk);
    }
    if (size !== entry.uncompressedSize) return null;
    return new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    return null;
  } finally {
    zip?.close();
  }
}

// The caller supplies the same JAR bytes whose SHA-256 matched the installation record.
// Only a root entry with the same literal filename can provide static settings provenance.
export async function readPluginSettingsDefaults({ jarBuffer, file }) {
  return DEFAULT_FILE.test(file ?? "") ? readJarText(jarBuffer, file) : null;
}

export async function readPluginSettingsDescriptor({ jarBuffer, file }) {
  return DESCRIPTOR_FILES.has(file) ? readJarText(jarBuffer, file) : null;
}
