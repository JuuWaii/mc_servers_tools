import { useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ApiClient } from "../../api/client";
import type { ServerPropertiesPatch, ServerPropertyDefinition } from "../../api/types";
import { DiscardDialog, isConflict, useWorkspace, type PropertyDraft } from "./drafts";
import { groups, propertyRows, validValue } from "./propertyRows";
import { IconSearch, IconPlus, IconRefresh } from "../../components/icons";
import { useAsync } from "../../app/hooks";
import { Banner, Button, EmptyState, ErrorState, Spinner } from "../../components/primitives";
import "./server-properties.css";

const BOOLEAN = [{ value: "true", label: "开启" }, { value: "false", label: "关闭" }];
const CUSTOM = "__mc001_custom__";
const ONLINE_MODE = "online-mode";
const ONLINE_MODE_HELP = "关闭后，服务器跳过 Minecraft 账号验证，其他人可能冒用玩家名。玩家 UUID 可能变化，原有玩家数据、白名单和管理员权限可能无法对应。";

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
        {customMode ? <input className="field__input mono" autoComplete="off" spellCheck={false} aria-label="自定义属性值" value={value} onChange={event => onChange(event.target.value)} /> : null}
      </>
    );
  }
  if (field?.type === "multiline" || value.includes("\n") || value.includes("\r")) {
    return <textarea id={id} className="field__input mono" rows={3} autoComplete="off" spellCheck={false}
      aria-invalid={invalid || undefined} value={value} onChange={event => onChange(event.target.value)} />;
  }
  const number = field?.type === "integer";
  return <input id={id} className="field__input" type="text" autoComplete="off" spellCheck={false}
    inputMode={number ? "numeric" : undefined}
    aria-invalid={invalid || undefined} value={value} onChange={event => onChange(event.target.value)} />;
}

interface PropertiesProps {
  api: ApiClient;
  instanceId: string;
  instanceState?: string;
  onInstanceChanged?: () => void;
  onNotify: (message: string) => void;
}

export function ServerPropertiesPanel(props: PropertiesProps) {
  return <PropertiesEditor key={props.instanceId} {...props} />;
}

