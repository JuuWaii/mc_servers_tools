import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const frontend = resolve(import.meta.dirname, "../../frontend");
const { JSDOM } = createRequire(join(frontend, "package.json"))("jsdom");
const filename = "BlockIsle-Check.html";
const builder = "scripts/build-offline-player.mjs";
const page = "src/features/player-check/PlayerCheckPage.tsx";
const read = file => fs.readFileSync(file, "utf8");

function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "offline player-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.symlinkSync(join(frontend, "node_modules"), join(dir, "node_modules"), "dir");
  for (const file of [builder, "package.json", "src/offline-player.tsx", "src/offline-player.css",
    "src/features/player-check/summaryFile.ts", "design/tokens.css", "public/blockisle.png"]) {
    fs.cpSync(join(frontend, file), join(dir, file));
  }
  fs.mkdirSync(join(dir, "src/features/player-check"), { recursive: true });
  fs.mkdirSync(join(dir, "dist"));
  fs.writeFileSync(join(dir, "dist/LICENSES.txt"), "online only");
  fs.writeFileSync(join(dir, "dist/index.html"), "online only");
  fs.writeFileSync(join(dir, "vite.config.ts"), 'throw Error("online configuration loaded")');
  fs.writeFileSync(join(dir, "src/features/player-check/check.css"), "main { display: grid }");
  fs.writeFileSync(join(dir, page), [
    'import "./check.css";',
    'export function PlayerCheckPage({ offline = false } = {}) {',
    '  return <main><img src="./blockisle.png" />{offline ? "离线" : "在线"}{import.meta.env.VITE_SENTINEL}</main>;',
    '}',
  ].join("\n"));
  return dir;
}

function build(dir, ...args) {
  return spawnSync(process.execPath, [builder, ...args], {
    cwd: dir, encoding: "utf8", timeout: 30000,
    env: { HOME: dir, TMPDIR: dir, PATH: process.env.PATH, VITE_SENTINEL: "private-build-value" },
  });
}

function verify(document, client = false) {
  const policy = document.querySelector('meta[http-equiv="Content-Security-Policy"]').content.split("; ");
  for (const directive of ["default-src", "form-action", "base-uri", "worker-src", "object-src", "frame-src"]) {
    assert.ok(policy.includes(directive + " 'none'"), directive);
  }
  assert.deepEqual(policy.filter(item => item.startsWith("connect-src ")),
    [client ? "connect-src https://cdn.modrinth.com/data/" : "connect-src 'none'"]);
  assert.equal(document.querySelector('meta[name="referrer"]').content, "no-referrer");
  assert.ok(policy.includes("img-src data:"));
  for (const tag of ["script", "style"]) {
    assert.equal(document.querySelectorAll(tag).length, 1);
    const data = document.querySelector(tag).textContent;
    const hash = createHash("sha256").update(data).digest("base64");
    assert.deepEqual(policy.filter(item => item.startsWith(tag + "-src")), [tag + "-src 'sha256-" + hash + "'"]);
  }
  assert.equal(document.querySelectorAll("script[src],iframe,object,embed,base,link:not([rel=icon])").length, 0);
  assert.match(document.querySelector('link[rel="icon"]').href, /^data:image\/png;base64,/);
  const licenses = document.querySelector(".offline-licenses pre").textContent;
  for (const pkg of ["react", "react-dom", "scheduler"]) assert.ok(licenses.includes("## " + pkg + " - "));
  assert.match(licenses, /Permission is hereby granted/);
  assert.doesNotMatch(licenses, /online only|BlockIsle desktop NOTICE/);
}

