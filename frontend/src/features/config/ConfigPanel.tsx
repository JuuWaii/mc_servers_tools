import { useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, Meta } from "../../api/types";
import { useAsync } from "../../app/hooks";
import { Banner, Button, EmptyState, ErrorState, Spinner, formatBytes } from "../../components/primitives";
import { IconChevronRight, IconRefresh, IconShield, IconSliders } from "../../components/icons";
import { DiscardDialog, isConflict, useWorkspace } from "./drafts";
import "./editor.css";

interface ConfigPanelProps {
  api: ApiClient;
  meta: Meta | null;
  instance: InstanceDetail;
  onNotify: (message: string) => void;
  onOpenServerProperties?: () => void;
  showPropertiesShortcut?: boolean;
}

function FileIcon({ folder = false }: { folder?: boolean }) {
  return <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    {folder ? <path d="M2.5 7V5a1 1 0 0 1 1-1h6l2 2h9a1 1 0 0 1 1 1v11a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2V7Zm0 2h19" /> :
      <path d="M5 3h9l5 5v13H5zM14 3v6h5M9 13h6m-6 4h4" />}
  </svg>;
}

export function ConfigPanel(props: ConfigPanelProps) {
  if (!props.meta?.capabilities.config || !props.meta.capabilities.files) {
    return <EmptyState title="暂时无法查看配置" description="请检查连接和当前会话的文件访问权限。" />;
  }
  return <InstanceConfigPanel key={props.instance.id} {...props} />;
}

function InstanceConfigPanel({ api, meta, instance, onNotify, onOpenServerProperties, showPropertiesShortcut = true }: ConfigPanelProps) {
  const workspace = useWorkspace(instance.id);
  const { dir, path, select, files } = workspace;
  const [read, reload] = useAsync(() => api.listFiles(instance.id, dir), [api, instance.id, dir]);
  const listing = read.data?.path === dir ? read.data : null;
  const entries = listing?.entries.filter(entry => entry.type === "dir"
    ? !!dir || ["config", "plugins", "mods"].includes(entry.name) : entry.editable) ?? [];
  const canEdit = (meta?.canOperateInstances ?? meta?.canPrepareCore) !== false;
  const drafts = [...files.keys()].filter(key => files.get(key)?.draft);
  const list = useRef<HTMLElement>(null);
  const edit = files.get(path);
  const back = () => {
    select(dir);
    requestAnimationFrame(() => list.current?.focus());
  };

  return <div className="config-browser" data-open={!!path}>
    <div className="config-heading">
      <h2>配置文件</h2>
      {!canEdit ? <span>当前会话只读</span> : null}
      {showPropertiesShortcut && onOpenServerProperties ?
        <Button onClick={onOpenServerProperties}><IconSliders size={15} /> 打开服务器属性</Button> : null}
    </div>
    <div className="config-split">
      <aside className="config-list" ref={list} tabIndex={-1} aria-label="配置文件列表">
        <div className="config-location">
          <strong>{dir ? "/" + dir : "实例目录"}</strong>
          <button type="button" className="icon-btn" onClick={reload} title="刷新文件列表" aria-label="刷新文件列表">
            <IconRefresh size={15} />
          </button>
        </div>
        {dir ? <button type="button" className="config-entry config-up" onClick={() => select(listing?.parent ?? dir.split("/").slice(0, -1).join("/"))}>
          <IconChevronRight size={15} />上级目录
        </button> : null}
        {read.status === "loading" && !listing ? <Spinner label="正在读取文件列表" /> : null}
        {read.status === "error" ? <ErrorState error={read.error} compact onRetry={reload} /> : null}
        {entries.map(entry => {
          const relative = dir ? dir + "/" + entry.name : entry.name;
          const folder = entry.type === "dir";
          return <button key={entry.name} className="config-entry" type="button" title={entry.name} data-folder={folder}
            aria-current={path === relative ? "true" : undefined}
            onClick={() => {
              if (folder) select(relative);
              else if (relative === "server.properties" && onOpenServerProperties) onOpenServerProperties();
              else select(dir, relative);
            }}>
            <FileIcon folder={folder} /><span>{entry.name}</span>
            {folder ? <IconChevronRight size={14} /> : files.get(relative)?.draft ? <small>草稿</small>
              : entry.sizeBytes != null ? <small>{formatBytes(entry.sizeBytes)}</small> : null}
          </button>;
        })}
        {listing && !entries.length ? <p className="config-note">{listing.entries.length
          ? "此处没有支持的配置文件或子目录。" : "此目录没有可见文件或子目录。"}</p> : null}
        {drafts.length ? <div className="config-drafts">
          <strong>本次会话的草稿 · {drafts.length}</strong>
          {drafts.map(key => <button type="button" className="config-entry" key={key}
            onClick={() => select(key.split("/").slice(0, -1).join("/"), key)}>{key}</button>)}
        </div> : null}
        <p className="config-note">显示 config、plugins 和 mods 中 1 MiB 以内的 JSON、YAML、TOML 与 properties 文件，以及根目录的 server.properties。</p>
      </aside>
      {path ? <FileEditor key={JSON.stringify([path, edit?.revision ?? 0])} workspace={workspace} api={api} instance={instance}
        canEdit={canEdit} back={back} onNotify={onNotify} /> :
        <div className="config-prompt"><FileIcon /><strong>选择一个配置文件</strong>
          <p>{canEdit ? "切换文件或页面会保留草稿，刷新或退出会话后清除。" : "你可以查看文件。编辑需要实例操作权限。"}</p>
        </div>}
    </div>
  </div>;
}

