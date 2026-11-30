import { useState } from "react";
import type { FormEvent } from "react";
import type { ApiClient } from "../../api/client";
import type { ServerPropertiesPatch, ServerPropertyDefinition } from "../../api/types";
import { ApiError } from "../../api/errors";
import { useAsync } from "../../app/hooks";
import { Banner, Button, EmptyState, ErrorState, Spinner } from "../../components/primitives";
import "./server-properties.css";

const BOOLEAN = [{ value: "true", label: "开启" }, { value: "false", label: "关闭" }];
const CUSTOM = "__mc001_custom__";
const ONLINE_MODE = "online-mode";
const ONLINE_MODE_HELP = "关闭后，服务器跳过 Minecraft 账号验证，其他人可能冒用玩家名。玩家 UUID 可能变化，原有玩家数据、白名单和管理员权限可能无法对应。";

function validValue(value: string, field?: ServerPropertyDefinition) {
  if (value.includes("\0") || value.length > 8192) return false;
  if (field?.type === "integer") {
    const number = Number(value);
    return /^[+-]?\d+$/.test(value) && Number.isSafeInteger(number) && number >= (field.min ?? number) && number <= (field.max ?? number);
  }
  if (field?.type === "boolean") return BOOLEAN.some(option => option.value === value);
  if (field?.type === "enum" && !field.custom) return Boolean(field.options?.some(option => option.value === value));
  return true;
}

function PropertyInput({ id, field, value, onChange, invalid, describedBy }: {
  id: string;
  field?: ServerPropertyDefinition;
  value: string;
  onChange: (value: string) => void;
  invalid?: boolean;
  describedBy?: string;
}) {
  const [custom, setCustom] = useState(false);
  const options = field?.type === "boolean" ? BOOLEAN : field?.type === "enum" ? field.options : undefined;
  if (options) {
    const known = options.some(option => option.value === value);
    const customMode = field?.custom && (custom || (!known && value !== ""));
    return (
      <>
        <select id={id} className="field__input" value={customMode ? CUSTOM : value} aria-invalid={invalid || undefined} aria-describedby={describedBy}
          onChange={event => {
            if (event.target.value === CUSTOM) setCustom(true);
            else { setCustom(false); onChange(event.target.value); }
          }}>
          {!customMode && !known ? <option value={value}>{value ? `现有值 · ${value}` : "请选择"}</option> : null}
          {options.map(option => <option key={option.value} value={option.value}>{option.label} · {option.value}</option>)}
          {field?.custom ? <option value={CUSTOM}>自定义值</option> : null}
        </select>
        {customMode ? <input className="field__input mono" aria-label="自定义属性值" value={value} onChange={event => onChange(event.target.value)} /> : null}
      </>
    );
  }
  if (field?.type === "multiline" || value.includes("\n") || value.includes("\r")) {
    return <textarea id={id} className="field__input mono" rows={3} spellCheck={false}
      aria-invalid={invalid || undefined} value={value} onChange={event => onChange(event.target.value)} />;
  }
  const number = field?.type === "integer";
  return <input id={id} className="field__input" type={number && (value === "" || /^[+-]?\d+$/.test(value)) ? "number" : "text"}
    min={field?.min} max={field?.max} step={number ? 1 : undefined} inputMode={number ? "numeric" : undefined}
    aria-invalid={invalid || undefined} value={value} onChange={event => onChange(event.target.value)} />;
}