function PropertiesEditor({ api, instanceId, instanceState, onNotify, onInstanceChanged }: PropertiesProps) {
  const { properties, updateProperties } = useWorkspace(instanceId);
  const { draft, saving, error, notice, revision = 0 } = properties;
  const [read, reload] = useAsync(async () => ({
    doc: await api.readServerProperties(instanceId), revision,
  }), [api, instanceId, instanceState, revision]);
  const newKeyInput = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("全部");
  const [adding, setAdding] = useState(!!(draft?.newKey || draft?.newValue));
  const [confirm, setConfirm] = useState(false);
  const latest = read.data?.revision === revision ? read.data.doc : null;

  if (!latest) return <>
    {read.status === "error" && draft ? <>
      <Banner tone="warning">读取失败，草稿仍保留在本次会话。恢复访问后可以继续编辑。</Banner>
      <Button onClick={() => setConfirm(true)} disabled={saving}>放弃改动</Button>
      <DiscardDialog open={confirm} name="server.properties" onClose={() => setConfirm(false)} onDiscard={discard} />
    </> : null}
    {notice ? <p role="status" className="config-feedback">{notice}</p> : null}
    {read.status === "error" ? <ErrorState error={read.error} onRetry={reload} /> : <Spinner label="正在读取服务器属性" />}
  </>;

  // Keep the exact source rows and version the user saw. A newer GET must
  // never retarget line-number changes or silently replace the old If-Match.
  const editing: PropertyDraft = (latest.canEdit && draft) || {
    base: latest, edits: {}, additions: {}, syncManaged: false, newKey: "", newValue: "",
  };
  const { base: doc, edits, additions, syncManaged, newKey, newValue, port } = editing;
  const { rows, catalog, existing } = propertyRows(editing);
  const portDirty = port !== undefined;
  const conflict = isConflict(error) || !!draft && (doc.etag !== latest.etag ||
    ((portDirty || syncManaged) && doc.portEdit?.etag !== latest.portEdit?.etag));
  const waiting = !!saving || read.status !== "success";
  const disabled = waiting || conflict || !latest.canEdit;
  const changed = rows.filter(row => row.changed);
  const count = changed.length + Number(syncManaged);
  const invalid = changed.some(row => row.invalid);
  const pending = !!(newKey || newValue);
  const queryText = query.trim().toLowerCase();
  const visible = rows.filter(row => row.search.includes(queryText) &&
    (filter === "常用" ? row.group === groups[0] : filter === "已改" ? row.changed : true));
  const typedKey = newKey.trim();
  const newField = catalog.get(typedKey);
  const newKeyAvailable = typedKey && !existing.has(typedKey) && !Object.hasOwn(additions, typedKey)
    && !newField?.managed && !/pass(word)?|secret|token|api[-_]?key|private[-_]?key|credential/i.test(typedKey)
    && !/[\u0000-\u001f]/.test(typedKey);
  const canSubmit = !(disabled || invalid || pending || portDirty || !count);
  const feedback = notice || (portDirty ? "端口草稿 · 请单独保存" : pending ? "新属性尚未加入改动"
    : count ? `${count} 项未保存 · 草稿仅保留在本次会话` : "修改后需重启生效");

  function change(patch: Partial<PropertyDraft>) {
    if (disabled) return;
    const next = { ...editing, ...patch };
    const dirty = next.port !== undefined || next.syncManaged || next.newKey || next.newValue ||
      Object.keys(next.edits).length || Object.keys(next.additions).length;
    updateProperties({ revision, draft: dirty ? next : undefined });
  }

  function editRow(row: typeof rows[number], value: string | null) {
    if (row.source) {
      const next = { ...edits };
      if (value === row.source.value) delete next[row.source.line];
      else next[row.source.line] = value;
      change({ edits: next });
    } else {
      const next = { ...additions, [row.key]: value ?? "" };
      if (value === null) delete next[row.key];
      change({ additions: next });
    }
  }

  function stageNew(event: FormEvent) {
    event.preventDefault();
    if (disabled || portDirty || !newKeyAvailable || !validValue(newValue, newField)) return;
    change({ additions: { ...additions, [typedKey]: newValue }, newKey: "", newValue: "" });
    setAdding(false);
    setFilter("已改");
    setQuery("");
  }

  async function save(patch: ServerPropertiesPatch, etag = doc.etag) {
    if (disabled || !etag) return;
    updateProperties({ revision, draft, saving: true });
    try {
      const result = await api.writeServerProperties(instanceId, patch, etag);
      const notice = patch.port !== undefined
        ? result.restartRequired ? `服务器端口已更改为 ${patch.port}。下次启动时生效。` : "服务器端口无需修改。"
        : result.restartRequired ? "已保存。下次启动时生效。" : "配置已是最新。";
      updateProperties({ notice, revision: revision + 1 });
      setAdding(false);
      if (filter === "已改") setFilter("全部");
      onNotify(patch.port !== undefined ? notice : "服务器属性已保存");
      if (patch.port !== undefined) onInstanceChanged?.();
    } catch (error) {
      updateProperties({ revision, draft, error });
    }
  }

  function submit() {
    if (!canSubmit) return;
    const changes = doc.properties.filter(row => Object.hasOwn(edits, row.line))
      .map(row => ({ line: row.line, key: row.key, value: edits[row.line]! }));
    void save({ changes, additions: Object.entries(additions).map(([key, value]) => ({ key, value })), syncManaged });
  }

  function discard() {
    updateProperties({ revision: revision + 1 });
    setAdding(false);
    setFilter("全部");
  }

  return <section className="server-properties" aria-label="服务器属性编辑器" onKeyDown={event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (!event.nativeEvent.isComposing) submit();
    }
  }}>
    <div className="properties-heading">
      <h2>服务器属性</h2><span className="mono">server.properties</span>
      <button type="button" className="icon-btn" aria-label="重新读取配置" title="重新读取配置"
        disabled={waiting} onClick={() => draft ? setConfirm(true) : discard()}><IconRefresh /></button>
    </div>
    {!latest.canEdit ? <Banner tone="info">当前会话只读。修改属性需要实例操作权限。</Banner> : null}
    {doc.portEdit ? <InstancePortForm port={doc.port} input={port ?? String(doc.port ?? "")}
      onChange={value => change({ port: value === String(doc.port ?? "") ? undefined : value })}
      stopped={!!latest.portEdit?.stopped && (instanceState === undefined || instanceState === "stopped")}
      canEdit={latest.canEdit} disabled={disabled} dirtyProperties={!!count || pending}
      onSave={value => save({ port: value }, doc.portEdit!.etag)} /> : null}
    {doc.exists && doc.managedNeedsSync ? <div className="properties-managed">
      <p>托管网络设置与实例不一致。同步会恢复分配的端口和本机监听地址，关闭查询、RCON 与 JMX。</p>
      {latest.canEdit ? <label className="checkline">
        <input type="checkbox" checked={syncManaged} disabled={disabled || portDirty} onChange={event => change({ syncManaged: event.target.checked })} />
        <span>保存时同步托管网络设置</span>
      </label> : null}
    </div> : null}
    {!doc.exists ? <EmptyState title="尚未生成 server.properties" description="创建时写入托管网络设置、正版验证和世界目录。游戏会在启动后补齐其他属性。"
      action={latest.canEdit ? <Button variant="primary" disabled={disabled || portDirty}
        onClick={() => void save({ initialize: true })}>创建 server.properties</Button> : undefined} /> : null}
    <div className="properties-controls">
      {conflict ? <Banner tone="warning" role="alert">文件或端口已变化，未覆盖。请复制要保留的内容，再放弃并重新读取。</Banner>
        : error ? <ErrorState error={error} compact /> : null}
      {doc.exists ? <div className="properties-filters">
        <label className="property-search">
          <IconSearch /><input type="search" className="field__input" aria-label="搜索属性"
            placeholder="搜索中文名或英文键" value={query} onChange={event => setQuery(event.target.value)} />
        </label>
        <div className="property-switch" role="group" aria-label="筛选属性">
          {["全部", "常用", "已改"].map(name => <button type="button" key={name} aria-pressed={filter === name}
            onClick={() => setFilter(name)}>{name}{name === "已改" && count ? " " + count : ""}</button>)}
        </div>
        {latest.canEdit ? <Button disabled={disabled || portDirty} onClick={() => {
          setAdding(true);
          newKeyInput.current?.focus();
        }}><IconPlus size={14} />添加属性</Button> : null}
      </div> : null}
      {latest.canEdit && (doc.exists || draft || notice) ? <div className="properties-actions">
        <span role="status" className={notice ? "config-feedback" : ""}>{feedback}</span>
        {draft ? <Button variant="ghost" disabled={waiting} onClick={() => setConfirm(true)}>放弃改动</Button> : null}
        {doc.exists && !portDirty ? <Button variant="primary" disabled={!canSubmit} onClick={submit} title="⌘ S / Ctrl S">{saving ? "保存中…" : "保存服务器属性"}</Button> : null}
      </div> : null}
      {invalid ? <p role="alert" className="properties-invalid">请在「已改」中修正标记的属性。</p> : null}
    </div>
    {conflict && draft && latest.canEdit ? <details className="property-copy">
      <summary>查看并复制未保存的改动</summary>
      {changed.map(row => <p className="mono" key={row.source ? row.source.line : "add-" + row.key}>
        {row.status === "待移除" ? "移除 " + row.key : row.key + "=" + row.value}
      </p>)}
      {portDirty ? <p>端口 {port}</p> : null}
      {pending ? <p className="mono">{newKey}={newValue}</p> : null}
      {syncManaged ? <p>同步托管网络设置</p> : null}
    </details> : null}
    {adding && latest.canEdit ? <form className="property-new" onSubmit={stageNew} autoComplete="off">
      <label className="field">
        <span className="field__label">英文属性键</span>
        <input className="field__input mono" ref={newKeyInput} autoFocus list="available-server-properties" value={newKey} maxLength={120}
          disabled={disabled || portDirty} onChange={event => change({ newKey: event.target.value })} />
      </label>
      <datalist id="available-server-properties">
        {doc.catalog.filter(field => !field.managed && !existing.has(field.key) && !Object.hasOwn(additions, field.key)).map(field =>
          <option key={field.key} value={field.key} label={field.label} />)}
      </datalist>
      <fieldset className="field" disabled={disabled || portDirty}>
        <label htmlFor="server-property-new-value" className="field__label">新属性值</label>
        <PropertyInput key={typedKey} id="server-property-new-value" field={newField} value={newValue}
          onChange={newValue => change({ newValue })} />
      </fieldset>
      <Button variant="ghost" disabled={disabled} onClick={() => { change({ newKey: "", newValue: "" }); setAdding(false); }}>取消添加</Button>
      <Button type="submit" disabled={!newKeyAvailable || !validValue(newValue, newField) || disabled || portDirty}>加入改动</Button>
      {typedKey && !newKeyAvailable ? <p role="alert">属性键不能重复，也不能添加敏感或托管属性。</p> : null}
      {typedKey === ONLINE_MODE ? <p>{ONLINE_MODE_HELP}</p> : null}
    </form> : null}
    {doc.exists ? <fieldset className="properties-list" disabled={disabled || portDirty} aria-label="服务器属性列表">
      {groups.map(group => {
        const items = visible.filter(row => row.group === group);
        return items.length ? <section key={group}>
          <h3>{group}<span>{items.length}</span></h3>
          {items.map((row, index) => {
            const { key, source, field, label, value, status, invalid } = row;
            const missing = status === "未写入";
            const removed = status === "待移除";
            const id = "server-property-" + groups.indexOf(group) + "-" + index;
            const locked = source?.managed || source?.sensitive;
            return <div className="property-row" key={source ? source.line : "new-" + key} data-changed={row.changed}>
              <label className="property-label" htmlFor={locked || removed || missing ? undefined : id}>
                <strong>{label}</strong><span className="mono">{key || "（空属性键）"}</span>
              </label>
              <div className="property-value">
                {source?.sensitive ? <span>已隐藏 · 保留原值</span>
                  : source?.managed ? <span><code>{value || "（空）"}</code> · 实例托管</span>
                  : removed ? <span>待移除</span>
                  : missing ? <span>未写入文件{field?.defaultValue ? " · 游戏默认值 " + field.defaultValue : ""}</span>
                  : <>
                    <PropertyInput id={id} value={value} field={field} invalid={invalid}
                      describedBy={key === ONLINE_MODE ? id + "-hint" : undefined} onChange={value => editRow(row, value)} />
                    {row.changed ? <small>{status}</small> : null}
                    {invalid ? <small className="properties-invalid">{field?.type === "integer"
                      ? `请输入 ${field.min} 至 ${field.max} 的整数` : "请检查属性值"}</small> : null}
                  </>}
                {key === ONLINE_MODE ? <span id={id + "-hint"} className="field-hint">{ONLINE_MODE_HELP}</span> : null}
              </div>
              {latest.canEdit && !locked ? <button type="button" className="btn btn--ghost"
                aria-label={`${missing ? "添加" : row.changed ? "撤销" : "移除"} ${key}`}
                onClick={() => {
                  editRow(row, missing ? field?.defaultValue ?? "" : row.changed ? source?.value ?? null : null);
                  if (missing) requestAnimationFrame(() => document.getElementById(id)?.focus());
                }}>
                {missing ? "添加" : row.changed ? "撤销" : "移除"}
              </button> : null}
            </div>;
          })}
        </section> : null;
      })}
    </fieldset> : null}
    {doc.exists && !visible.length ? <EmptyState title={filter === "已改" && !queryText ? syncManaged ? "仅同步托管网络设置" : "还没有改动" : "没有匹配的属性"}
      action={<Button onClick={() => { setFilter("全部"); setQuery(""); }}>查看全部属性</Button>} /> : null}
    <DiscardDialog open={confirm} name="server.properties" onClose={() => setConfirm(false)} onDiscard={discard} />
  </section>;
}

