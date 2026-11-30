import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionStore } from "../../backend/auth/sessions.js";
import { inspectJar } from "../../backend/components/jar.mjs";
import { installComponent } from "../../backend/components/install.mjs";
import { loadConfig } from "../../backend/core/config.js";
import { openDatabase } from "../../backend/db/database.js";
import { AuditRepository, InstanceRepository } from "../../backend/db/repositories.js";
import { ConfigService } from "../../backend/runtime/config-service.js";
import { InstanceService } from "../../backend/runtime/instance-service.js";
import { createApp } from "../../backend/server/app.js";
import { EventBus } from "../../backend/server/events.js";

const TOKEN = "synthetic-settings-translation-browser-token";
const migrations = fileURLToPath(new URL("../../backend/db/migrations/", import.meta.url));

async function installFixture({ dataDir, fixture, instanceRoot, defaults }) {
  const dir = join(dataDir, fixture);
  const jar = join(dir, fixture + ".jar");
  await mkdir(dir);
  await writeFile(join(dir, "plugin.yml"), `name: ${fixture}\nversion: 1.0\nmain: fixture.Plugin\n`);
  await writeFile(join(dir, "config.yml"), defaults);
  execFileSync("zip", ["-q", jar, "plugin.yml", "config.yml"], { cwd: dir });
  const artifact = await readFile(jar);
  const component = await installComponent({
    sourcePath: jar, instanceRoot, kind: "plugin", fileName: fixture + ".jar", size: artifact.length,
    sha256: createHash("sha256").update(artifact).digest("hex"),
    component: { source: "manual", project: { id: fixture }, descriptor: await inspectJar(jar), unverified: false },
  });
  const target = join(instanceRoot, "plugins", fixture, "config.yml");
  const source = `${defaults}instanceOnlySetting: SYNTHETIC-INSTANCE-ONLY\n# runtime-only comment\n`;
  await mkdir(join(instanceRoot, "plugins", fixture));
  await writeFile(target, source);
  return { id: component.id, target, source };
}

