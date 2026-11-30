import { useCallback, useState } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import { useAsync } from "../../app/hooks";
import { Dialog } from "../../components/dialog";
import { Banner, Button, ErrorState, Spinner } from "../../components/primitives";
import type { PluginSetting, PluginSettingChange } from "./plugin-settings-types";
import { PluginSettingsTranslationControls, usePluginSettingsTranslation } from "./PluginSettingsTranslation";
import type { PluginSettingTranslation } from "../../api/plugin-settings-translation";

interface PluginSettingsProps {
  api: ApiClient;
  instanceId: string;
  componentId: string;
  componentName?: string;
  instanceState?: string;
  onClose: () => void;
}

export function PluginSettingsPanel(props: PluginSettingsProps) {
  return <SettingsDialog key={JSON.stringify([props.instanceId, props.componentId])} {...props} />;
}

function SettingsDialog({ api, instanceId, componentId, componentName, instanceState, onClose }: PluginSettingsProps) {
  const [file, setFile] = useState<string>();
  const [draft, setDraft] = useState<{ etag: string; values: Record<string, string | boolean> }>();
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [state, reload] = useAsync(() => api.readPluginSettings(instanceId, componentId, file), [api, instanceId, componentId, instanceState, file]);
  const view = state.data;
  const doc = view?.document && (!file || view.document.file === file) ? view.document : null;
  const translation = usePluginSettingsTranslation({ api, instanceId, componentId,
    file: doc?.readOnlyReason ? null : doc?.file, etag: doc?.etag, canOperate: view?.canOperate ?? false });
  const conflict = (error instanceof ApiError && error.status === 412) || Boolean(draft && doc && draft.etag !== doc.etag);
  const editable = state.status === "success" && view?.writable === true && (instanceState === undefined || instanceState === "stopped") && !saving && !conflict;
  const close = useCallback(() => { if (!saving) onClose(); }, [onClose, saving]);
  const changes: PluginSettingChange[] = (doc?.fields ?? []).flatMap((field) => {
    const value = draft?.values[field.id];
    return value !== undefined && value !== field.value ? [{ id: field.id, value }] : [];
  });

  function reset() {
    setDraft(undefined);
    setError(null);
    setNotice(undefined);
  }

  async function save() {
    if (!doc || !editable || changes.length === 0) return;
    setSaving(true);
    setError(null);
    setNotice(undefined);
    try {
      const result = await api.writePluginSettings(instanceId, componentId, doc.file, doc.etag, changes);
      setDraft(undefined);
      setNotice(result.restartRequired ? "已保存，下次启动实例时生效。" : "没有需要写入的变更。");
      reload();
    } catch (caught) {
      setError(caught);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open title="插件设置" description={componentName} onClose={close} footer={
      <>
        <Button onClick={close} disabled={saving}>关闭</Button>
        <Button variant="primary" disabled={!editable || changes.length === 0} onClick={() => void save()}>
          {saving ? "正在保存…" : "保存配置"}
        </Button>
      </>
    }>
      {state.status === "loading" ? <Spinner label="正在读取插件配置" /> : null}
      {state.status === "error" ? <ErrorState error={state.error} onRetry={reload} /> : null}
      {notice ? <Banner tone="info">{notice}</Banner> : null}
      {conflict ? (
        <Banner tone="warning">
          配置已变化。重新读取后可继续编辑。
          <Button onClick={() => { reset(); reload(); }}>重新读取配置</Button>
        </Banner>
      ) : error ? <ErrorState error={error} /> : null}
      {state.status === "success" && !doc ? <p>此插件目录暂无可编辑的配置。插件首次启用后可重新查看。</p> : null}
      {doc && view ? (
        <>
          {view.files.length > 1 ? (
            <label className="field">
              <span className="field__label">配置文件</span>
              <select className="field__input" value={doc.file} disabled={saving || state.status !== "success"} onChange={(event) => {
                reset();
                setFile(event.target.value);
              }}>
                {view.files.map((name) => <option key={name} value={name}>{name}</option>)}
              </select>
            </label>
          ) : <p className="mono">{doc.file}</p>}
          {doc.readOnlyReason ? <Banner tone="warning">{doc.readOnlyReason}</Banner> : !view.writable ? <p>需要操作权限且实例已停服才能保存。</p> : null}
          {doc.readOnlyReason ? null : <PluginSettingsTranslationControls translation={translation} />}
          <div className="grid-stack">
            {doc.fields.map((field) => (
              <SettingField key={field.id} field={field} value={draft?.values[field.id] ?? field.value} disabled={!editable} translated={translation.translations[field.id]}
                onChange={(value) => setDraft((current) => ({ etag: current?.etag ?? doc.etag, values: { ...current?.values, [field.id]: value } }))} />
            ))}
          </div>
        </>
      ) : null}
    </Dialog>
  );
}

function SettingField({ field, value, disabled, translated, onChange }: {
  field: PluginSetting;
  value: string | boolean | null;
  disabled: boolean;
  translated?: PluginSettingTranslation;
  onChange: (value: string | boolean) => void;
}) {
  const title = translated?.label ?? field.label ?? field.key;
  return (
    <label className="field">
      <span className="field__label">{title}</span>
      <code>{field.path.join(" → ")}</code>
      {translated?.description ? <span className="field-hint" lang="zh">{translated.description}</span> : null}
      {field.description ? <span className="field-hint" lang="en">{field.description}</span> : null}
      {field.kind === "unsupported" ? <span className="field-hint">{field.sensitive ? "敏感值已隐藏" : "保留原值"}</span> : null}
      {field.kind === "boolean" ? (
        <select aria-label={title} className="field__input" value={String(value)} disabled={disabled} onChange={(event) => onChange(event.target.value === "true")}>
          <option value="true">是 · true</option>
          <option value="false">否 · false</option>
        </select>
      ) : null}
      {field.kind === "enum" ? (
        <select aria-label={title} className="field__input" value={String(value)} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
          {!field.options?.includes(String(field.value)) ? <option value={String(field.value)}>{String(field.value)}（当前值）</option> : null}
          {field.options?.map((option) => <option key={option} value={option}>{option}</option>)}
        </select>
      ) : null}
      {field.kind === "number" || field.kind === "text" ? (
        <input aria-label={title} className="field__input" value={String(value ?? "")} disabled={disabled} type="text"
          inputMode={field.kind === "number" ? "decimal" : undefined} onChange={(event) => onChange(event.target.value)} />
      ) : null}
    </label>
  );
}
