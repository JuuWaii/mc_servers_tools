// Audit the shipped code (including future native dependencies) without
// executing a foreign-architecture slice on the build machine.
import fs from "node:fs";
import path from "node:path";
import { macArchitectures } from "../../backend/runtime/mac-binary.js";

export function nativeComponents(app, arch) {
  if (!["arm64", "x86_64"].includes(arch)) throw Error("Invalid native target");
  const required = new Set([
    "Contents/MacOS/mc001-shell",
    "Contents/MacOS/mc001-generation-rename",
    "Contents/Resources/runtime/node",
  ]);
  const files = [];
  function visit(dir) {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = path.relative(app, full);
      const info = fs.lstatSync(full);
      if (info.isDirectory()) {
        visit(full);
        continue;
      }
      if (!info.isFile()) throw Error("Unexpected entry in application: " + rel);
      const binary = macArchitectures(full);
      const executable = required.has(rel);
      if (executable && (info.mode & 0o111) === 0) throw Error("Not executable: " + rel);
      if (!executable && !/\.(dylib|node|so)$/.test(name) && (binary === null || info.size < 8)) continue;
      if (!binary?.includes(arch)) throw Error("Missing native " + arch + " code: " + rel);
      required.delete(rel);
      files.push({ path: rel, architectures: binary });
    }
  }
  visit(path.join(app, "Contents"));
  if (required.size) throw Error("Missing native file: " + [...required].join(", "));
  return files;
}
