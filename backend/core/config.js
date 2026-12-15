import os from 'node:os';
import path from 'node:path';

export const VERSION = '0.100.0';
export const HOST = '127.0.0.1';
export const DEFAULT_HTTP_TIMEOUTS = Object.freeze({ requestTimeoutMs: 30000, headersTimeoutMs: 10000, keepAliveTimeoutMs: 5000 });

/**
 * Load runtime configuration from environment. The API always binds loopback;
 * remote exposure is an explicit, unimplemented capability (see docs/API.md).
 * @param {Record<string, string | undefined>} [env]
 */
export function loadConfig(env = process.env) {
  const dataDir = env.MC001_DATA_DIR ? path.resolve(env.MC001_DATA_DIR) : path.join(os.homedir(), 'Library', 'Application Support', 'MC001');
  const rawPort = env.MC001_PORT ? Number(env.MC001_PORT) : 0;
  if (!Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65535) {
    throw new Error('MC001_PORT 必须是 0..65535 的整数');
  }
  if (rawPort !== 0 && rawPort < 30000) {
    throw new Error('MC001_PORT 若显式指定，必须 >= 30000（避免与 Minecraft 端口/用户服务冲突；测试使用系统分配端口）');
  }
  const panelListenerRawPort = env.MC001_PANEL_LISTENER_PORT ? Number(env.MC001_PANEL_LISTENER_PORT) : 0;
  if (!Number.isInteger(panelListenerRawPort) || panelListenerRawPort < 0 || panelListenerRawPort > 65535) {
    throw new Error('MC001_PANEL_LISTENER_PORT 必须是 0..65535 的整数');
  }
  if (panelListenerRawPort !== 0 && panelListenerRawPort < 30000) {
    throw new Error('MC001_PANEL_LISTENER_PORT 若显式指定，必须 >= 30000（测试/ceremony 使用 0 由系统分配）');
  }
  const ai = {
    maxChars: 40000,
    maxCalls: 10,
    maxTokens: 10000,
    translatorProvider: env.MC001_AI_TRANSLATOR ?? 'bing',
    baseURL: env.MC001_AI_BASE_URL ?? null,
    apiKeyEnv: env.MC001_AI_KEY_ENV ?? null,
    model: env.MC001_AI_MODEL ?? null,
    dshBridgeOrigin: env.MC001_AI_DSH_ORIGIN ?? null,
    dshBridgeTokenEnv: env.MC001_AI_DSH_TOKEN_ENV ?? null,
    timeoutMs: Number(env.MC001_AI_TIMEOUT_MS ?? 30000),
  };
  if (ai.baseURL) {
    let parsed;
    try {
      parsed = new URL(ai.baseURL);
    } catch {
      throw new Error('MC001_AI_BASE_URL 不是合法 URL');
    }
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
      throw new Error('MC001_AI_BASE_URL 必须是 https 或 loopback http（拒绝明文远端）');
    }
  }
  if (ai.apiKeyEnv && !/^[A-Z][A-Z0-9_]*$/.test(ai.apiKeyEnv)) {
    throw new Error('MC001_AI_KEY_ENV 必须是环境变量名（不存 key 值）');
  }
  if (ai.dshBridgeOrigin || ai.dshBridgeTokenEnv) {
    if (ai.baseURL || ai.apiKeyEnv || ai.model || !ai.dshBridgeOrigin ||
        !/^[A-Z][A-Z0-9_]*$/.test(ai.dshBridgeTokenEnv ?? '')) {
      throw Object.assign(new Error('DSH bridge 需要独立的 origin 和 token 环境变量名'), { code: 'AI_DSH_CONFIG_INVALID' });
    }
  }
  return {
    host: HOST,
    port: rawPort,
    dataDir,
    dbFile: path.join(dataDir, 'data', 'mc001.sqlite'),
    tokenFile: path.join(dataDir, 'runtime', 'session-token'),
    token: env.MC001_TOKEN ?? null,
    version: VERSION,
    // Existing installations can opt out of archive operations explicitly.
    backupsEnabled: env.MC001_BACKUPS_ENABLED === undefined || env.MC001_BACKUPS_ENABLED === '1',
    allowHotBackups: env.MC001_ALLOW_HOT_BACKUPS === '1',
    // R6 remote is explicit opt-in; loopback remains the default bind. TLS is
    // provided by a reverse proxy (docs/REMOTE.md); this daemon never opens a
    // public listener by itself.
    shellNonce: env.MC001_SHELL_NONCE ?? null,
    remoteEnabled: env.MC001_REMOTE === '1',
    panelCredentialsEnabled: env.MC001_PANEL_CREDENTIALS === '1',
    panelListenerEnabled: env.MC001_PANEL_LISTENER === '1',
    panelListenerPort: panelListenerRawPort,
    remoteOrigins: (env.MC001_REMOTE_ORIGINS ?? '')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
    ai,
    limits: {
      maxBodyBytes: 1024 * 1024,
      eventBufferSize: 1000,
      heartbeatMs: 15000,
      ...DEFAULT_HTTP_TIMEOUTS,
      sseMaxPerSession: 2,
      sseMaxGlobal: 32,
      sseMaxPending: 100,
      authFailuresPerMinute: 20,
    },
  };
}
