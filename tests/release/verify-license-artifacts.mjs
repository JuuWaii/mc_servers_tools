// Usage: node tests/release/verify-license-artifacts.mjs [arm64.app x86_64.app]
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const read = path => readFileSync(path, "utf8");
const digest = text => createHash("sha256").update(text).digest("hex");

async function verifyRoute(root) {
  const appModule = pathToFileURL(resolve(root, "backend/server/app.js"));
  const { createApp } = await import(appModule);
  const { server, hasStatic } = createApp({
    config: { port: 0, limits: {} },
    services: {},
  });
  assert.ok(hasStatic);
  const fileBytes = readFileSync(join(root, "frontend/dist/LICENSES.txt"));
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  try {
    const url = `http://127.0.0.1:${server.address().port}/app/LICENSES.txt`;
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), fileBytes);
    const head = await fetch(url, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), String(fileBytes.length));
  } finally {
    await new Promise((done, reject) => server.close(error => error ? reject(error) : done()));
  }
}

async function verifyBundle(app) {
  const resources = join(app, "Contents", "Resources");
  const manifest = JSON.parse(read(join(resources, "BUILD_MANIFEST.json")));
  const report = read(join(resources, "frontend", "dist", "LICENSES.txt"));
  const notice = read(join(resources, "NOTICE"));
  const nodeLicense = read(join(resources, "runtime", "LICENSE-node"));
  assert.ok(manifest.arch === "arm64" || manifest.arch === "x86_64");
  assert.ok(report.includes(notice), "the Web-readable file embeds the package's own NOTICE");
  assert.ok(report.includes(nodeLicense), "the Web-readable file embeds the shipped Node license in full");
  assert.equal(digest(nodeLicense), manifest.node.licenseSha256);
  assert.ok(notice.includes(manifest.node.sha256));
  assert.match(notice, /Node\.js 官方发行文件：https:\/\/nodejs\.org\//);
  assert.match(notice, /没有单独的项目许可文件/);
  assert.doesNotMatch(notice, /后端运行时依赖（MIT）/);

  let backendFiles = 0;
  for (const dependency of manifest.backendDeps) {
    const installed = JSON.parse(read(join(resources, "backend", "node_modules", dependency, "package.json")));
    assert.ok(notice.includes(`${dependency}@${installed.version}（${installed.license}）`), dependency);
    const base = join(resources, "licenses", "backend", dependency.replace("/", "_"));
    const files = readdirSync(base, { withFileTypes: true }).filter(entry => entry.isFile());
    assert.ok(files.length > 0, `no packaged license for ${dependency}`);
    for (const file of files) {
      const relative = `Resources/licenses/backend/${dependency.replace("/", "_")}/${file.name}`;
      assert.ok(report.includes(`## ${relative}\n\n${read(join(base, file.name))}`), relative);
      backendFiles += 1;
    }
  }

  for (const dependency of manifest.frontDeps) {
    const base = join(resources, "licenses", "frontend", dependency.replace("/", "_"));
    const file = readdirSync(base, { withFileTypes: true }).find(entry => entry.isFile() && /^LICENSE/i.test(entry.name));
    assert.ok(file, dependency);
    assert.ok(report.includes(read(join(base, file.name)).trim()), dependency);
  }

  await verifyRoute(resources);
  return { app, arch: manifest.arch, webLicenseSha256: digest(report), backendLicenseFiles: backendFiles, staticRouteVerified: true };
}

const apps = process.argv.slice(2);
if (apps.length) {
  const results = [];
  for (const app of apps) results.push(await verifyBundle(app));
  console.log(JSON.stringify(results, null, 2));
} else {
  const reportPath = fileURLToPath(new URL("../../frontend/dist/LICENSES.txt", import.meta.url));
  const report = read(reportPath);
  assert.match(report, /^# Licenses/);
  for (const dependency of ["react", "react-dom", "scheduler"]) {
    assert.ok(report.includes(`## ${dependency} - `), dependency);
  }
  assert.match(report, /Permission is hereby granted/);
  assert.ok(!report.includes("BlockIsle desktop NOTICE"), "source Web build only lists dependencies in its bundle");
  await verifyRoute(fileURLToPath(new URL("../..", import.meta.url)));
  console.log(JSON.stringify({ source: reportPath, webLicenseSha256: digest(report), staticRouteVerified: true }));
}
