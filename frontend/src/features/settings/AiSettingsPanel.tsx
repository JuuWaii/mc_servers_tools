import { useEffect, useState } from "react";
import type { AiProviderChange, AiProviderChoice, AiProviderStatus } from "../../api/ai-settings";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import { useAsync } from "../../app/hooks";
import { Banner, Button, ErrorState, Spinner } from "../../components/primitives";

const DEFAULT_OLLAMA = "http://127.0.0.1:11434/v1";
const DEEPSEEK = { baseURL: "https://api.deepseek.com", model: "deepseek-flash" };
const PROVIDER_NAMES: Record<NonNullable<AiProviderStatus["effectiveProvider"]>, string> = {
  ollama: "本机 Ollama", "openai-compatible": "自定义 OpenAI-compatible", dsh: "DSH 翻译桥",
  "deepseek-flash-low": "DeepSeek Flash · 低推理",
};

interface Draft {
  enabled: boolean;
  provider: AiProviderChoice;
  baseURL: string;
  model: string;
}

function draftOf(settings: AiProviderStatus): Draft {
  return { enabled: settings.enabled, provider: settings.provider, baseURL: settings.baseURL ?? (settings.provider === "ollama" ? DEFAULT_OLLAMA : ""), model: settings.model ?? "" };
}

export function AiSettingsPanel({ api, onChanged }: { api: ApiClient; onChanged: () => void }) {
  const [state, refresh] = useAsync(() => api.getAiSettings(), [api]);
  return (
    <section aria-labelledby="ai-settings-title" className="settings-panel">
      <h2 className="section-title" id="ai-settings-title" tabIndex={-1}>AI 翻译</h2>
      {state.status === "loading" ? <Spinner label="正在读取 AI 设置" /> : null}
      {state.status === "error" && state.error instanceof ApiError && state.error.status === 403 ? (
        <Banner tone="info">请在这台电脑的控制台用本机管理员会话管理 AI 设置。</Banner>
      ) : state.status === "error" ? <ErrorState error={state.error} onRetry={refresh} compact /> : null}
      {state.status === "success" && state.data ? (
        <AiSettingsForm key={state.data.etag} initial={state.data} api={api} onChanged={onChanged} reload={refresh} />
      ) : null}
    </section>
  );
}

