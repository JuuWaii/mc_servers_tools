import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAiProviderSettings } from "../../backend/ai/provider-settings.mjs";
import { managedAiFetch, managedBaseURL } from "../../backend/ai/provider-transport.mjs";

const firstKey = "fixture-api-key-original";
const nextKey = "fixture-api-key-replacement";
const envKey = "fixture-startup-api-key";
const local = {
  enabled: true, provider: "ollama", baseURL: "http://localhost:11449/v1", model: "synthetic-model:1",
  keyAction: "replace", apiKey: firstKey,
};

async function fixtureDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "mc001-ai-settings-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("an empty profile suggests disabled DeepSeek without persisting or replacing explicit settings", async t => {
  const dataDir = await fixtureDir(t);
  const config = { dataDir, ai: {} };
  const settings = createAiProviderSettings({ config });
  const fresh = settings.status();
  assert.deepEqual({ ...fresh, etag: null }, {
    etag: null, source: "default", provider: "deepseek-flash-low", effectiveProvider: null,
    enabled: false, ready: false, credential: "unset", baseURL: "https://api.deepseek.com",
    model: "deepseek-flash", reasoningEffort: "low",
  });
  assert.equal(settings.effective().provider, null);
  await assert.rejects(lstat(join(dataDir, "ai-settings")), { code: "ENOENT" });
  await assert.rejects(settings.testConnection({ ifMatch: fresh.etag, confirmed: true }), { code: "AI_PROVIDER_UNAVAILABLE" });

  const env = createAiProviderSettings({ config: { ...config, ai: { model: "startup-only" } } });
  assert.equal(env.status().source, "environment");
  assert.equal(env.status().provider, "environment");
  assert.equal(env.status().enabled, false);

  settings.save({ ...local, enabled: false }, fresh.etag);
  const stored = createAiProviderSettings({ config }).status();
  assert.equal(stored.source, "saved");
  assert.equal(stored.provider, "ollama");
  assert.equal(stored.model, local.model);
  assert.equal(stored.enabled, false);
});

test("legacy defaults, redacted public DTOs, durable replacement and endpoint-bound credentials", async t => {
  const dataDir = await fixtureDir(t);
  const config = { dataDir, ai: { baseURL: "http://127.0.0.1:19990/v1", model: "legacy-fixture", apiKeyEnv: "FIXTURE_KEY" } };
  const lookupEnv = name => name === "FIXTURE_KEY" ? envKey : undefined;
  const settings = createAiProviderSettings({ config, lookupEnv });
  const initial = settings.status();
  assert.deepEqual({ ...initial, etag: null }, {
    etag: null, source: "environment", provider: "environment", effectiveProvider: "ollama",
    enabled: true, baseURL: "http://127.0.0.1:19990/v1", model: "legacy-fixture", credential: "environment", ready: true,
  });
  assert.ok(!JSON.stringify(initial).includes(envKey));
  assert.equal(settings.effective().provider.key, envKey);
  assert.throws(() => settings.save(local, undefined), { status: 428 });
  const environmentLease = settings.effective().signal;
  const first = settings.save(local, initial.etag);
  assert.equal(environmentLease.aborted, true);
  assert.equal(first.baseURL, "http://127.0.0.1:11449/v1");
  assert.equal(first.credential, "stored");
  assert.notEqual(first.etag, initial.etag);
  assert.ok(!JSON.stringify(first).includes(firstKey));
  assert.throws(() => settings.save(local, initial.etag), { status: 412 });
  const savedDir = join(dataDir, "ai-settings");
  const path = join(savedDir, "provider.json");
  assert.equal((await lstat(savedDir)).mode & 0o777, 0o700);
  assert.equal((await lstat(path)).mode & 0o777, 0o600);
  assert.equal((await lstat(path)).nlink, 1);

  const originalLease = settings.effective().signal;
  const changed = settings.save({ ...local, apiKey: nextKey }, first.etag);
  assert.equal(originalLease.aborted, true);
  assert.notEqual(changed.etag, first.etag);
  assert.ok(!JSON.stringify(changed).includes(nextKey));
  const disk = await readFile(path, "utf8");
  assert.ok(disk.includes(nextKey) && !disk.includes(firstKey));
  const restarted = createAiProviderSettings({ config, lookupEnv });
  assert.deepEqual(restarted.status(), changed);
  const modelChange = restarted.save({ ...local, model: "new-model", keyAction: "keep", apiKey: undefined }, changed.etag);
  assert.equal(modelChange.credential, "stored");
  assert.equal(restarted.effective().provider.key, nextKey);
  const addressChange = restarted.save({ ...local, baseURL: "http://127.0.0.1:11450/v1", keyAction: "keep", apiKey: undefined }, modelChange.etag);
  assert.equal(addressChange.credential, "unset");
  assert.ok(!(await readFile(path, "utf8")).includes(nextKey));
  const disabled = restarted.save({ enabled: false, provider: "environment", keyAction: "keep" }, addressChange.etag);
  assert.equal(disabled.ready, false);
  assert.equal(createAiProviderSettings({ config, lookupEnv }).status().enabled, false);
  assert.equal(restarted.save({ enabled: true, provider: "environment", keyAction: "keep" }, disabled.etag).ready, true);
});

