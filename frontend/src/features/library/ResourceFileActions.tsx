import { useState, type FormEvent } from "react";
import type { ApiClient } from "../../api/client";
import type { DownloadResource, DownloadResourceRef } from "../../api/download-resources";
import { useAsync } from "../../app/hooks";
import { Dialog } from "../../components/dialog";
import { Button, ErrorState, Spinner } from "../../components/primitives";

type RevealReply = { state: "revealed" | "error" };
const desktop = () => (window as Window & { webkit?: { messageHandlers?: {
  revealDownloadResource?: { postMessage(ref: DownloadResourceRef): Promise<RevealReply> };
} } }).webkit?.messageHandlers?.revealDownloadResource;

export function ResourceFileActions({ api, resource, onRemoved }: {
  api: ApiClient; resource: DownloadResourceRef; onRemoved?: () => void;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <Button variant="ghost" onClick={() => setOpen(true)}>文件管理</Button>
    {open ? <ResourceDialog api={api} resource={resource} onRemoved={onRemoved} close={() => setOpen(false)} /> : null}
  </>;
}

function ResourceDialog({ api, resource, onRemoved, close }: {
  api: ApiClient; resource: DownloadResourceRef; onRemoved?: () => void; close: () => void;
}) {
  const [state, reload] = useAsync(() => api.getDownloadResource(resource), [api, resource.kind, resource.id,
    "instanceId" in resource ? resource.instanceId : null]);
  const [saved, setSaved] = useState<DownloadResource | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [status, setStatus] = useState("");
  const item = saved ?? state.data;
  const removal = item?.cacheRemoval ?? item?.componentRemoval;
  const closeDialog = () => { if (!busy) close(); };
  const bridge = desktop();

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!item?.canEdit || busy) return;
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setStatus("");
    setError(undefined);
    try {
      const result = await api.annotateDownloadResource(resource, {
        title: String(form.get("title") ?? ""), note: String(form.get("note") ?? ""),
      }, item.annotation.revision);
      setSaved(result);
      setStatus("管理信息已保存");
    } catch (caught) { setError(caught); }
    finally { setBusy(false); }
  }

  async function reveal() {
    if (!item?.canReveal || !bridge || busy) return;
    setBusy(true);
    setStatus("");
    setError(undefined);
    try {
      if ((await bridge.postMessage(resource)).state !== "revealed") throw new Error("文件当前位置不可用。");
      setStatus("已请求 Finder 显示文件");
    } catch (caught) { setError(caught); }
    finally { setBusy(false); }
  }

  async function remove() {
    if (!item || !confirm || !removal || removal.blocked || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      if (item.cacheRemoval) {
        const result = await api.removeDownloadCache(resource, item.cacheRemoval.revision);
        onRemoved?.();
        if (result.cleanupPending) {
          setConfirm(false);
          setSaved({ ...item, canReveal: false, cacheRemoval: null });
          setStatus("缓存已移除，待清理文件留在私有缓存目录。");
          return;
        }
      } else if (resource.kind === "component" && item.componentRemoval) {
        await api.removeComponent(resource.instanceId, resource.id, item.componentRemoval.revision);
        onRemoved?.();
      }
      close();
    } catch (caught) { setError(caught); }
    finally { setBusy(false); }
  }
  const reason = resource.kind === "core" ? "当前核心由实例的启动回执引用。更换版本请使用实例的核心准备或迁移流程。"
    : resource.kind === "runtime" ? "托管 Java 的回收与恢复在运行时列表处理。用户所有和系统 Java 由其所有者管理。"
    : resource.kind === "archive" ? "来源记录保留导入凭据。用户的原始归档由其所有者管理。"
    : resource.kind === "installer" ? "保留安装器的来源与校验记录。需要时可重新下载。"
    : resource.kind === "imported-mod" ? "此文件来自导入清单，组件管理器没有可用于安全移除的安装记录。"
    : resource.kind === "inbox-file" ? "原件由文件所有者管理。此处可以定位原件。" : null;
  return <Dialog open title={confirm ? "确认移除文件" : "文件管理"} onClose={closeDialog} destructive={confirm}
    footer={confirm ? <>
      <Button data-cancel="true" onClick={() => { setConfirm(false); setError(undefined); }} disabled={busy}>取消移除</Button>
      <Button variant="danger" onClick={() => void remove()} disabled={busy}>确认移除文件</Button>
    </> : <Button onClick={closeDialog} disabled={busy}>关闭</Button>}>
    {state.status === "loading" && !item ? <Spinner label="读取文件记录" /> : null}
    {state.status === "error" && !item ? <ErrorState error={state.error} onRetry={reload} compact /> : null}
    {item ? <div className="form" style={{ overflowWrap: "anywhere" }}>
      <p><strong>{item.annotation.title || item.name}</strong></p>
      <p>{item.owner} · {item.location}</p>
      {confirm ? <p>{item.cacheRemoval
        ? "移除共享缓存文件。已安装的实例副本会保留，之后需要下载时可重新获取。"
        : "从本实例移除组件副本。其他实例和共享缓存会保留。组件配置和世界数据会保留。"}</p> : <>
        {item.canReveal ? (bridge ? <Button onClick={() => void reveal()} disabled={busy}>在 Finder 显示</Button>
          : <p className="field-hint">可在本机桌面应用中用 Finder 显示文件。</p>)
          : <p className="field-hint">当前记录没有可定位的受管文件。</p>}
        {item.canEdit ? <form className="form" key={item.annotation.revision ?? "new"} onSubmit={event => void save(event)}>
          <label className="field"><span className="field__label">显示名称</span>
            <input className="field__input" name="title" maxLength={80} defaultValue={item.annotation.title} disabled={busy} />
          </label>
          <label className="field"><span className="field__label">备注</span>
            <textarea className="field__input" name="note" maxLength={500} defaultValue={item.annotation.note} disabled={busy} />
          </label>
          <Button type="submit" disabled={busy}>保存管理信息</Button>
        </form> : item.annotation.note ? <p>{item.annotation.note}</p> : null}
        {removal?.blocked ? <p>{removal.blocked}</p> : null}
        {removal && !removal.blocked ? <Button variant="danger" disabled={busy} onClick={() => { setConfirm(true); setError(undefined); setStatus(""); }}>
          {item.cacheRemoval ? "移除缓存文件…" : "移除实例组件…"}
        </Button> : reason ? <p className="field-hint">{reason}</p> : null}
      </>}
    </div> : null}
    {status ? <p role="status">{status}</p> : null}
    {error ? <ErrorState error={error} compact /> : null}
  </Dialog>;
}