function InstancePortForm({ port, stopped, canEdit, disabled, dirtyProperties, onSave, input, onChange }: {
  port: number | null;
  stopped: boolean;
  canEdit: boolean;
  disabled: boolean;
  dirtyProperties: boolean;
  onSave: (port: number) => Promise<void>;
  input: string;
  onChange: (value: string) => void;
}) {
  const number = Number(input);
  const valid = /^[0-9]{1,5}$/.test(input) && number >= 1 && number <= 65535;
  const locked = !canEdit || !stopped || disabled || dirtyProperties;
  return <form className="properties-port" aria-labelledby="server-port-title" onSubmit={event => {
    event.preventDefault();
    if (!locked && valid && number !== port) void onSave(number);
  }}>
    <div>
      <h3 id="server-port-title">服务器端口</h3>
      <p className="field-hint" id="server-port-hint">{!stopped ? "请先停止实例，再修改服务器端口。" : dirtyProperties
        ? "请先保存或放弃其他服务器属性改动。" : "范围 1–65535。更改后请使用新端口连接。"}</p>
    </div>
    <input className="field__input" type="text" inputMode="numeric" maxLength={5} value={input} autoComplete="off"
      aria-label="实例端口" aria-describedby="server-port-hint" aria-invalid={!valid || undefined}
      disabled={locked} onChange={event => onChange(event.target.value)} />
    {canEdit ? <Button type="submit" variant="secondary" disabled={locked || !valid || number === port}>保存端口</Button> : null}
  </form>;
}
