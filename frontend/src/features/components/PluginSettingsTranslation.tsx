import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { PluginSettingTranslation, PluginTranslationRequest, PluginTranslationSnapshot, PluginTranslationTarget } from "../../api/plugin-settings-translation";
import { Banner, Button } from "../../components/primitives";

interface Options {
  api: ApiClient;
  instanceId: string;
  componentId: string;
  file?: string | null;
  etag?: string | null;
  canOperate: boolean;
}

interface Scope {
  api: ApiClient;
  target: PluginTranslationTarget;
}

type Result = { scope: Scope; snapshot: PluginTranslationSnapshot };

export function usePluginSettingsTranslation({ api, instanceId, componentId, file, etag, canOperate }: Options) {
  const scope = useMemo(() => file && etag ? { api, target: { instanceId, componentId, file, etag } } : null,
    [api, instanceId, componentId, file, etag]);
  const [result, setResult] = useState<Result | null>(null);
  const [errorScope, setErrorScope] = useState<Scope | null>(null);
  const [busyScope, setBusyScope] = useState<Scope | null>(null);
  const [refresh, setRefresh] = useState(0);
  const manual = useRef<AbortController | null>(null);
  const snapshot = result?.scope === scope ? result?.snapshot ?? null : null;
  const error = !!scope && errorScope === scope;
  const busy = !!scope && busyScope === scope;

  const accept = useCallback((operation: Scope, next: PluginTranslationSnapshot) => {
    if (next.etag === operation.target.etag) setResult({ scope: operation, snapshot: next });
  }, []);

  useEffect(() => {
    if (!scope) return;
    const controller = new AbortController();
    void scope.api.getPluginSettingsTranslation(scope.target, controller.signal)
      .then(next => { if (!controller.signal.aborted) accept(scope, next); })
      .catch(() => { if (!controller.signal.aborted) setErrorScope(scope); });
    return () => controller.abort();
  }, [scope, refresh, accept]);

  useEffect(() => () => manual.current?.abort(), [scope]);

  useEffect(() => {
    if (!scope || !canOperate || !snapshot?.granted || !snapshot.pendingCount || !snapshot.provider || error || busy) return;
    const controller = new AbortController();
    const request: PluginTranslationRequest = { action: "translate", providerScope: snapshot.provider.scope };
    const timer = window.setTimeout(() => {
      void scope.api.updatePluginSettingsTranslation(scope.target, request, controller.signal)
        .then(next => { if (!controller.signal.aborted) accept(scope, next); })
        .catch(() => { if (!controller.signal.aborted) setErrorScope(scope); });
    }, snapshot.working ? 800 : 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [scope, canOperate, snapshot, error, busy, accept]);

  async function changeGrant(request: PluginTranslationRequest) {
    if (!scope || !canOperate) return;
    manual.current?.abort();
    const controller = new AbortController();
    manual.current = controller;
    setBusyScope(scope);
    setErrorScope(null);
    try {
      const next = await scope.api.updatePluginSettingsTranslation(scope.target, request, controller.signal);
      if (!controller.signal.aborted) accept(scope, next);
    } catch {
      if (!controller.signal.aborted) setErrorScope(scope);
    } finally {
      if (manual.current === controller) {
        manual.current = null;
        setBusyScope(null);
      }
    }
  }

  const translations = useMemo(() => Object.fromEntries((snapshot?.translations ?? []).map(
    ({ id, label, description }) => [id, { label, description }],
  )) as Record<string, PluginSettingTranslation | undefined>, [snapshot]);

  return {
    snapshot, translations, canOperate, busy, error,
    enable: (providerScope: string) => changeGrant({ action: "enable", providerScope, confirmOutbound: true }),
    disable: () => changeGrant({ action: "disable" }),
    reload: () => {
      setResult(null);
      setErrorScope(null);
      setRefresh(value => value + 1);
    },
  };
}

export function PluginSettingsTranslationControls({ translation }: { translation: ReturnType<typeof usePluginSettingsTranslation> }) {
  const { snapshot, error, busy, canOperate } = translation;
  const [confirmedScope, setConfirmedScope] = useState<string | null>(null);
  const headingId = useId();
  const actionId = useId();
  const enableButton = useRef<HTMLButtonElement>(null);
  const consentHeading = useRef<HTMLHeadingElement>(null);
  const provider = snapshot?.provider;
  const consentOpen = !!provider && confirmedScope === provider.scope;
  useEffect(() => {
    if (consentOpen) consentHeading.current?.focus();
  }, [consentOpen]);
  if (!error && !snapshot?.granted && !snapshot?.translations.length && !snapshot?.pendingCount && !snapshot?.unavailableCount) return null;

  return (
    <section aria-label="插件设置自动汉化" className="form">
      {error ? (
        <div className="row">
          <Banner tone="warning">暂时无法自动汉化。原文和已载入的译文仍可使用。</Banner>
          <Button variant="secondary" onClick={translation.reload} disabled={busy}>重试翻译状态</Button>
        </div>
      ) : (
        <p role="status">
          {!provider ? "未配置可用的翻译服务。此页可使用原文和本机已缓存译文。" : null}
          {provider && snapshot?.granted && snapshot.pendingCount > 0 ? "正在逐批汉化设置说明…" : null}
          {provider && snapshot?.granted && !snapshot.pendingCount ? "已开启自动汉化。" : null}
          {provider && !snapshot?.granted && snapshot?.translations.length ? "已显示本机缓存的译文。" : null}
          {snapshot?.unavailableCount ? "部分设置说明保留原文。" : null}
        </p>
      )}
      {provider && canOperate && snapshot?.granted ? (
        <div><Button variant="secondary" onClick={() => void translation.disable()} disabled={busy}>关闭自动汉化</Button></div>
      ) : null}
      {provider && canOperate && !snapshot?.granted && !!snapshot?.pendingCount ? (
        <div>
          <button ref={enableButton} className="btn btn--secondary" type="button" aria-controls={actionId} aria-expanded={consentOpen}
            onClick={() => setConfirmedScope(provider.scope)} disabled={busy}>
            开启自动汉化
          </button>
        </div>
      ) : null}
      <div id={actionId} hidden={!consentOpen}>
        {provider && consentOpen ? (
          <div className="form" role="group" aria-labelledby={headingId}>
            <h3 id={headingId} tabIndex={-1} ref={consentHeading} className="section-title">
              {provider.mode === "external" ? "确认向外部翻译服务发送说明" : "允许本机模型翻译说明"}
            </h3>
            <p>{`翻译服务为 ${provider.destination}。`}</p>
            <p>开启后，本会话打开插件设置时会自动发送通过筛选的发布者静态字段名称和说明。译文会缓存至本机。</p>
            <p>配置值、密钥、文件和实例资料保留在本机。</p>
            <div className="row">
              <Button variant="secondary" onClick={() => {
                setConfirmedScope(null);
                enableButton.current?.focus();
              }}>取消</Button>
              <Button variant="primary" disabled={busy} onClick={() => {
                setConfirmedScope(null);
                void translation.enable(provider.scope);
              }}>确认并开启</Button>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