export function ServerPropertiesPanel({ api, instanceId, instanceState, onNotify, onInstanceChanged }: {
  api: ApiClient;
  instanceId: string;
  instanceState?: string;
  onInstanceChanged?: () => void;
  onNotify: (message: string) => void;
}) {
  const [read, reload] = useAsync(() => api.readServerProperties(instanceId), [api, instanceId, instanceState]);
  const [edits, setEdits] = useState<Record<number, string | null>>({});
  const [additions, setAdditions] = useState<Record<string, string>>({});
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const [newKey, setNewKey] = useState("");
  const [newValue, setNewValue] = useState("");
  const [syncManaged, setSyncManaged] = useState(false);
  const [saving, setSaving] = useState(false);
  const [writeError, setWriteError] = useState<unknown>(null);
  const [message, setMessage] = useState("");
  const doc = read.data;

  function clear() {
    setEdits({});
    setAdditions({});
    setSyncManaged(false);
    setWriteError(null);
    setNewKey("");
    setNewValue("");
    setAdding(false);
  }

  async function save(patch: ServerPropertiesPatch, etag = doc?.etag) {
    if (!etag || !doc?.canEdit || saving || read.status !== "success") return;
    setSaving(true);
    setWriteError(null);
    setMessage("");
    try {
      const result = await api.writeServerProperties(instanceId, patch, etag);
      clear();
      if (patch.port !== undefined) {
        const notice = result.restartRequired ? `服务器端口已更改为 ${patch.port}。下次启动时生效。` : "服务器端口无需修改。";
        setMessage(notice);
        onNotify(notice);
        onInstanceChanged?.();
      } else {
        setMessage(result.restartRequired ? "已保存。下次启动时生效。" : "配置已是最新。");
        onNotify("服务器属性已保存");
      }
      reload();
    } catch (error) {
      setWriteError(error);
    } finally {
      setSaving(false);
    }
  }

  if (!doc) {
    return read.status === "error" ? <ErrorState error={read.error} onRetry={reload} /> : <Spinner label="正在读取服务器属性" />;
  }
  const map = new Map(doc.catalog.map(field => [field.key, field]));
  const q = query.trim().toLowerCase();
  const matchesQuery = (key: string, label?: string) =>
    [key, label ?? map.get(key)?.label ?? "扩展属性"].some(value => value.toLowerCase().includes(q));
  const matches = doc.properties.filter(row => matchesQuery(row.key, row.label));
  const updated = doc.properties.filter(row => Object.hasOwn(edits, row.line) && edits[row.line] !== row.value)
    .map(row => ({ line: row.line, key: row.key, value: edits[row.line]! }));
  const added = Object.entries(additions).map(([key, value]) => ({ key, value }));
  const invalid = updated.some(({ key, value }) => value !== null && !validValue(value, map.get(key)))
    || added.some(({ key, value }) => !validValue(value, map.get(key)));
  const conflict = writeError instanceof ApiError && writeError.status === 412;
  const submitted = updated.length + added.length;
  const waiting = saving || read.status === "loading";
  const disabled = waiting || read.status !== "success" || !doc.canEdit;
  const existingKeys = new Set(doc.properties.map(row => row.key));
  const onlineModeField = map.get(ONLINE_MODE);
  const showDefaultOnlineMode = Boolean(onlineModeField?.defaultValue) && !existingKeys.has(ONLINE_MODE)
    && !Object.hasOwn(additions, ONLINE_MODE) && matchesQuery(ONLINE_MODE);
  const typedKey = newKey.trim();
  const newField = map.get(typedKey);
  const newKeyAvailable = typedKey && !existingKeys.has(typedKey) && !Object.hasOwn(additions, typedKey)
    && !newField?.managed && !/pass(word)?|secret|token|api[-_]?key|private[-_]?key|credential/i.test(typedKey)
    && !/[\u0000-\u001f]/.test(typedKey);

  function stageNew(event: FormEvent) {
    event.preventDefault();
    if (disabled || !newKeyAvailable || !validValue(newValue, newField)) return;
    setAdditions(previous => ({ ...previous, [typedKey]: newValue }));
    setNewKey("");
    setNewValue("");
    setAdding(false);
  }

  return (
    <section className="server-properties" aria-label="服务器属性编辑器">
      <div className="config__header">
        <h2 className="section-title">服务器属性</h2>
        <code>server.properties</code>
      </div>
      {!doc.canEdit ? <Banner tone="info">当前会话可查看服务器属性。</Banner> : null}
      {read.status === "error" ? <ErrorState error={read.error} onRetry={reload} compact /> : null}
      {conflict ? <Banner tone="warning">配置已被其他会话修改。重新读取后再保存。当前改动仍保留在此页。</Banner> : null}
      {writeError ? <ErrorState error={writeError} compact /> : null}
      {message ? <p role="status" className="inline-note">{message}</p> : null}
      {doc.portEdit ? <InstancePortForm key={doc.portEdit.etag} port={doc.port} stopped={doc.portEdit.stopped && (instanceState === undefined || instanceState === "stopped")}
        canEdit={doc.canEdit} disabled={waiting || read.status !== "success" || conflict || Boolean(submitted || syncManaged)}
        dirtyProperties={Boolean(submitted || syncManaged)}
        onSave={port => save({ port }, doc.portEdit?.etag)} /> : null}

      {!doc.exists ? (
        <div className="binding-card">
          <EmptyState title="尚未生成 server.properties" description="创建时写入当前实例的托管网络设置和基本世界目录。首次启动时由游戏版本补齐默认值。" />
          {doc.canEdit ? <Button variant="primary" disabled={disabled} onClick={() => void save({ initialize: true })}>创建 server.properties</Button> : null}
          <Button variant="secondary" disabled={waiting} onClick={reload}>重新读取配置</Button>
        </div>
      ) : (
        <>
          <section className="binding-card server-properties__managed" aria-labelledby="server-properties-managed">
            <div>
              <h3 className="section-title" id="server-properties-managed">托管网络设置</h3>
              <p className="field-hint">实例分配端口 {doc.port ?? "未分配"}。同步时使文件与当前实例的端口、回环监听及受管服务设置一致。</p>
              {doc.managedNeedsSync ? <p className="field-hint">当前文件的托管设置缺失或与实例分配不同。</p> : null}
            </div>
            {doc.canEdit && doc.managedNeedsSync ? <label className="checkline">
              <input type="checkbox" checked={syncManaged} disabled={disabled} onChange={event => setSyncManaged(event.target.checked)} />
              <span>保存时同步托管网络设置</span>
            </label> : null}
          </section>
          <div className="server-properties__toolbar">
            <label className="field">
              <span className="field__label">搜索属性</span>
              <input className="field__input" value={query} onChange={event => setQuery(event.target.value)} placeholder="中文名称或英文键" />
            </label>
            {doc.canEdit ? <Button variant="secondary" disabled={disabled} onClick={() => setAdding(value => !value)}>添加属性</Button> : null}
          </div>
          {adding ? <form className="binding-card form" onSubmit={stageNew}>
            <label className="field">
              <span className="field__label">英文属性键</span>
              <input className="field__input mono" list="available-server-properties" value={newKey} maxLength={120}
                onChange={event => { setNewKey(event.target.value); setNewValue(""); }} />
            </label>
            <datalist id="available-server-properties">
              {doc.catalog.filter(field => !field.managed && !existingKeys.has(field.key)).map(field =>
                <option key={field.key} value={field.key} label={field.label} />)}
            </datalist>
            <label htmlFor="server-property-new-value" className="field__label">新属性值</label>
            <PropertyInput key={typedKey} id="server-property-new-value" field={newField} value={newValue} onChange={setNewValue} />
            <Button type="submit" variant="secondary" disabled={!newKeyAvailable || !validValue(newValue, newField) || disabled}>加入改动</Button>
          </form> : null}

          <div className="config__actions server-properties__actions">
            {doc.canEdit ? <>
              <Button variant="primary" disabled={disabled || conflict || invalid || (!submitted && !syncManaged)}
                onClick={() => void save({ changes: updated, additions: added, syncManaged })}>{saving ? "保存中…" : "保存服务器属性"}</Button>
              <Button variant="secondary" disabled={waiting || (!submitted && !syncManaged)} onClick={clear}>放弃改动</Button>
            </> : null}
            <Button variant="secondary" disabled={waiting} onClick={() => { clear(); setMessage(""); reload(); }}>重新读取配置</Button>
            {invalid ? <span className="field-hint" role="alert">请修正范围或格式不符的属性。</span> : null}
          </div>
          <fieldset className="server-properties__list" disabled={disabled} aria-label="服务器属性列表">
            {matches.map(row => {
              const field = map.get(row.key);
              const removed = Object.hasOwn(edits, row.line) && edits[row.line] === null;
              const value = edits[row.line] ?? row.value ?? "";
              const id = `server-property-line-${row.line}`;
              const changed = Object.hasOwn(edits, row.line) && value !== row.value;
              return <div className="binding-card server-properties__row" key={row.line}>
                <label htmlFor={row.managed || row.sensitive || removed ? undefined : id} className="server-properties__label">
                  <strong>{row.label ?? field?.label ?? "扩展属性"}</strong>
                  <code>{row.key || "（空属性键）"}</code>
                </label>
                <div className="server-properties__value">
                  {row.sensitive ? <span>已隐藏 · 保留原值</span>
                    : row.managed ? <span><code>{value || "（空）"}</code> · 实例托管</span>
                    : removed ? <span>待移除</span>
                    : <>
                      <PropertyInput id={id} value={value} field={field} invalid={changed && !validValue(value, field)}
                        describedBy={row.key === ONLINE_MODE ? `${id}-hint` : undefined}
                        onChange={newText => setEdits(previous => ({ ...previous, [row.line]: newText }))} />
                      {row.key === ONLINE_MODE ? <span id={`${id}-hint`} className="field-hint">{ONLINE_MODE_HELP}</span> : null}
                      {field?.type === "integer" ? <span className="field-hint">范围 {field.min} – {field.max}</span> : null}
                    </>}
                </div>
                {doc.canEdit && !row.managed && !row.sensitive ? <Button variant="ghost" aria-label={`${removed ? "撤销移除" : "移除"} ${row.key}`}
                  onClick={() => setEdits(previous => ({ ...previous, [row.line]: removed ? row.value : null }))}>{removed ? "撤销" : "移除"}</Button> : null}
              </div>;
            })}
            {showDefaultOnlineMode && onlineModeField?.defaultValue ? <div className="binding-card server-properties__row">
              <label htmlFor="server-property-online-mode-default" className="server-properties__label">
                <strong>{onlineModeField.label}</strong><code>{ONLINE_MODE}</code>
              </label>
              <div className="server-properties__value">
                <PropertyInput id="server-property-online-mode-default" field={onlineModeField} value={onlineModeField.defaultValue}
                  describedBy="server-property-online-mode-default-hint"
                  onChange={value => setAdditions(previous => ({ ...previous, [ONLINE_MODE]: value }))} />
                <span id="server-property-online-mode-default-hint" className="field-hint">
                  此配置尚未设置此项，游戏使用默认值。{ONLINE_MODE_HELP}
                </span>
              </div>
            </div> : null}
            {added.map(({ key, value }, index) => <div className="binding-card server-properties__row" key={key}>
              <label htmlFor={`server-property-added-${index}`} className="server-properties__label">
                <strong>{map.get(key)?.label ?? "扩展属性"} · 待添加</strong><code>{key}</code>
              </label>
              <div className="server-properties__value">
                <PropertyInput id={`server-property-added-${index}`} value={value} field={map.get(key)} invalid={!validValue(value, map.get(key))}
                  describedBy={key === ONLINE_MODE ? `server-property-added-${index}-hint` : undefined}
                  onChange={text => setAdditions(previous => ({ ...previous, [key]: text }))} />
                {key === ONLINE_MODE ? <span id={`server-property-added-${index}-hint`} className="field-hint">{ONLINE_MODE_HELP}</span> : null}
              </div>
              <Button variant="ghost" onClick={() => setAdditions(previous => Object.fromEntries(Object.entries(previous).filter(([name]) => name !== key)))}>撤销</Button>
            </div>)}
          </fieldset>
          {!matches.length && !added.length && !showDefaultOnlineMode ? <EmptyState title={q ? "没有匹配的属性" : "配置文件尚无属性"} /> : null}

        </>
      )}
    </section>
  );
}

