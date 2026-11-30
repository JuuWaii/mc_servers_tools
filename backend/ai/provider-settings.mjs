import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { createRateLimiter } from "./src/budget.js";
import { isDshBridgeTranslator } from "./src/dsh-bridge.js";
import { createOpenAICompatible, validateBaseURL } from "./src/openai.js";
import { DEEPSEEK_FLASH_LOW, managedAiFetch, managedBaseURL } from "./provider-transport.mjs";

const SERVICES = new WeakMap();
const OLLAMA_BASE = "http://127.0.0.1:11434/v1";
const MAX_FILE_BYTES = 8192;
const MODE = 0o7777;
const PROVIDERS = new Set(["environment", "ollama", "openai-compatible", DEEPSEEK_FLASH_LOW.kind]);
const DSH = new Set(["bing", "google"]);
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
const KEY = /^[!-~]{1,2048}$/;
const REVISION = /^[a-f0-9-]{36}$/;
const EPOCH = () => randomUUID();

export class AiSettingsError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const storeUnavailable = () => new AiSettingsError(503, "AI_SETTINGS_UNAVAILABLE", "无法安全读取或保存本机 AI 设置。");

function protectedDirectory(dir, create) {
  if (create) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  const info = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!info) return false;
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & MODE) !== 0o700) throw storeUnavailable();
  return true;
}

function assertProtectedFile(info) {
  if (!info.isFile() || info.uid !== process.getuid() || (info.mode & MODE) !== 0o600 ||
      info.nlink !== 1 || info.size > MAX_FILE_BYTES) throw storeUnavailable();
}

function storedRecord(file) {
  let fd;
  try {
    try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
    const info = fs.fstatSync(fd);
    assertProtectedFile(info);
    const bytes = Buffer.alloc(info.size + 1);
    const size = fs.readSync(fd, bytes, 0, bytes.length, 0);
    const latest = fs.fstatSync(fd);
    if (size !== info.size || latest.size !== info.size || latest.mtimeMs !== info.mtimeMs || latest.ctimeMs !== info.ctimeMs) throw storeUnavailable();
    const value = JSON.parse(bytes.toString("utf8", 0, size));
    if (value?.version !== 1 || !REVISION.test(value.revision ?? "") || typeof value.enabled !== "boolean" ||
        !PROVIDERS.has(value.provider)) throw storeUnavailable();
    if (value.provider === "environment") {
      if (value.baseURL !== null || value.model !== null || value.apiKey !== null) throw storeUnavailable();
    } else if (!value.baseURL || managedBaseURL(value.baseURL, value.provider) !== value.baseURL ||
        typeof value.model !== "string" || !MODEL.test(value.model) ||
        (value.apiKey !== null && (typeof value.apiKey !== "string" || !KEY.test(value.apiKey)))) throw storeUnavailable();
    if (value.provider === DEEPSEEK_FLASH_LOW.kind && value.model !== DEEPSEEK_FLASH_LOW.model) throw storeUnavailable();
    return value;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function persistRecord(dir, file, value) {
  protectedDirectory(dir, true);
  const previous = fs.lstatSync(file, { throwIfNoEntry: false });
  if (previous) assertProtectedFile(previous);
  const tmp = join(dir, `.draft-${randomUUID()}`);
  try {
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(value) + "\n");
      fs.fsyncSync(fd);
      assertProtectedFile(fs.fstatSync(fd));
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    // The replacement is visible after rename. A filesystem without directory
    // fsync still uses the published settings in this process.
    try {
      const dirFd = fs.openSync(dir, "r");
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch { /* directory fsync is not supported on every filesystem */ }
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* already renamed or never created */ }
  }
}

function legacyProvider(config, translator, lookupEnv) {
  const ai = config.ai ?? {};
  const route = ai.translatorProvider ?? "bing";
  if (isDshBridgeTranslator(translator) && DSH.has(route)) {
    return { kind: "dsh", destination: `DSH · ${route === "bing" ? "Bing" : "Google"}`, route, translator, credential: "environment", baseURL: null, model: null };
  }
  if (!ai.baseURL || !ai.model) return null;
  let parsed;
  try { parsed = validateBaseURL(ai.baseURL); } catch { return null; }
  if (parsed.search || parsed.hash) return null;
  const kind = LOOPBACK.has(parsed.hostname) ? "ollama" : "openai-compatible";
  if (parsed.protocol !== "https:" && kind !== "ollama") return null;
  const key = ai.apiKeyEnv ? lookupEnv(ai.apiKeyEnv) : kind === "ollama" ? "mc001-local-model" : null;
  return {
    kind, baseURL: parsed.href.replace(/\/+$/, ""), model: ai.model, destination: parsed.origin,
    key: typeof key === "string" && key.length ? key : null,
    credential: ai.apiKeyEnv && key ? "environment" : "unset",
  };
}

function configuredProvider(record) {
  const { provider: kind, baseURL, model, apiKey } = record;
  return {
    kind, baseURL, model, destination: new URL(baseURL).origin,
    key: apiKey ?? (kind === "ollama" ? "mc001-local-model" : null),
    credential: apiKey ? "stored" : "unset",
    ...(kind === DEEPSEEK_FLASH_LOW.kind ? { reasoningEffort: DEEPSEEK_FLASH_LOW.reasoningEffort } : {}),
  };
}

function parseChange(body, previous) {
  if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.enabled !== "boolean" ||
      !PROVIDERS.has(body.provider) || !["keep", "replace", "clear"].includes(body.keyAction)) {
    throw new AiSettingsError(400, "AI_SETTINGS_INVALID", "请选择提供方和启用状态。");
  }
  if (body.provider === "environment") {
    if (body.keyAction !== "keep") throw new AiSettingsError(400, "AI_ENV_KEY_UNCHANGED", "启动环境中的密钥应通过原启动配置更改。");
    return { enabled: body.enabled, provider: body.provider, baseURL: null, model: null, apiKey: null };
  }
  const preset = body.provider === DEEPSEEK_FLASH_LOW.kind ? DEEPSEEK_FLASH_LOW : null;
  const { baseURL: rawBaseURL = preset?.baseURL, model: rawModel = preset?.model } = body;
  const baseURL = managedBaseURL(typeof rawBaseURL === "string" ? rawBaseURL.trim() : null, body.provider);
  const model = typeof rawModel === "string" ? rawModel.trim() : null;
  if (preset && (baseURL !== preset.baseURL || model !== preset.model ||
      (body.reasoningEffort !== undefined && body.reasoningEffort !== preset.reasoningEffort))) {
    throw new AiSettingsError(400, "AI_PRESET_FIXED", "DeepSeek Flash 低推理预设使用固定的官方地址、模型和推理级别。");
  }
  if (!baseURL) throw new AiSettingsError(400, "AI_BASE_URL_INVALID", body.provider === "ollama"
    ? "请输入本机 HTTP API 地址，例如 http://127.0.0.1:11434/v1。"
    : "请输入公网 HTTPS API 基础地址，地址中不能含凭据、查询或片段。");
  if (!model || !MODEL.test(model)) throw new AiSettingsError(400, "AI_MODEL_INVALID", "请输入有效的模型名称。");
  let apiKey = null;
  if (body.keyAction === "keep" && previous?.provider === body.provider && previous.baseURL === baseURL) apiKey = previous.apiKey;
  if (body.keyAction === "replace") {
    if (typeof body.apiKey !== "string" || !KEY.test(body.apiKey)) {
      throw new AiSettingsError(400, "AI_API_KEY_INVALID", "请输入有效的 API 密钥。");
    }
    apiKey = body.apiKey;
  }
  return { enabled: body.enabled, provider: body.provider, baseURL, model, apiKey };
}

