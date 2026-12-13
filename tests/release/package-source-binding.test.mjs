import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const PACKAGE = path.join(ROOT, "desktop/shell/package.mjs");
const git = (repo, args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
const run = (args) => spawnSync(process.execPath, [PACKAGE, ...args], { encoding: "utf8" });
const sha = (n) => String(n).repeat(64);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

let repo;
function fixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mc001-release-fixture-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "fixture@example.invalid"]);
  git(dir, ["config", "user.name", "fixture"]);
  fs.writeFileSync(path.join(dir, "README.md"), "fixture\n");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-q", "-m", "fixture"]);
  return dir;
}
function cleanIdentity() {
  const r = run([repo, "unused-app", "--source-identity"]);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}
repo = fixtureRepo();
function validRelease(identity) {
  return {
    schema: "mc001.release-manifest/v1",
    release: true,
    verificationScope: "source-identity+schema; artifact hashes declared-not-verified unless --artifact-dir",
    sourceIdentity: identity,
    sourceVerification: { backendTrackedFilesVerified: 1, method: "git HEAD tree membership + exact blob bytes for packaged backend files", generatedInputs: "declared" },
    artifactVerificationScope: "declared hashes; recompute actual bundle with --verify-release-manifest <file> --artifact-dir <app>",
    artifact: { appVersion: "0.1.13", arch: "arm64", files: 356, treeHash: sha("a"), shellSha256: sha("b"), manifestSha256: sha("c") },
    backendCanonicalHash: sha("d"),
    frontendDistTreeHash: sha("e"),
  };
}

test("clean fixture: source-identity is deterministic commit/tree/dirty=false only", () => {
  const r = run([repo, "unused-app", "--source-identity", "--release"]);
  assert.equal(r.status, 0, r.stderr);
  const id = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(id).sort(), ["commit", "commitTree", "dirty", "schema"]);
  assert.equal(id.schema, "mc001.source-identity/v1");
  assert.match(id.commit, /^[0-9a-f]{40}$/);
  assert.match(id.commitTree, /^[0-9a-f]{40}$/);
  assert.equal(id.dirty, false);
  assert.equal(id.commit, git(repo, ["rev-parse", "HEAD"]));
  assert.equal(id.commitTree, git(repo, ["rev-parse", "HEAD^{tree}"]));
  assert.equal("builtAt" in id, false);
  assert.equal("timestamp" in id, false);
});

test("release refuses dirty tracked and untracked changes", () => {
  fs.appendFileSync(path.join(repo, "README.md"), "dirty\n");
  const tracked = run([repo, "unused-app", "--source-identity", "--release"]);
  assert.equal(tracked.status, 3);
  assert.match(tracked.stderr, /dirty/i);
  const releasePackage = run([repo, "unused-app", "--release"]);
  assert.equal(releasePackage.status, 3, "dirty source must be refused before app validation");
  assert.match(releasePackage.stderr, /dirty/i);
  git(repo, ["checkout", "--", "README.md"]);
  fs.writeFileSync(path.join(repo, "untracked.txt"), "x\n");
  const untracked = run([repo, "unused-app", "--source-identity", "--release"]);
  assert.equal(untracked.status, 3);
  assert.match(untracked.stderr, /dirty/i);
  fs.rmSync(path.join(repo, "untracked.txt"), { force: true });
});

test("external release manifest schema verifies and rejects identity/schema drift", () => {
  const id = cleanIdentity();
  const file = path.join(repo, "release.json");
  const manifest = validRelease(id);
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
  const ok = run([repo, "unused-app", "--verify-release-manifest", file]);
  assert.equal(ok.status, 0, ok.stderr);
  const parsed = JSON.parse(ok.stdout);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.sourceIdentity, id);

  for (const mutate of [
    (m) => { m.sourceIdentity.dirty = true; },
    (m) => { m.sourceIdentity.schema = "mc001.source-identity/v2"; },
    (m) => { m.sourceIdentity.commit = "0".repeat(40); },
    (m) => { delete m.sourceIdentity.commitTree; },
    (m) => { m.schema = "wrong"; },
    (m) => { delete m.verificationScope; },
    (m) => { delete m.sourceVerification; },
    (m) => { m.sourceVerification.backendTrackedFilesVerified = -1; },
    (m) => { delete m.artifact.treeHash; },
  ]) {
    const bad = structuredClone(manifest);
    mutate(bad);
    fs.writeFileSync(file, JSON.stringify(bad, null, 2));
    const result = run([repo, "unused-app", "--verify-release-manifest", file]);
    assert.equal(result.status, 3, `mutation should fail: ${JSON.stringify(bad.sourceIdentity ?? bad.schema)}`);
    assert.match(result.stderr, /refuse:/);
  }
  fs.rmSync(file, { force: true }); // fixture repo must be clean for later tests
});