test("unsafe ownership mode, links and corrupt files fail closed without resuming legacy egress", async t => {
  const dataDir = await fixtureDir(t);
  const config = { dataDir, ai: { baseURL: "http://127.0.0.1:19990/v1", model: "legacy-fixture" } };
  const make = () => createAiProviderSettings({ config });
  const settings = make();
  settings.save(local, settings.status().etag);
  const path = join(dataDir, "ai-settings", "provider.json");
  await chmod(path, 0o644);
  assert.throws(() => make().effective(), { status: 503, code: "AI_SETTINGS_UNAVAILABLE" });
  assert.throws(() => settings.save({ ...local, apiKey: nextKey }, settings.status().etag), { status: 503 });
  await chmod(path, 0o600);
  const outside = join(dataDir, "outside.json");
  await writeFile(outside, await readFile(path), { mode: 0o600 });
  await rm(path);
  await symlink(outside, path);
  assert.throws(() => make().status(), { status: 503 });
  await rm(path);
  await writeFile(path, "{invalid", { mode: 0o600 });
  assert.throws(() => make().status(), { status: 503 });
  const linkedDir = await fixtureDir(t);
  await mkdir(join(linkedDir, "target"), { mode: 0o700 });
  await symlink(join(linkedDir, "target"), join(linkedDir, "ai-settings"));
  assert.throws(() => createAiProviderSettings({ config: { ...config, dataDir: linkedDir } }).status(), { status: 503 });
});

test("managed URL policy rejects private schemes, literals, credentials and off-target endpoints", async () => {
  assert.equal(managedBaseURL("http://localhost:11434/v1", "ollama"), "http://127.0.0.1:11434/v1");
  assert.equal(managedBaseURL("http://[::1]:11434/v1", "ollama"), "http://[::1]:11434/v1");
  for (const url of ["http://192.168.1.1/v1", "http://127.0.0.1.fixture.invalid/v1", "https://public.fixture.invalid/v1"]) {
    assert.equal(managedBaseURL(url, "ollama"), null);
  }
  for (const url of [
    "https://127.0.0.1/v1", "https://metadata.google.internal/v1?hint=foo", "https://a:b@public.fixture.invalid/v1",
    "http://public.fixture.invalid/v1", "https://public.fixture.invalid:8443/v1", "https://public.fixture.invalid/v1/chat/completions",
    "https://public.fixture.invalid/v1%2F..", "https://other.local/v1", "https://localhost/v1",
  ]) assert.equal(managedBaseURL(url, "openai-compatible"), null);
  const blocked = managedAiFetch("https://blocked.fixture.invalid/v1", "openai-compatible", {
    resolveHost: async () => [{ address: "93.184.216.34", family: 4 }, { address: "fc00::1", family: 6 }],
  });
  await assert.rejects(blocked("https://blocked.fixture.invalid/v1/chat/completions", {
    method: "POST", body: "{}", headers: {}, signal: AbortSignal.timeout(3000),
  }), { code: "DNS_FAILED" });
  await assert.rejects(blocked("https://elsewhere.fixture.invalid/v1/chat/completions", { method: "POST", body: "{}" }), /AI_DESTINATION_BLOCKED/);
});

test("custom connection testing is explicit, uses one pinned POST, and filters failure responses", async t => {
  const calls = [];
  let statusCode = 200;
  const baseURL = "https://custom.fixture.invalid/v1";
  const settings = createAiProviderSettings({
    config: { dataDir: await fixtureDir(t), ai: {} },
    transport: {
      resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
      requestImpl: async (target, options) => {
        assert.equal(target, baseURL + "/chat/completions");
        assert.equal(options.method, "POST");
        assert.deepEqual(options.allowedHosts, ["custom.fixture.invalid"]);
        assert.deepEqual(await options.resolver("custom.fixture.invalid", { all: true }), [{ address: "93.184.216.34", family: 4 }]);
        calls.push({ body: JSON.parse(options.body), authorization: options.headers.authorization });
        return {
          status: statusCode, headers: { location: "http://127.0.0.1:5555" },
          stream: Readable.from([Buffer.from(JSON.stringify({ choices: [{ message: { content: "OK" } }], echo: firstKey }))]),
        };
      },
    },
  });
  const fresh = settings.status();
  assert.equal(fresh.enabled, false);
  const saved = settings.save({ ...local, provider: "openai-compatible", baseURL }, fresh.etag);
  assert.equal(calls.length, 0);
  await assert.rejects(settings.testConnection({ ifMatch: saved.etag, confirmed: false }), { status: 428 });
  assert.equal(calls.length, 0);
  assert.deepEqual(await settings.testConnection({ ifMatch: saved.etag, confirmed: true }), { ok: true });
  assert.deepEqual(calls, [{ authorization: "Bearer " + firstKey, body: {
    model: "synthetic-model:1", messages: [{ role: "user", content: "Reply with OK." }], temperature: 0,
  } }]);
  statusCode = 302;
  await assert.rejects(settings.testConnection({ ifMatch: saved.etag, confirmed: true }), {
    status: 502, code: "AI_CONNECTION_FAILED",
  });
  assert.equal(calls.length, 2);
  const disabled = settings.save({ ...local, provider: "openai-compatible", baseURL, enabled: false, keyAction: "keep" }, saved.etag);
  await assert.rejects(settings.testConnection({ ifMatch: disabled.etag, confirmed: true }), { status: 409 });
  assert.equal(calls.length, 2);
});