function etagOf(revision) {
  return `"${revision}"`;
}

export function createAiProviderSettings({ config, translator, lookupEnv = name => process.env[name], transport }) {
  const dir = join(config.dataDir, "ai-settings");
  const file = join(dir, "provider.json");
  const limit = createRateLimiter({ maxPerWindow: 6, windowMs: 60_000 });
  let stored;
  let revision = EPOCH();
  let lease = new AbortController();

  function load() {
    if (stored !== undefined) return stored;
    try {
      stored = protectedDirectory(dir, false) ? storedRecord(file) : null;
      if (stored) revision = stored.revision;
      return stored;
    } catch { throw storeUnavailable(); }
  }

  function effective() {
    const record = load();
    const environment = !record || record.provider === "environment";
    const provider = environment ? legacyProvider(config, translator, lookupEnv) : configuredProvider(record);
    const enabled = record?.enabled ?? !!(provider?.key || provider?.translator || translator?.translate);
    return { enabled, provider, environment, saved: !!record, revision, signal: lease.signal, ready: enabled && !!(provider?.key || provider?.translator) };
  }

  function status() {
    const current = effective();
    const { provider } = current;
    const ai = config.ai ?? {};
    const hasStartupSettings = !!(provider || translator?.translate ||
      ai.baseURL || ai.model || ai.apiKeyEnv || ai.dshBridgeOrigin || ai.dshBridgeTokenEnv);
    const suggested = !stored && !hasStartupSettings ? DEEPSEEK_FLASH_LOW : null;
    const reasoningEffort = provider?.reasoningEffort ?? suggested?.reasoningEffort;
    return {
      etag: etagOf(current.revision),
      source: stored ? "saved" : hasStartupSettings ? "environment" : "default",
      enabled: current.enabled,
      provider: stored?.provider ?? suggested?.kind ?? "environment",
      effectiveProvider: provider?.kind ?? null,
      baseURL: suggested?.baseURL ?? (current.environment ? managedBaseURL(provider?.baseURL, provider?.kind) : stored.baseURL),
      model: provider?.model ?? suggested?.model ?? null,
      credential: provider?.credential ?? "unset",
      ready: current.ready,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
  }

  function assertMatch(ifMatch) {
    load();
    if (!ifMatch) throw new AiSettingsError(428, "AI_SETTINGS_PRECONDITION_REQUIRED", "请先读取当前 AI 设置。");
    if (ifMatch !== etagOf(revision)) throw new AiSettingsError(412, "AI_SETTINGS_CHANGED", "AI 设置已变化，请重新读取后再提交。");
  }

  function save(body, ifMatch) {
    assertMatch(ifMatch);
    const next = parseChange(body, stored);
    if (stored && Object.keys(next).every(key => next[key] === stored[key])) return status();
    const committed = { version: 1, revision: EPOCH(), ...next };
    try { persistRecord(dir, file, committed); }
    catch { throw storeUnavailable(); }
    stored = committed;
    revision = committed.revision;
    lease.abort();
    lease = new AbortController();
    return status();
  }

  function openai(current, { guarded = !current.environment, fetchImpl } = {}) {
    const { provider } = current;
    if (!current.ready || !provider?.key) return null;
    const baseURL = guarded ? managedBaseURL(provider.baseURL, provider.kind) : provider.baseURL;
    if (!baseURL) return null;
    return createOpenAICompatible({
      baseURL, model: provider.model, apiKey: provider.key, timeoutMs: config.ai?.timeoutMs,
      reasoningEffort: provider.reasoningEffort,
      fetchImpl: guarded ? managedAiFetch(baseURL, provider.kind, { ...transport, ...(fetchImpl ? { fetchImpl } : {}) }) : fetchImpl,
    });
  }

  async function testConnection({ ifMatch, confirmed, signal }) {
    assertMatch(ifMatch);
    if (confirmed !== true) throw new AiSettingsError(428, "AI_CONNECTION_CONFIRMATION_REQUIRED", "请确认发送固定测试消息。");
    const current = effective();
    if (!current.ready) throw new AiSettingsError(409, "AI_PROVIDER_UNAVAILABLE", "请先启用并配置翻译服务。");
    const client = openai(current, { guarded: true });
    if (!client && !current.provider.translator) {
      throw new AiSettingsError(400, "AI_TEST_TARGET_INVALID", "当前启动地址不符合测试连接的网络限制。");
    }
    const deadlineMs = current.provider.kind === DEEPSEEK_FLASH_LOW.kind ? 20_000 : 8000;
    const deadline = AbortSignal.any([current.signal, AbortSignal.timeout(deadlineMs), ...(signal ? [signal] : [])]);
    try { await limit.acquire(deadline); }
    catch { throw new AiSettingsError(429, "AI_CONNECTION_RATE_LIMITED", "连接测试次数过多，请稍后再试。"); }
    try {
      deadline.throwIfAborted();
      const { translator, route } = current.provider;
      if (translator) {
        await translator.translate(translator.resolve({ text: "Hello.", targetLanguage: "zh-CN", provider: route }), deadline);
      } else {
        const options = current.provider.kind === DEEPSEEK_FLASH_LOW.kind ? { signal: deadline, maxTokens: 512 } : { signal: deadline };
        const reply = await client.complete([{ role: "user", content: "Reply with OK." }], options);
        if (!reply.trim()) throw new Error("Empty response");
      }
      deadline.throwIfAborted();
      return { ok: true };
    } catch {
      throw new AiSettingsError(502, "AI_CONNECTION_FAILED", "无法连接所选翻译服务，请检查地址、模型和 API 密钥。");
    }
  }

  return { effective, status, save, openai, testConnection };
}

export function getAiProviderSettings(config, services) {
  if (typeof config?.dataDir !== "string" || !services || typeof services !== "object") return null;
  let store = SERVICES.get(services);
  if (!store) {
    store = createAiProviderSettings({ config, translator: services.translator, transport: services.aiSettingsTransport });
    SERVICES.set(services, store);
  }
  return store;
}

export function aiProviderConfigured(config, services) {
  try {
    const current = getAiProviderSettings(config, services)?.effective();
    if (current) return current.ready || (current.enabled && current.environment && !!services.translator);
    const ai = config.ai ?? {};
    return !!(services?.translator || (ai.baseURL && ai.model && ai.apiKeyEnv && process.env[ai.apiKeyEnv]));
  } catch { return false; }
}