test("artifact-dir recomputes actual bundle hashes; no-dir is explicitly declared-only", () => {
  const id = cleanIdentity();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "mc001-release-artifact-"));
  const app = path.join(base, "BlockIsle.app");
  const manifestFile = path.join(base, "BlockIsle.app.manifest.json");
  fs.mkdirSync(path.join(app, "Contents/MacOS"), { recursive: true });
  fs.writeFileSync(path.join(app, "Contents/MacOS/mc001-shell"), "shell-bytes\n");
  const appManifest = { sourceIdentity: id };
  fs.writeFileSync(manifestFile, JSON.stringify(appManifest));
  const rows = [];
  const walk = (dir) => { for (const n of fs.readdirSync(dir).sort()) { const full = path.join(dir, n); const rel = path.relative(app, full); const st = fs.lstatSync(full); if (st.isDirectory()) walk(full); else rows.push(`${rel} ${sha256(fs.readFileSync(full))}`); } };
  walk(app);
  const manifest = validRelease(id);
  manifest.artifact = {
    appVersion: "0.1.13", arch: "arm64", files: rows.length,
    treeHash: sha256(rows.join("\n")),
    shellSha256: sha256(fs.readFileSync(path.join(app, "Contents/MacOS/mc001-shell"))),
    manifestSha256: sha256(fs.readFileSync(manifestFile)),
  };
  const file = path.join(base, "release.json");
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
  let r = run([repo, "unused-app", "--verify-release-manifest", file]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).artifactVerified, false);
  r = run([repo, "unused-app", "--verify-release-manifest", file, "--artifact-dir", app]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).artifactVerified, true);
  fs.appendFileSync(path.join(app, "Contents/MacOS/mc001-shell"), "mutated\n");
  r = run([repo, "unused-app", "--verify-release-manifest", file, "--artifact-dir", app]);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /hash mismatch/);
});

test("packaged backend verification requires HEAD tree membership + exact blob bytes", () => {
  const pkgRepo = fs.mkdtempSync(path.join(os.tmpdir(), "mc001-release-pkg-"));
  fs.mkdirSync(path.join(pkgRepo, "backend/server"), { recursive: true });
  fs.writeFileSync(path.join(pkgRepo, "backend/server/main.js"), "export const ok = 1;\n");
  git(pkgRepo, ["init", "-q"]);
  git(pkgRepo, ["config", "user.email", "fixture@example.invalid"]);
  git(pkgRepo, ["config", "user.name", "fixture"]);
  git(pkgRepo, ["add", "backend/server/main.js"]);
  git(pkgRepo, ["commit", "-q", "-m", "backend fixture"]);
  const pkg = fs.mkdtempSync(path.join(os.tmpdir(), "mc001-release-packaged-"));
  fs.mkdirSync(path.join(pkg, "Contents/Resources/backend/server"), { recursive: true });
  fs.copyFileSync(path.join(pkgRepo, "backend/server/main.js"), path.join(pkg, "Contents/Resources/backend/server/main.js"));
  let r = run([pkgRepo, "unused-app", "--verify-packaged-backend", pkg]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).verified, 1);
  fs.appendFileSync(path.join(pkg, "Contents/Resources/backend/server/main.js"), "// changed\n");
  r = run([pkgRepo, "unused-app", "--verify-packaged-backend", pkg]);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /bytes differ/);
  fs.copyFileSync(path.join(pkgRepo, "backend/server/main.js"), path.join(pkg, "Contents/Resources/backend/server/main.js"));
  fs.writeFileSync(path.join(pkg, "Contents/Resources/backend/server/ignored-extra.js"), "x\n");
  r = run([pkgRepo, "unused-app", "--verify-packaged-backend", pkg]);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /untracked files/);
});