function FileEditor({ workspace, api, instance, canEdit, back, onNotify }: Pick<ConfigPanelProps, "api" | "instance" | "onNotify"> & {
  workspace: ReturnType<typeof useWorkspace>;
  canEdit: boolean;
  back: () => void;
}) {
  const { path, files, updateFile } = workspace;
  const { draft, saving, error, notice, revision = 0 } = files.get(path) ?? {};
  const [read, reload] = useAsync(() => api.readConfig(instance.id, path), [api, instance.id, path]);
  const [confirm, setConfirm] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (window.matchMedia?.("(max-width: 740px)").matches) heading.current?.focus({ preventScroll: true });
  }, []);
  const latest = read.status === "success" ? read.data : null;
  const doc = canEdit && draft && latest ? draft.base : latest;
  const conflict = isConflict(error) || !!(draft && latest && draft.base.etag !== latest.etag);
  const writable = canEdit && !saving && !conflict && latest?.raw != null && doc?.path === path;
  const text = draft?.text ?? doc?.raw ?? "";
  const discard = () => { updateFile(path, {}); reload(); };

  async function save() {
    if (!draft || !writable) return;
    updateFile(path, { draft, revision, saving: true });
    try {
      const result = await api.writeConfig(instance.id, path, draft.text, draft.base.etag);
      updateFile(path, { revision: revision + 1, notice: result.restartRequired ? "已保存，需要重启实例后生效。" : "配置已保存。" });
      onNotify("配置已保存");
    } catch (error) {
      updateFile(path, { draft, revision, error });
    }
  }

  return <section className="config-sheet" aria-label="配置编辑器">
    <div className="config-tools">
      <button type="button" className="config-back btn btn--ghost" onClick={back}><IconChevronRight size={14} />文件列表</button>
      <h3 ref={heading} tabIndex={-1} className="mono">{draft ? <span aria-label="未保存" title="草稿仅保留在本次会话">● </span> : null}{path}</h3>
      {canEdit && (draft || doc?.raw != null) ? <>
        <Button variant="ghost" disabled={!draft || saving} onClick={() => setConfirm(true)}>放弃改动</Button>
        <Button variant="primary" disabled={!writable || !draft} onClick={() => void save()} title="⌘ S / Ctrl S">{saving ? "保存中…" : "保存配置"}</Button>
      </> : null}
    </div>
    {read.status === "loading" ? <Spinner label="正在读取配置" /> : null}
    {read.status === "error" ? <>
      <ErrorState error={read.error} compact onRetry={reload} />
      {draft ? <Banner tone="warning">草稿仍保留在本次会话。恢复文件访问后可以继续编辑。</Banner> : null}
    </> : null}
    {notice ? <p className="config-feedback" role="status">{notice}</p> : null}
    {conflict ? <Banner tone="warning" role="alert">磁盘文件已变化，未覆盖。请复制需要保留的草稿内容，再放弃改动并重新读取。</Banner>
      : error ? <ErrorState error={error} compact /> : null}
    {doc?.redactedKeys.length ? <p className="config-safe"><IconShield size={15} />已隐藏 {doc.redactedKeys.length} 个敏感值，请保留原占位符。</p> : null}
    {doc?.errors.length ? <ul className="config-diagnostics" role="alert">{doc.errors.map((problem, index) =>
      <li key={index}>{problem.line ? "第 " + problem.line + " 行 · " : ""}{problem.message}</li>)}</ul> : null}
    {doc?.raw != null ? <>
      <textarea className="config-source mono" aria-label={"编辑 " + path} value={text.replace(/\r\n|\r/g, "\n")}
        readOnly={!writable} autoComplete="off" spellCheck={false} autoCapitalize="off" autoCorrect="off"
        onKeyDown={event => {
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
            event.preventDefault();
            if (!event.nativeEvent.isComposing) void save();
          }
        }}
        onChange={event => {
          if (!writable) return;
          const newline = doc.raw?.match(/\r\n|\r|\n/)?.[0] ?? "\n";
          const value = event.target.value.replace(/\n/g, newline);
          updateFile(path, { revision, draft: value === doc.raw ? undefined : { base: doc, text: value } });
        }} />
      <div className="config-meta">
        <span>{!canEdit ? "只读" : draft ? "未保存 · 草稿仅保留在本次会话" : "与读取时一致"}</span>
        <span>{doc.format?.toUpperCase()} · {text.includes("\r\n") ? "CRLF" : text.includes("\r") ? "CR" : "LF"}</span>
      </div>
    </> : null}
    <DiscardDialog open={confirm} name={path} onClose={() => setConfirm(false)} onDiscard={discard} />
  </section>;
}