function AiSettingsForm({ api, initial, onChanged, reload }: { api: ApiClient; initial: AiProviderStatus; onChanged: () => void; reload: () => void }) {
  const [saved, setSaved] = useState(initial);
  const [draft, setDraft] = useState(() => draftOf(initial));
  const [key, setKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [operation, setOperation] = useState<AbortController | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [testing, setTesting] = useState(false);
  useEffect(() => () => operation?.abort(), [operation]);

  const current = draftOf(saved);
  const managedProvider = draft.provider !== "environment";
  const deepseek = draft.provider === "deepseek-flash-low";
  const dirty = !!key || clearKey || Object.entries(current).some(([name, value]) => draft[name as keyof Draft] !== value);
  const submitting = operation !== null;
  const stale = error instanceof ApiError && error.status === 412;
  const sameCredential = saved.credential === "stored" && saved.provider === draft.provider && current.baseURL === draft.baseURL;

  function change<K extends keyof Draft>(name: K, value: Draft[K]) {
    setDraft(previous => ({ ...previous, [name]: value }));
    setTesting(false);
    setMessage("");
  }

  function chooseProvider(provider: AiProviderChoice) {
    const retained = provider === saved.provider || (saved.provider === "environment" && saved.effectiveProvider === provider);
    setDraft(previous => ({ ...previous, provider, ...(provider === "deepseek-flash-low" ? DEEPSEEK : {
      baseURL: retained ? current.baseURL : provider === "ollama" ? DEFAULT_OLLAMA : "",
      model: retained ? current.model : "",
    }) }));
    setKey("");
    setClearKey(false);
    setTesting(false);
    setMessage("");
  }

  async function save() {
    if (!dirty || stale || submitting) return;
    const change: AiProviderChange = { provider: draft.provider, enabled: draft.enabled,
      keyAction: managedProvider && key ? "replace" : managedProvider && clearKey ? "clear" : "keep",
      ...(managedProvider && key ? { apiKey: key } : {}),
      ...(managedProvider && !deepseek ? { baseURL: draft.baseURL, model: draft.model } : {}),
    };
    const controller = new AbortController();
    setOperation(controller);
    setError(null);
    setMessage("");
    try {
      const next = await api.saveAiSettings(change, saved.etag, controller.signal);
      if (controller.signal.aborted) return;
      setSaved(next);
      setDraft(draftOf(next));
      setKey("");
      setClearKey(false);
      setTesting(false);
      setMessage("AI 设置已保存。");
      onChanged();
    } catch (caught) {
      if (!controller.signal.aborted) setError(caught);
    } finally { if (!controller.signal.aborted) setOperation(null); }
  }

  async function testConnection() {
    if (dirty || stale || submitting || !saved.ready) return;
    const controller = new AbortController();
    setOperation(controller);
    setTesting(false);
    setError(null);
    setMessage("");
    try {
      const result = await api.testAiConnection(saved.etag, controller.signal);
      if (!controller.signal.aborted && result.ok) setMessage("连接测试成功。");
    } catch (caught) {
      if (!controller.signal.aborted) setError(caught);
    } finally { if (!controller.signal.aborted) setOperation(null); }
  }

  return (
    <form className="form" autoComplete="off" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <fieldset className="settings-provider" disabled={submitting}>
        <legend className="sr-only">翻译服务设置</legend>
        <div className="settings-row">
          <label className="checkline"><input type="checkbox" checked={draft.enabled} onChange={event => change("enabled", event.target.checked)} />启用 AI 翻译</label>
          <span className="settings-status" data-ready={saved.enabled && saved.ready}>
            {submitting ? "处理中…" : dirty ? "有未保存修改" : !saved.enabled ? "已停用" : saved.ready ? "已配置" : "待配置"}
          </span>
        </div>
        <label className="field"><span className="field__label">提供方</span>
          <select className="field__input" value={draft.provider} onChange={event => chooseProvider(event.target.value as AiProviderChoice)}>
            <option value="ollama">本机 Ollama</option>
            <option value="deepseek-flash-low">DeepSeek Flash · 低推理</option>
            <option value="openai-compatible">自定义 OpenAI-compatible</option>
            <option value="environment">沿用启动环境</option>
          </select>
        </label>
        {managedProvider ? (
          <>
            {deepseek ? (
              <p className="field-hint"><span className="mono">{DEEPSEEK.baseURL} · {DEEPSEEK.model}</span></p>
            ) : (
              <>
                <label className="field settings-provider__endpoint"><span className="field__label">API 基础地址</span>
                  <input className="field__input mono" type="url" required value={draft.baseURL} onChange={event => change("baseURL", event.target.value)}
                    placeholder={draft.provider === "ollama" ? DEFAULT_OLLAMA : "https://api.example.com/v1"} />
                </label>

                <label className="field settings-provider__model"><span className="field__label">模型</span>
                  <input className="field__input mono" required value={draft.model} onChange={event => change("model", event.target.value)} />
                </label>
              </>
            )}
            <label className="field"><span className="field__label">API 密钥</span>
              <input className="field__input mono" type="password" autoComplete="new-password" value={key} maxLength={2048}
                aria-describedby="ai-key-status" onChange={event => { setKey(event.target.value); setClearKey(false); setTesting(false); setMessage(""); }} />
            </label>
            <p className="field-hint" id="ai-key-status">
              {sameCredential ? (clearKey ? "保存后清除 API 密钥。" : "已保存 API 密钥。留空保留现有密钥。")
                : draft.provider === "ollama" ? "本机服务允许留空。" : "当前地址需要配置 API 密钥。"}
            </p>
            {sameCredential ? (
              <Button onClick={() => { setClearKey(value => !value); setKey(""); setTesting(false); setMessage(""); }}>
                {clearKey ? "取消清除" : "清除已保存密钥"}
              </Button>
            ) : null}
          </>
        ) : (
          <p className="field-hint">
            {saved.effectiveProvider && saved.provider === "environment"
              ? `启动配置使用 ${PROVIDER_NAMES[saved.effectiveProvider]}${saved.baseURL ? ` · ${saved.baseURL}` : ""}${saved.model ? ` · ${saved.model}` : ""}。`
              : "使用守护进程启动时提供的翻译服务配置。"}
            {saved.provider === "environment" && saved.credential === "environment" ? "密钥由启动环境提供。" : null}
          </p>
        )}
      </fieldset>
      <div className="settings-privacy">
        <strong>授权与隐私</strong>
        <p className="field-hint">自动汉化需在各插件中单独授权。翻译时会将待译文本发给所选服务。停用后仍可查看原文和缓存译文。</p>
      </div>
      <div className="settings-actions">
        <Button variant="primary" type="submit" disabled={!dirty || stale || submitting}>保存 AI 设置</Button>
        <Button variant="secondary" disabled={dirty || stale || submitting || !saved.ready} onClick={() => setTesting(true)}>测试连接</Button>
      </div>
      {dirty && saved.ready ? <p className="field-hint">保存修改后可测试连接。</p> : null}
      {testing ? (
        <div className="form" role="group" aria-label="确认测试 AI 连接">
          <p>向 {saved.baseURL ?? "启动配置的翻译服务"} 发送一条固定测试消息。</p>
          <div className="row">
            <Button onClick={() => setTesting(false)}>取消</Button>
            <Button variant="primary" onClick={() => void testConnection()}>确认测试</Button>
          </div>
        </div>
      ) : null}
      {message ? <Banner tone="success" role="status">{message}</Banner> : null}
      {error ? <ErrorState error={error} onRetry={stale ? reload : undefined} compact /> : null}
    </form>
  );
}
