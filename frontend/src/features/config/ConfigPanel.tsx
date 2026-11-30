// 配置页（文件浏览 + 配置读取/保存）。真实 API：files 列表、config GET 带 ETag、
// PUT 必须 If-Match；敏感值显示 ***REDACTED***（保存时后端还原）。本页不做假编辑器/假 diff。
import { useEffect, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { ConfigDocument, FileEntry, FileListResponse, InstanceDetail, Meta } from "../../api/types";
import { useAsync } from "../../app/hooks";
import { ApiError, describeApiError } from "../../api/errors";
import { Banner, Button, EmptyState, ErrorState, Spinner } from "../../components/primitives";
import { IconRefresh } from "../../components/icons";

interface ConfigPanelProps {
  api: ApiClient;
  meta: Meta | null;
  instance: InstanceDetail;
  onNotify: (message: string) => void;
  onOpenServerProperties?: () => void;
  showPropertiesShortcut?: boolean;
}

export function ConfigPanel(props: ConfigPanelProps) {
  return <InstanceConfigPanel key={props.instance.id} {...props} />;
}

function InstanceConfigPanel({ api, meta, instance, onNotify, onOpenServerProperties, showPropertiesShortcut = true }: ConfigPanelProps) {
  const [dir, setDir] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [doc, setDoc] = useState<ConfigDocument | null>(null);
  const [draft, setDraft] = useState("");
  const [loadingDoc, setLoadingDoc] = useState(false);
  const [saving, setSaving] = useState(false);
  const [docError, setDocError] = useState<unknown>(null);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [files, reloadFiles] = useAsync<FileListResponse>(() => api.listFiles(instance.id, dir), [instance.id, dir]);

  const capability = meta?.capabilities.config === true && meta?.capabilities.files === true;

  useEffect(() => {
    setSelected(null);
    setDoc(null);
    setDraft("");
    setDocError(null);
    setSaveMessage(null);
  }, [dir]);

  async function openFile(entry: FileEntry) {
    if (!entry.editable || loadingDoc || saving) return;
    const relative = dir ? `${dir}/${entry.name}` : entry.name;
    if (relative === "server.properties" && onOpenServerProperties) {
      onOpenServerProperties();
      return;
    }
    setLoadingDoc(true);
    setDocError(null);
    try {
      const next = await api.readConfig(instance.id, relative);
      setDoc(next);
      setDraft(next.raw ?? "");
      setSelected(entry.name);
      setSaveMessage(null);
    } catch (error) {
      setDocError(error);
    } finally {
      setLoadingDoc(false);
    }
  }

  async function save() {
    if (!doc || doc.raw === null || saving || loadingDoc) return;
    setSaving(true);
    setDocError(null);
    setSaveMessage(null);
    try {
      const result = await api.writeConfig(instance.id, doc.path, draft, doc.etag);
      const refreshed = await api.readConfig(instance.id, doc.path);
      setDoc(refreshed);
      setDraft(refreshed.raw ?? "");
      setSaveMessage(result.restartRequired ? "已保存；后端标记需要重启实例生效。" : "已保存（后端原子写入）。");
      onNotify("配置已保存");
    } catch (error) {
      if (error instanceof ApiError && error.status === 412) {
        setSaveMessage("冲突：配置已被其他会话修改。请重新加载后再保存（不会静默覆盖）。");
      }
      setDocError(error);
    } finally {
      setSaving(false);
    }
  }

  if (!capability) {
    return (
      <EmptyState
        title="配置页不可用"
        description={
          meta
            ? `后端能力矩阵 config=${String(meta.capabilities.config)}、files=${String(meta.capabilities.files)}。未声明的能力不会显示编辑器。`
            : "能力矩阵尚未加载。"
        }
      />
    );
  }

  const listing = files.data?.path === dir ? files.data : null;
  const entries = (listing?.entries ?? []).filter((entry) => entry.type === "dir" || entry.editable);
  const parent = listing?.parent;

  return (
    <div className="config">
      <div className="config__toolbar">
        <span className="section-hint">支持 Java properties、JSON、YAML 和 TOML。</span>
        {showPropertiesShortcut && onOpenServerProperties ? <Button variant="secondary" onClick={onOpenServerProperties}>打开服务器属性</Button> : null}
        <Button variant="ghost" onClick={reloadFiles} title="刷新文件列表">
          <IconRefresh size={14} /> 刷新
        </Button>
      </div>

      {files.status === "loading" && !listing ? <Spinner label="正在读取文件列表" /> : null}
      {files.status === "error" ? <ErrorState error={files.error} onRetry={reloadFiles} /> : null}

      <div className="config__body">
        <aside className="config__tree" aria-label="配置文件列表">
          <div className="config__path">
            <span className="mono">/</span>
            <span className="mono">{dir || ""}</span>
          </div>
          {parent !== null && parent !== undefined ? (
            <button type="button" className="side-link" onClick={() => setDir(parent)} disabled={loadingDoc || saving}>
              .. 上级目录
            </button>
          ) : null}
          {entries.map((entry) => (
            <button
              key={entry.name}
              type="button"
              className={selected === entry.name ? "side-link side-link--active" : "side-link"}
              onClick={() => {
                if (entry.type === "dir") setDir(dir ? `${dir}/${entry.name}` : entry.name);
                else void openFile(entry);
              }}
              disabled={loadingDoc || saving}
              title={entry.name}
            >
              {entry.type === "dir" ? "📁" : "📄"} <span>{entry.name}</span>
            </button>
          ))}
          {files.status === "success" && listing && entries.length === 0 ? (
            <p className="sidebar__note">此目录暂无可编辑的配置文件。</p>
          ) : null}
        </aside>

        <section className="config__editor" aria-label="配置编辑器">
          {loadingDoc ? <Spinner label="正在读取配置" /> : null}
          {docError ? <ErrorState error={docError} compact /> : null}
          {saveMessage ? (
            <Banner tone={saveMessage.startsWith("冲突") ? "warning" : "info"}>{saveMessage}</Banner>
          ) : null}
          {doc ? (
            <>
              <div className="config__header">
                <span className="mono">{doc.path}</span>
                <span className="cell-sub mono">ETag {doc.etag.slice(0, 24)}…</span>
              </div>
              {doc.redactedKeys.length > 0 ? (
                <p className="field-hint">敏感字段已脱敏：{doc.redactedKeys.join("、")}（保存时后端还原原值）</p>
              ) : null}
              {doc.errors.filter((error) => error.severity !== "warning").length > 0 ? (
                <ul className="config__errors" role="alert">
                  {doc.errors.map((error, index) => (
                    <li key={`${error.message}-${index}`}>
                      第 {error.line ?? "?"} 行：{error.message}
                    </li>
                  ))}
                </ul>
              ) : null}
              {doc.raw === null ? null : (
                <>
                  <textarea
                    className="config__textarea mono"
                    value={draft}
                    onChange={(event) => {
                      const value = event.target.value;
                      const newline = doc.raw?.match(/\r\n|\r|\n/)?.[0];
                      setDraft(newline && newline !== "\n" ? value.replace(/\n/g, newline) : value);
                    }}
                    disabled={saving || loadingDoc}
                    spellCheck={false}
                    aria-label={`编辑 ${doc.path}`}
                  />
                  <div className="config__actions">
                    <Button
                      variant="primary"
                      onClick={() => void save()}
                      disabled={saving || loadingDoc || draft === doc.raw}
                      disabledReason="没有改动"
                    >
                      {saving ? "保存中…" : "保存配置"}
                    </Button>
                    <Button variant="secondary" onClick={() => setDraft(doc.raw ?? "")} disabled={saving || loadingDoc || draft === doc.raw}>
                      放弃改动
                    </Button>
                    <span className="field-hint">保存会带 If-Match；冲突返回 412，不会静默覆盖。</span>
                  </div>
                </>
              )}
            </>
          ) : (
            <EmptyState
              title="选择左侧可编辑文件"
              description="当前实例根目录尚无已存在的配置文件；创建/导入服务端后即可在此读取与编辑。编辑器不会凭空创建文件。"
            />
          )}
        </section>
      </div>
      {files.status === "success" && listing ? <p className="page__footnote">目录：{listing.path || "/"}</p> : null}
      {docError ? <p className="inline-note">{describeApiError(docError).hint ?? ""}</p> : null}
    </div>
  );
}
