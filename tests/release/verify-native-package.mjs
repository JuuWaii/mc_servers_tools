// Re-verify the disk image, not just the unpacked staging tree. Never execute
// the other architecture on Apple silicon, even in the installer pipeline.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { nativeComponents } from "../../desktop/shell/native-components.mjs";

const [app, arch] = process.argv.slice(2);
assert.ok(app && ["arm64", "x86_64"].includes(arch), "usage: verify-native-package.mjs APP ARCH");
const contents = path.join(app, "Contents");
const resources = path.join(contents, "Resources");
const manifest = JSON.parse(fs.readFileSync(path.join(resources, "BUILD_MANIFEST.json"), "utf8"));
const pkg = dir => JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
const actual = nativeComponents(app, arch);
assert.equal(manifest.arch, arch);
assert.equal(manifest.schemaVersion, 2);
assert.equal(manifest.signature, "ad-hoc");
assert.equal(manifest.developerIdSigned, false);
assert.equal(manifest.notarized, false);
execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--all-architectures", app], { timeout: 60000 });
assert.equal(manifest.appVersion, pkg("backend").version);
assert.equal(manifest.appVersion, pkg("frontend").version);
assert.equal(manifest.appVersion, pkg(path.join(resources, "backend")).version);
assert.deepEqual(manifest.nativeComponents, actual);
assert.equal(actual.some(row => row.path.endsWith(".bare")), false, "Bare add-ons are not used under Node");
const info = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", path.join(contents, "Info.plist")]));
assert.equal(info.LSRequiresNativeExecution, true);
assert.equal(info.CFBundleIdentifier, "com.mc001.console.shell");
assert.equal(info.CFBundleName, "方屿 BlockIsle");
assert.equal(info.CFBundleShortVersionString, manifest.appVersion);
assert.equal(info.CFBundleIconFile, "BlockIsle.icns");
assert.equal(fs.readFileSync(path.join(resources, info.CFBundleIconFile)).subarray(0, 4).toString(), "icns");
const web = path.join(resources, "frontend", "dist");
assert.match(fs.readFileSync(path.join(web, "index.html"), "utf8"), /方屿 BlockIsle/);
assert.deepEqual(fs.readFileSync(path.join(web, "blockisle.png")), fs.readFileSync("frontend/public/blockisle.png"));
const host = process.arch === "x64" ? "x86_64" : process.arch;
const isAppleSilicon = process.arch === "arm64" ||
  execFileSync("/usr/sbin/sysctl", ["-in", "hw.optional.arm64"], { encoding: "utf8" }).trim() === "1";
const native = arch === host && (arch === "arm64" || !isAppleSilicon);
if (process.env.GITHUB_ACTIONS === "true") assert.ok(native, "the GitHub runner must match the release CPU");
if (native) {
  // Exercise the actual Node archive dependency path from the read-only mount.
  const result = execFileSync(path.join(resources, "runtime/node"), ["--input-type=module", "-e", [
    'import tar from "tar-stream";',
    'import { pipeline } from "node:stream/promises";',
    'import { text } from "node:stream/consumers";',
    'const pack = tar.pack(); const extract = tar.extract();',
    'let result; extract.on("entry", async (header, stream, next) => { result = await text(stream); next() });',
    'pack.entry({ name:"test.txt" }, "BlockIsle"); pack.finalize();',
    'await pipeline(pack, extract); if (result !== "BlockIsle") process.exit(2);',
    'console.log(JSON.stringify({ arch:process.arch, version: process.versions.node }));',
  ].join("\n")], {
    cwd: path.join(resources, "backend"), timeout: 30000,
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8" },
  });
  assert.deepEqual(JSON.parse(result), { arch: process.arch, version: manifest.node.version });
}
console.log(JSON.stringify({ name: manifest.productName, arch, signature: manifest.signature, nativeNodeTest: native,
  version: manifest.appVersion, commit: manifest.sourceIdentity.commit, components: actual }));