test("offline production build is a reproducible file with embedded CSP hashes, image, styles and licenses", async t => {
  const outputs = [];
  for (const dir of [fixture(t), fixture(t)]) {
    const result = build(dir);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(fs.readdirSync(join(dir, "dist")).sort(), [filename, "LICENSES.txt", "index.html"]);
    for (const name of ["index.html", "LICENSES.txt"]) assert.equal(read(join(dir, "dist", name)), "online only");
    outputs.push(read(join(dir, "dist", filename)));
  }
  assert.ok(outputs[0] === outputs[1], "two isolated builds must match byte for byte");
  assert.doesNotMatch(outputs[0], /private-build-value|\.\/blockisle\.png|\/api\/v1\//);
  // Only the synthetic fixture is executed. jsdom does not enforce CSP, so
  // recompute both hashes independently against the HTML parser's text.
  const dom = new JSDOM(outputs[0], { runScripts: "dangerously", url: "file:///check.html" });
  t.after(() => dom.window.close());
  const { document } = dom.window;
  verify(document);
  await t.waitFor(() => assert.ok(document.querySelector("main")));
  assert.equal(document.querySelector("main").textContent, "离线");
  assert.equal(dom.window.getComputedStyle(document.querySelector("main")).display, "grid");
  assert.equal(document.querySelector("main img").src, document.querySelector('link[rel="icon"]').href);
});

test("offline build refuses network code, console dependencies and unresolved CSS resources", t => {
  for (const change of [
    dir => fs.appendFileSync(join(dir, page), '\nvoid fetch("https://example.invalid");'),
    dir => {
      fs.mkdirSync(join(dir, "src/api"));
      fs.writeFileSync(join(dir, "src/api/client.ts"), "globalThis.consoleLoaded = true;");
      fs.appendFileSync(join(dir, page), '\nimport "../../api/client";');
    },
    dir => fs.appendFileSync(join(dir, "src/features/player-check/check.css"), 'body{background:url("https://example.invalid/p.png")}'),
  ]) {
    const dir = fixture(t);
    change(dir);
    const result = build(dir);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /离线核对页/);
    assert.equal(fs.existsSync(join(dir, "dist", filename)), false);
  }
});

test("player downloads use a distinct reproducible document, one CDN, no console state or credentials", t => {
  const copies = [];
  for (const dir of [fixture(t), fixture(t)]) {
    fs.cpSync(join(frontend, "src"), join(dir, "src"), { recursive: true });
    const checker = join(dir, "dist", filename);
    fs.writeFileSync(checker, "already checked");
    const result = build(dir, "--mods");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(read(checker), "already checked");
    assert.equal(read(join(dir, "dist/LICENSES.txt")), "online only");
    const contents = read(join(dir, "dist/BlockIsle-Mods.html"));
    copies.push(contents);
    assert.doesNotMatch(contents, /private-build-value|\.\/blockisle\.png|\/api\/v1\/|localStorage|sessionStorage|document\.cookie|indexedDB/);
    const dom = new JSDOM(contents, { url: "file:///BlockIsle-Mods.html" });
    try { verify(dom.window.document, true); } finally { dom.window.close(); }
  }
  assert.ok(copies[0] === copies[1], "the standalone release file must be byte reproducible");
});

test("the CDN client cannot import the authenticated API or console", t => {
  const dir = fixture(t);
  fs.mkdirSync(join(dir, "src/api"));
  fs.writeFileSync(join(dir, "src/api/client.ts"), "globalThis.consoleLoaded = true;");
  fs.writeFileSync(join(dir, "src/player-download.tsx"), [
    'import "./api/client";', 'import "./offline-player";',
    'globalThis.sample = "https://cdn.modrinth.com/data/";',
  ].join("\n"));
  const result = build(dir, "--mods");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /不可引入控制台/);
  assert.equal(fs.existsSync(join(dir, "dist/BlockIsle-Mods.html")), false);
});

const artifact = join(frontend, "dist", filename);
if (fs.existsSync(artifact)) {
  test("the actual dist artifact passes the same single-file checks", () => {
    const dom = new JSDOM(read(artifact), { url: pathToFileURL(artifact).href });
    try { verify(dom.window.document); } finally { dom.window.close(); }
  });
}
