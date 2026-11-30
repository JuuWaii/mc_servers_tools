// Shared E2E helpers. No shell text tools; assertions throw with raw evidence.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const PROJECT_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const E2E_BASE = join(PROJECT_ROOT, ".local", "sources");

export function token() {
  return randomBytes(32).toString("hex");
}

export async function makeDataDir() {
  await mkdir(E2E_BASE, { recursive: true });
  const dir = await mkdtemp(join(E2E_BASE, "e2e-run-"));
  const real = await realpath(dir);
  const base = await realpath(E2E_BASE);
  if (!real.startsWith(join(base, "e2e-run-"))) throw new Error(`refusing data dir ${real}`);
  return real;
}

async function makeWritable(dir) {
  await chmod(dir, 0o755).catch(() => {});
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) await makeWritable(abs);
    else await chmod(abs, 0o644).catch(() => {});
  }
}

export async function removeDataDir(dir) {
  const real = await realpath(dir);
  const base = await realpath(E2E_BASE);
  if (!real.startsWith(join(base, "e2e-run-"))) throw new Error(`refusing rm ${real}`);
  await makeWritable(real);
  await rm(real, { recursive: true, force: true });
}

export async function startBackend({ dataDir }) {
  const t = token();
  await writeFile(join(dataDir, "test-token"), t + "\n", { mode: 0o600 });
  const child = spawn(process.execPath, [join(PROJECT_ROOT, "backend", "server", "main.js")], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, MC001_DATA_DIR: dataDir, MC001_PORT: "0", MC001_TOKEN: t },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (c) => { out += c.toString(); });
  child.stderr.on("data", (c) => { err += c.toString(); });
  let port;
  try {
    port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`backend start timeout\nstdout:\n${out}\nstderr:\n${err}`)), 15000);
    const onData = () => {
      const m = out.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    };
    child.stdout.on("data", onData);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`backend exited early code=${code} signal=${signal}\nstdout:\n${out}\nstderr:\n${err}`));
    });
    });
  } catch (e) {
    // Startup failure must not leak the child: kill and wait before throwing.
    if (child.exitCode === null) child.kill("SIGKILL");
    await Promise.race([once(child, "exit"), new Promise((r) => setTimeout(r, 3000))]).catch(() => {});
    throw e;
  }
  return { child, baseUrl: `http://127.0.0.1:${port}`, token: t };
}

export async function stopBackend(ctx) {
  const child = ctx?.child;
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([once(child, "exit"), new Promise((r) => setTimeout(r, 3000))]);
  if (child.exitCode === null) {
    child.kill("SIGKILL");
    await Promise.race([once(child, "exit"), new Promise((r) => setTimeout(r, 3000))]).catch(() => {});
  }
}

export async function request(ctx, path, { method = "GET", body, expect, timeoutMs = 30000 } = {}) {
  const headers = { authorization: `Bearer ${ctx.token}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(`${ctx.baseUrl}${path}`, {
      method, headers, signal: ac.signal,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  const expected = Array.isArray(expect) ? expect : (expect === undefined ? null : [expect]);
  if (expected && !expected.includes(res.status)) {
    throw new Error(`${method} ${path} expected ${expected.join("/")}, got ${res.status}\n${text}`);
  }
  return { status: res.status, json, text };
}

export async function pollOperation(ctx, opId, timeoutMs = 180000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const { status, json } = await request(ctx, `/api/v1/operations/${opId}`, { expect: 200 });
    const state = json.operation.state;
    if (state === "succeeded") return json.operation;
    if (state === "failed" || state === "cancelled") {
      throw new Error(`operation ${opId} ${state}: ${JSON.stringify(json.operation.error)}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`operation ${opId} timeout after ${timeoutMs}ms`);
}

export async function listFiles(root, base = root) {
  const out = [];
  const entries = await readdir(root, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const abs = join(root, entry.name);
    const rel = relative(base, abs).split(sep).join("/");
    if (entry.isDirectory()) out.push(...await listFiles(abs, base));
    else if (entry.isFile()) out.push(rel);
    else throw new Error(`unexpected non-file entry: ${abs}`);
  }
  return out;
}

export async function exists(path) {
  try { await stat(path); return true; } catch (e) { if (e.code === "ENOENT") return false; throw e; }
}