function InstancePortForm({ port, stopped, canEdit, disabled, dirtyProperties, onSave }: {
  port: number | null;
  stopped: boolean;
  canEdit: boolean;
  disabled: boolean;
  dirtyProperties: boolean;
  onSave: (port: number) => Promise<void>;
}) {
  const [value, setValue] = useState(port === null ? "" : String(port));
  const number = Number(value);
  const valid = /^[0-9]{1,5}$/.test(value) && number >= 1 && number <= 65535;
  return <form className="binding-card server-properties__port" aria-labelledby="server-port-title" onSubmit={event => {
    event.preventDefault();
    if (canEdit && stopped && !disabled && valid && number !== port) void onSave(number);
  }}>
    <div>
      <h3 id="server-port-title" className="section-title">服务器端口</h3>
      <p className="field-hint" id="server-port-hint">{!stopped ? "请先停止实例，再修改服务器端口。" : dirtyProperties
        ? "请先保存或放弃其他服务器属性改动。" : "可设置 1–65535。修改后需使用新端口连接服务器。"}</p>
    </div>
    <label className="field">
      <span className="field__label">实例端口</span>
      <input className="field__input" type="text" inputMode="numeric" maxLength={5} value={value}
        aria-describedby="server-port-hint" aria-invalid={value !== "" && !valid || undefined}
        disabled={!canEdit || !stopped || disabled} onChange={event => setValue(event.target.value)} />
    </label>
    {canEdit ? <Button type="submit" variant="primary" disabled={!stopped || disabled || !valid || number === port}>保存端口</Button> : null}
  </form>;
}
