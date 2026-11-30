/**
 * Read-only JAR metadata inspection (no execution, no class loading).
 *
 * Determines loader/kind from known metadata files instead of trusting file
 * extensions: fabric.mod.json, META-INF/mods.toml, META-INF/neoforge.mods.toml,
 * plugin.yml / paper-plugin.yml. Unknown jars are reported as unknown and need
 * explicit user confirmation.
 */

import { readEntryBuffer } from "../imports/zip.mjs";

const MAX_META = 256 * 1024;

function parseToml(text) {
  const out = {};
  const modId = text.match(/^\s*modId\s*=\s*["']([^"']+)["']/m);
  const version = text.match(/^\s*version\s*=\s*["']([^"']+)["']/m);
  const loaderVersion = text.match(/^\s*loaderVersion\s*=\s*["']([^"']+)["']/m);
  if (modId) out.modId = modId[1];
  if (version) out.version = version[1];
  if (loaderVersion) out.loaderVersion = loaderVersion[1];
  out.dependencies = [...text.matchAll(/\[\[dependencies\.[^\]]+\]\]([\s\S]*?)(?=\[\[|$)/g)].map((m) => {
    const block = m[1];
    const id = block.match(/modId\s*=\s*["']([^"']+)["']/);
    const mandatory = block.match(/mandatory\s*=\s*(true|false)/i);
    return { id: id?.[1] ?? null, mandatory: mandatory ? mandatory[1].toLowerCase() === "true" : null };
  });
  return out;
}

function parseYamlLite(text) {
  const out = {};
  for (const key of ["name", "version", "main", "api-version"]) {
    const m = text.match(new RegExp(`^\\s*${key}\\s*:\\s*["']?([^"'\\n]+)["']?`, "m"));
    if (m) out[key.replace("-", "_")] = m[1].trim();
  }
  return out;
}

async function readFirst(jarPath, names) {
  for (const name of names) {
    try {
      const buf = await readEntryBuffer(jarPath, name, MAX_META);
      return { name, text: buf.toString("utf8") };
    } catch (e) {
      if (e.code === "MRPACK_INDEX_MISSING" || e.code === "ARCHIVE_ENTRY_MISSING") continue;
      // Invalid metadata is a finding, not a silent skip.
      return { name, error: e };
    }
  }
  return null;
}

export async function inspectJar(jarPath) {
  const fabric = await readFirst(jarPath, ["fabric.mod.json"]);
  if (fabric?.text) {
    try {
      const j = JSON.parse(fabric.text);
      return {
        format: "fabric",
        loader: "fabric",
        kind: "mod",
        id: j.id ?? null,
        version: j.version ?? null,
        environment: j.environment ?? "*",
        dependencies: j.depends ?? {},
        metadataFile: fabric.name,
      };
    } catch (e) {
      return { format: "invalid", loader: null, kind: null, error: e.message, metadataFile: fabric.name };
    }
  }
  const neo = await readFirst(jarPath, ["META-INF/neoforge.mods.toml"]);
  if (neo?.text) {
    return { format: "neoforge", loader: "neoforge", kind: "mod", ...parseToml(neo.text), metadataFile: neo.name };
  }
  const forge = await readFirst(jarPath, ["META-INF/mods.toml", "META-INF/MANIFEST.MF"]);
  if (forge?.text && forge.name.endsWith("mods.toml")) {
    return { format: "forge", loader: "forge", kind: "mod", ...parseToml(forge.text), metadataFile: forge.name };
  }
  const bukkit = await readFirst(jarPath, ["paper-plugin.yml", "plugin.yml"]);
  if (bukkit?.text) {
    return { format: "bukkit", loader: "bukkit", kind: "plugin", ...parseYamlLite(bukkit.text), metadataFile: bukkit.name };
  }
  return { format: "unknown", loader: null, kind: null, metadataFile: null };
}