test("failed publish lock leaves no app and never deletes the lock owner", () => {
  const repo2 = fs.mkdtempSync(path.join(os.tmpdir(), "mc001-release-lock-"));
  fs.mkdirSync(path.join(repo2, "backend/server"), { recursive: true });
  fs.mkdirSync(path.join(repo2, "frontend/dist"), { recursive: true });
  fs.mkdirSync(path.join(repo2, "desktop/shell/.build"), { recursive: true });
  fs.writeFileSync(path.join(repo2, ".gitignore"), ".build/\nnode_modules/\n");
  fs.writeFileSync(path.join(repo2, "backend/package.json"), JSON.stringify({ name: "b", version: "0.1.13", dependencies: {} }));
  fs.writeFileSync(path.join(repo2, "backend/server/main.js"), "export {};\n");
  fs.writeFileSync(path.join(repo2, "frontend/package.json"), JSON.stringify({ name: "f", version: "0.1.13", dependencies: {} }));
  fs.writeFileSync(path.join(repo2, "frontend/dist/index.html"), "<!doctype html>\n");
  fs.writeFileSync(path.join(repo2, "frontend/dist/LICENSES.txt"), "# Licenses\n");
  fs.writeFileSync(path.join(repo2, "desktop/shell/node-versions.json"), JSON.stringify({ sourceBase: "https://nodejs.org/dist/", "darwin-arm64": { tar: "node-v22.23.4-darwin-arm64.tar.xz" } }));
  fs.writeFileSync(path.join(repo2, "desktop/shell/.build/mc001-shell"), "shell\n");
  git(repo2, ["init", "-q"]);
  git(repo2, ["config", "user.email", "fixture@example.invalid"]);
  git(repo2, ["config", "user.name", "fixture"]);
  git(repo2, ["add", "."]);
  git(repo2, ["commit", "-q", "-m", "minimal package"]);
  const lock = path.join(repo2, "desktop/shell/.build/.release-publish.lock");
  fs.writeFileSync(lock, "other-publisher-lock\n");
  const app = path.join(repo2, "desktop/shell/.build/BlockIsle.app");
  const r = spawnSync(process.execPath, [PACKAGE, repo2, app, "--release"], {
    encoding: "utf8",
    env: { ...process.env, MC001_BACKEND_CANONICAL: sha("a") },
  });
  assert.notEqual(r.status, 0);
  assert.equal(fs.existsSync(app), false, "failed publish must not leave a final app");
  assert.equal(fs.readFileSync(lock, "utf8"), "other-publisher-lock\n", "other publisher's lock must remain");
});

test("release loser never deletes pre-existing app/manifest sentinels", () => {
  const sentinelRepo = fs.mkdtempSync(path.join(os.tmpdir(), "mc001-release-sentinel-"));
  git(sentinelRepo, ["init", "-q"]);
  git(sentinelRepo, ["config", "user.email", "fixture@example.invalid"]);
  git(sentinelRepo, ["config", "user.name", "fixture"]);
  fs.writeFileSync(path.join(sentinelRepo, ".gitignore"), ".build/\n");
  git(sentinelRepo, ["add", ".gitignore"]);
  git(sentinelRepo, ["commit", "-q", "-m", "sentinel"]);
  const build = path.join(sentinelRepo, "desktop/shell/.build");
  const app = path.join(build, "BlockIsle.app");
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, "SENTINEL"), "other-publisher-app\n");
  let r = run([sentinelRepo, app, "--release"]);
  assert.notEqual(r.status, 0);
  assert.equal(fs.readFileSync(path.join(app, "SENTINEL"), "utf8"), "other-publisher-app\n", "pre-existing app must be left intact");
  fs.rmSync(app, { recursive: true, force: true });
  const manifest = path.join(build, "BlockIsle.app.manifest.json");
  fs.writeFileSync(manifest, "other-publisher-manifest\n");
  r = run([sentinelRepo, app, "--release"]);
  assert.notEqual(r.status, 0);
  assert.equal(fs.readFileSync(manifest, "utf8"), "other-publisher-manifest\n", "pre-existing manifest must be left intact");
});

test("release mode reads Git top-level only and does not accept a nested path", () => {
  const nested = path.join(repo, "nested");
  fs.mkdirSync(nested);
  const r = run([nested, "unused-app", "--source-identity", "--release"]);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /not Git top-level|failed/i);
});
