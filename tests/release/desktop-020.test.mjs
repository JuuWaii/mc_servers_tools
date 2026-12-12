import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { VERSION } from "../../backend/core/config.js";
import { bundleVersion } from "../../desktop/shell/bundle-version.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const shell = path.join(root, "desktop/shell");
const json = file => JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));

test("bundle builds increase past legacy 0113, across patch, minor and major boundaries", () => {
  const lock = json("backend/package-lock.json");
  assert.equal(VERSION, json("backend/package.json").version);
  assert.equal(lock.version, VERSION);
  assert.equal(lock.packages[""].version, VERSION);
  const builds = ["0113", ...["0.2.0", "0.2.9", "0.2.10", "0.2.99", "0.3.0", "0.99.99", "1.0.0"].map(bundleVersion)];
  const numeric = value => value.split(".").reduce((sum, part, i) => sum + Number(part) * 100 ** (2 - i), 0);
  for (let i = 1; i < builds.length; i++) assert.ok(numeric(builds[i]) > numeric(builds[i - 1]));
  for (const invalid of ["0.01.2", "0.2.0-beta", "0.2.100", "0.100.0", "9886.0.0"]) {
    assert.throws(() => bundleVersion(invalid));
  }
});

const pins = json("desktop/shell/node-versions.json");
function fetchArchive(t, arch, cache) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mc001-runtime-check-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  return spawnSync("/bin/bash", ["-ec", 'source "$1/node-archive.sh"\nfetch_node "$2" "$3" "$1/node-versions.json"',
    "cache-check", shell, arch, scratch], {
    encoding: "utf8", env: { PATH: "/usr/bin:/bin", MC001_NODE_ARCHIVE_DIR: cache },
  });
}

for (const [arch, key] of [["arm64", "darwin-arm64"], ["x86_64", "darwin-x64"]]) {
  const name = pins[key].tar;
  test(`${arch} rejects missing and corrupt cached archives without changing the cache`, { skip: process.platform !== "darwin" }, t => {
    const cache = fs.mkdtempSync(path.join(os.tmpdir(), "mc001-cache fixture-"));
    t.after(() => fs.rmSync(cache, { recursive: true, force: true }));
    const missing = fetchArchive(t, arch, cache);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /Missing regular/);
    fs.writeFileSync(path.join(cache, name), "broken", { mode: 0o400 });
    const corrupt = fetchArchive(t, arch, cache);
    assert.notEqual(corrupt.status, 0);
    assert.match(corrupt.stderr, /FAILED/);
    assert.equal(corrupt.stdout, "");
    assert.deepEqual(fs.readdirSync(cache), [name]);
    assert.equal(fs.readFileSync(path.join(cache, name), "utf8"), "broken");
  });
  test(`${arch} accepts only pinned official bytes in the configured cache`, {
    skip: process.platform !== "darwin" || !process.env.MC001_NODE_ARCHIVE_DIR,
  }, t => {
    const cache = process.env.MC001_NODE_ARCHIVE_DIR;
    const before = fs.statSync(path.join(cache, name));
    const result = fetchArchive(t, arch, cache);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /: OK/);
    const staged = result.stdout.trim();
    assert.equal(path.basename(staged), name);
    assert.notEqual(fs.statSync(staged).ino, before.ino);
    assert.equal(fs.statSync(path.join(cache, name)).mtimeMs, before.mtimeMs);
  });
}

test("macOS icon round-trips every 1x and Retina size", { skip: process.platform !== "darwin" }, t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mc001-icon-test-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const run = (file, args) => {
    const result = spawnSync(file, args, { cwd: tmp, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  run("/usr/bin/xcrun", ["--sdk", "macosx", "swift", path.join(shell, "draw-icon.swift"), "MC001.iconset"]);
  run("/usr/bin/iconutil", ["-c", "icns", "MC001.iconset", "-o", "MC001.icns"]);
  run("/usr/bin/iconutil", ["-c", "iconset", "MC001.icns", "-o", "decoded.iconset"]);
  for (const points of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const name = `icon_${points}x${points}${scale === 2 ? "@2x" : ""}.png`;
      const bytes = fs.readFileSync(path.join(tmp, "decoded.iconset", name));
      assert.equal(bytes.readUInt32BE(16), points * scale, name);
      assert.equal(bytes.readUInt32BE(20), points * scale, name);
    }
  }
});