test("plugin translation HTTP route validates auth and ETag, uses verified defaults and serves cached translations offline", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "mc001-plugin-ai-route-"));
  const config = loadConfig({ MC001_DATA_DIR: dataDir, MC001_TOKEN: TOKEN });
  const db = openDatabase(config.dbFile, migrations);
  const servers = [];
  t.after(async () => {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    db.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  async function listen(server) {
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return `http://127.0.0.1:${server.address().port}`;
  }

  const bus = new EventBus();
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const tokenStore = new SessionStore({ db, staticToken: TOKEN });
  const instanceService = new InstanceService({ instances, audit, bus, dataDir });
  const configService = new ConfigService({ instances, audit, bus });
  const services = { instances, audit, instanceService, configService, processManager: { status: () => ({ running: false }) } };
  const deepseekCalls = [];
  let nextDeepSeek = null;
  services.aiSettingsTransport = {
    resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
    requestImpl: async (url, request) => {
      assert.equal(url, "https://api.deepseek.com/chat/completions");
      assert.deepEqual(request.allowedHosts, ["api.deepseek.com"]);
      assert.equal(request.method, "POST");
      assert.deepEqual(await request.resolver("api.deepseek.com", { all: true }), [{ address: "93.184.216.34", family: 4 }]);
      const body = JSON.parse(request.body);
      deepseekCalls.push({ body, hasFixtureKey: request.headers.authorization === "Bearer synthetic-flash-low-key" });
      const content = body.messages.length === 1 ? "OK" : nextDeepSeek;
      return { status: 200, stream: Readable.from([Buffer.from(JSON.stringify({
        choices: [{ message: { content, reasoning_content: "internal reasoning must not be published" } }],
      }))]) };
    },
  };
  const outbound = [];
  const probes = [];
  const model = await listen(createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const { messages } = JSON.parse(raw);
    res.writeHead(200, { "content-type": "application/json" });
    if (messages.length === 1) {
      probes.push({ message: messages[0].content, authorization: req.headers.authorization });
      res.end(JSON.stringify({ choices: [{ message: { content: "OK" } }] }));
      return;
    }
    const snippets = JSON.parse(messages[1].content);
    outbound.push({ raw, snippets });
    const translations = snippets.map(({ text }) => text === "display Hints" ? "显示提示" : "显示欢迎消息");
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(translations) } }] }));
  }));
  config.ai.baseURL = `${model}/v1`;
  config.ai.model = "synthetic-model";
  const base = await listen(createApp({ config, bus, tokenStore, services }).server);
  const instance = instanceService.create({ name: "synthetic-paper-instance", mcVersion: "1.21.4", core: "paper" });
  const other = instanceService.create({ name: "synthetic-other-instance", mcVersion: "1.21.4", core: "paper" });
  const instanceRoot = instance.isolation.rootDir;
  const first = await installFixture({
    dataDir, fixture: "OneFixture", instanceRoot,
    defaults: "displayHints: true\nbearerToken: SYNTHETIC-BUNDLE-CREDENTIAL\n",
  });
  const settings = pluginId => `/api/v1/instances/${instance.id}/components/${encodeURIComponent(pluginId)}/settings`;
  const endpoint = pluginId => `${settings(pluginId)}/translation?file=config.yml`;
  const http = (path, { origin = base, token = TOKEN, etag, body, method = body ? "POST" : "GET" } = {}) => fetch(origin + path, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(etag ? { "if-match": etag } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const get = async (path, options) => {
    const res = await http(path, options);
    assert.equal(res.status, 200, await res.clone().text());
    return res.json();
  };

  const { document } = await get(settings(first.id));
  assert.ok(document.fields.some(field => field.key === "instanceOnlySetting"));
  const status = await get(endpoint(first.id), { etag: document.etag });
  const scope = status.provider.scope;
  const translate = { action: "translate", providerScope: scope };
  assert.equal(status.pendingCount, 1);
  assert.equal(status.granted, false);
  const limited = tokenStore.redeem({ code: tokenStore.createPairingCode({ scopes: ["read", "operate"], instanceIds: [other.id] }).code });
  assert.equal((await http(endpoint(first.id), { token: limited.token, etag: document.etag })).status, 403);
  assert.equal((await http(endpoint(first.id), { body: translate })).status, 428);
  assert.equal((await http(endpoint(first.id), { body: translate, etag: '"stale"' })).status, 412);
  assert.equal((await http(endpoint(first.id), { body: translate, etag: document.etag })).status, 428);
  assert.equal(outbound.length, 0);
  await get(endpoint(first.id), { etag: document.etag, body: { action: "enable", providerScope: scope, confirmOutbound: true } });
  const result = await get(endpoint(first.id), { etag: document.etag, body: translate });
  assert.deepEqual(result.translations, [{ id: '["displayHints"]', label: "显示提示" }]);

  const second = await installFixture({
    dataDir, fixture: "TwoFixture", instanceRoot, defaults: "displayHints: false\nwelcomeMessage: A fixture default\n",
  });
  const secondStatus = await get(endpoint(second.id));
  assert.equal(secondStatus.granted, true);
  assert.equal(secondStatus.pendingCount, 1);
  assert.deepEqual(secondStatus.translations, result.translations);
  const increment = await get(endpoint(second.id), { etag: secondStatus.etag, body: translate });
  assert.deepEqual(increment.translations, [
    { id: '["displayHints"]', label: "显示提示" }, { id: '["welcomeMessage"]', label: "显示欢迎消息" },
  ]);
  assert.deepEqual(outbound.map(call => call.snippets), [
    [{ kind: "label", text: "display Hints" }], [{ kind: "label", text: "welcome Message" }],
  ]);
  for (const call of outbound) assert.doesNotMatch(call.raw, /synthetic-paper-instance|fixture default|CREDENTIAL|runtime-only|INSTANCE-ONLY|OneFixture|TwoFixture|config\.yml|browser-token/i);
  assert.equal(await readFile(first.target, "utf8"), first.source);
  assert.equal(await readFile(second.target, "utf8"), second.source);

  const withoutProvider = loadConfig({ MC001_DATA_DIR: dataDir, MC001_TOKEN: TOKEN });
  const offline = await listen(createApp({ config: withoutProvider, bus, tokenStore, services: { ...services } }).server);
  const cached = await get(endpoint(second.id), { origin: offline });
  assert.equal(cached.provider, null);
  assert.deepEqual(cached.translations, increment.translations);
  assert.equal(outbound.length, 2);

  const settingsPath = "/api/v1/ai/settings";
  const firstKey = "synthetic-persisted-provider-key";
  const replaced = "synthetic-rotated-provider-key";
  const readSettings = await get(settingsPath);
  assert.equal(readSettings.source, "environment");
  const pairedAdmin = tokenStore.redeem({ code: tokenStore.createPairingCode({ scopes: ["read", "operate", "admin"] }).code });
  assert.equal((await http(settingsPath, { token: pairedAdmin.token })).status, 403);
  const change = { provider: "ollama", baseURL: model + "/v1", model: "new-synthetic-model", enabled: true, keyAction: "replace", apiKey: firstKey };
  const save = (body, etag) => get(settingsPath, { body, method: "PUT", etag });
  const saved = await save(change, readSettings.etag);
  assert.equal(saved.source, "saved");
  assert.equal(saved.credential, "stored");
  assert.ok(!JSON.stringify(saved).includes(firstKey));
  assert.deepEqual(probes, []);
  const afterSwitch = await get(endpoint(second.id));
  assert.equal(afterSwitch.granted, false);
  assert.notEqual(afterSwitch.provider.scope, scope);
  assert.deepEqual(afterSwitch.translations, increment.translations);
  assert.equal((await http(endpoint(second.id), { etag: secondStatus.etag, body: translate })).status, 409);
  await get(endpoint(second.id), { etag: secondStatus.etag, body: { action: "enable", providerScope: afterSwitch.provider.scope, confirmOutbound: true } });

  const rotated = await save({ ...change, apiKey: replaced }, saved.etag);
  assert.ok(!JSON.stringify(await get(settingsPath)).includes(replaced));
  const afterRotate = await get(endpoint(second.id));
  assert.equal(afterRotate.granted, false);
  assert.notEqual(afterRotate.provider.scope, afterSwitch.provider.scope);
  assert.equal((await http(settingsPath + "/test", { body: {}, etag: rotated.etag })).status, 428);
  assert.deepEqual(probes, []);
  assert.deepEqual(await get(settingsPath + "/test", { body: { confirmOutbound: true }, etag: rotated.etag }), { ok: true });
  assert.deepEqual(probes, [{ message: "Reply with OK.", authorization: "Bearer " + replaced }]);
  const disabled = await save({ ...change, enabled: false, keyAction: "keep" }, rotated.etag);
  assert.equal(disabled.ready, false);
  assert.equal((await get("/api/v1/meta")).capabilities.ai.providerConfigured, false);
  const offlineAfterDisable = await get(endpoint(second.id));
  assert.equal(offlineAfterDisable.provider, null);
  assert.deepEqual(offlineAfterDisable.translations, increment.translations);
  assert.equal(outbound.length, 2);

  const flash = { provider: "deepseek-flash-low", enabled: true, keyAction: "keep" };
  const noKey = await save(flash, disabled.etag);
  assert.equal(noKey.credential, "unset");
  assert.equal(noKey.ready, false);
  assert.equal(noKey.baseURL, "https://api.deepseek.com");
  assert.equal(noKey.model, "deepseek-flash");
  assert.equal(noKey.reasoningEffort, "low");
  for (const attempt of [
    { baseURL: "https://other.fixture.invalid" },
    { model: "deepseek-v4-pro" },
    { reasoningEffort: "high" },
  ]) {
    const reply = await http(settingsPath, { body: { ...flash, ...attempt }, method: "PUT", etag: noKey.etag });
    assert.equal(reply.status, 400);
    assert.equal((await reply.json()).error.code, "AI_PRESET_FIXED");
  }
  const flashSaved = await save({ ...flash, keyAction: "replace", apiKey: "synthetic-flash-low-key" }, noKey.etag);
  assert.equal(flashSaved.ready, true);
  assert.equal(flashSaved.credential, "stored");
  assert.doesNotMatch(JSON.stringify(flashSaved), /synthetic-flash-low-key/);
  assert.equal(deepseekCalls.length, 0);
  assert.equal((await http(settingsPath + "/test", { body: {}, etag: flashSaved.etag })).status, 428);
  assert.equal(deepseekCalls.length, 0);
  assert.deepEqual(await get(settingsPath + "/test", { body: { confirmOutbound: true }, etag: flashSaved.etag }), { ok: true });
  assert.deepEqual(deepseekCalls[0], { hasFixtureKey: true, body: {
    model: "deepseek-flash", reasoning_effort: "low", temperature: 0, max_tokens: 512,
    messages: [{ role: "user", content: "Reply with OK." }],
  } });

  const third = await installFixture({
    dataDir, fixture: "FlashFixture", instanceRoot,
    defaults: "joinMessage: Fixture value\ndisplayHints: true\napiToken: synthetic-never-translate\n",
  });
  const flashEndpoint = endpoint(third.id);
  const initialFlash = await get(flashEndpoint);
  assert.equal(initialFlash.provider.mode, "external");
  assert.equal(initialFlash.provider.destination, "https://api.deepseek.com");
  assert.equal(initialFlash.granted, false);
  assert.deepEqual(initialFlash.translations, result.translations);
  const flashTranslate = { action: "translate", providerScope: initialFlash.provider.scope };
  assert.equal((await http(flashEndpoint, { body: flashTranslate, etag: initialFlash.etag })).status, 428);
  assert.equal(deepseekCalls.length, 1);
  await get(flashEndpoint, { etag: initialFlash.etag, body: { ...flashTranslate, action: "enable", confirmOutbound: true } });
  assert.equal(deepseekCalls.length, 1);

  nextDeepSeek = "  ";
  assert.equal((await http(flashEndpoint, { body: flashTranslate, etag: initialFlash.etag })).status, 503);
  assert.deepEqual((await get(flashEndpoint)).translations, result.translations);
  nextDeepSeek = '{"translations":["加入消息"]}';
  const flashTranslation = await get(flashEndpoint, { etag: initialFlash.etag, body: flashTranslate });
  assert.equal(flashTranslation.pendingCount, 0);
  assert.deepEqual(flashTranslation.translations, [
    { id: '["joinMessage"]', label: "加入消息" }, { id: '["displayHints"]', label: "显示提示" },
  ]);
  assert.equal(deepseekCalls.length, 3);
  for (const { body, hasFixtureKey } of deepseekCalls.slice(1)) {
    assert.equal(hasFixtureKey, true);
    assert.equal(body.model, "deepseek-flash");
    assert.equal(body.reasoning_effort, "low");
    assert.equal(body.max_tokens, 3072);
    assert.deepEqual(body.response_format, { type: "json_object" });
    assert.deepEqual(JSON.parse(body.messages[1].content), [{ kind: "label", text: "join Message" }]);
    assert.doesNotMatch(JSON.stringify(body), /Fixture value|apiToken|synthetic-never-translate|runtime-only|config\\.yml|FlashFixture/);
  }
  assert.doesNotMatch(JSON.stringify(flashTranslation), /internal reasoning/);
  assert.equal(await readFile(third.target, "utf8"), third.source);
  const restartFlash = await listen(createApp({ config, bus, tokenStore, services: { ...services } }).server);
  const resumedFlash = await get(flashEndpoint, { origin: restartFlash });
  assert.equal(resumedFlash.granted, false);
  assert.deepEqual(resumedFlash.translations, flashTranslation.translations);
  assert.equal(deepseekCalls.length, 3);
});
