import { memo, useId, useLayoutEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import { Dialog } from "../../components/dialog";
import { IconChevronRight, IconRefresh } from "../../components/icons";
import { Button, formatBytes } from "../../components/primitives";
import type { PackCache } from "./types";

type Action = "read" | "save" | "clear";
type Feedback = { error?: boolean; unavailable?: boolean; message: string };

function snapshot(value: PackCache) {
  if (typeof value.available !== "boolean" || typeof value.enabled !== "boolean" ||
      ![value.files, value.bytes, value.limitBytes, value.limitFiles, value.retentionHours]
        .every(n => Number.isSafeInteger(n) && n >= 0) ||
      (value.available && (!value.limitBytes || !value.limitFiles || !value.retentionHours))) throw new Error();
  return value;
}

function retention(hours: number) {
  return hours % 24 ? hours + " 小时" : hours / 24 + " 天";
}

function failure(action: Action, error: unknown) {
  if (error instanceof ApiError) {
    if ([401, 403].includes(error.status)) return "当前会话无法管理全局复用设置，请核对权限。";
    if ([404, 405].includes(error.status)) return "当前后台不支持整合包小文件复用，请核对管理器版本。";
  }
  return action === "read" ? "暂时无法读取缓存用量，请检查连接后刷新。"
    : "未能确认操作结果，请先刷新缓存用量并核对当前设置。";
}

// Kept separate from the queue poll and transfer limit editor. Each mutation
// returns its own authoritative snapshot. Never replay a write after a failure.
export const PackCacheSettings = memo(function PackCacheSettings({ client }: { client: ApiClient }) {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<PackCache>();
  const [draft, setDraft] = useState<boolean>();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState<Action>();
  const [feedback, setFeedback] = useState<Feedback>();
  const request = useRef<AbortController | null>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const refresh = useRef<HTMLButtonElement>(null);
  const checkbox = useRef<HTMLInputElement>(null);
  const dirty = draft !== undefined;
  const canClear = data?.available && (data.bytes > 0 || data.files > 0);

  useLayoutEffect(() => {
    function onHide() {
      if (document.hidden) setConfirm(false);
    }
    document.addEventListener("visibilitychange", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      request.current?.abort();
    };
  }, [client]);

  // Disabling a focused control during a write can leave keyboard focus on
  // the document. Never steal it back if the user has moved on.
  useLayoutEffect(() => {
    if (busy || !open || document.hidden || document.activeElement !== document.body) return;
    (checkbox.current ?? refresh.current ?? toggle.current)?.focus({ preventScroll: true });
  }, [busy, open]);

  async function run(action: Action) {
    if (request.current || document.hidden || feedback?.unavailable) return;
    if (action === "save" && (!data?.available || draft === undefined || data.enabled === draft)) return;
    if (action === "clear" && (!confirm || !canClear)) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(action);
    setFeedback(undefined);
    if (action === "clear") setConfirm(false);
    try {
      const result = action === "read" ? await client.getPackCache(controller.signal)
        : action === "save" ? await client.setPackCacheEnabled(draft!, controller.signal)
        : await client.clearPackCache(controller.signal);
      if (controller.signal.aborted) return;
      const next = snapshot(result);
      setData(next);
      setDraft(previous => previous === next.enabled ? undefined : previous);
      if (action === "save") {
        if (next.enabled !== draft) setFeedback({ error: true, message: "设置未生效，已保留选择，请刷新后核对。" });
        else setFeedback({ message: next.enabled ? "已启用小文件复用。" : "已关闭复用，现有缓存仍可手动清理。" });
      } else if (action === "clear") {
        setFeedback({ message: next.files || next.bytes
          ? "已执行清理，使用中的文件或新加入的缓存可能仍会保留。"
          : "已清理整合包小文件缓存。" });
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      setData(undefined);
      const unavailable = error instanceof ApiError && [401, 403, 404, 405].includes(error.status);
      if (unavailable) setDraft(undefined);
      setFeedback({ error: true, unavailable, message: failure(action, error) });
    } finally {
      if (request.current === controller && !controller.signal.aborted) {
        request.current = null;
        setBusy(undefined);
      }
    }
  }

  function expand() {
    if (!open) void run("read");
    else if (busy === "read") {
      request.current?.abort();
      request.current = null;
      setBusy(undefined);
    }
    setOpen(!open);
  }

  return <div className="pack-cache">
    <button ref={toggle} className="pack-cache__toggle" type="button" aria-controls={panelId}
      aria-expanded={open} onClick={expand}>
      <IconChevronRight size={15} /> 整合包小文件复用
      {data && <span>{!data.available ? "暂不可用" : data.enabled ? "当前已开启" : "当前已关闭"}</span>}
      {dirty && <span>修改未保存</span>}
    </button>
    <div id={panelId} hidden={!open} role="region" aria-label="整合包小文件复用">
      <p>默认关闭。开启后，仅复用 Modrinth 官方 CDN 中已校验且小于 8 MiB 的适用文件。大文件断点单独管理。</p>
      <div className="pack-cache__usage">
        {data?.available && <span><strong>{formatBytes(data.bytes)}</strong> / {formatBytes(data.limitBytes)}
          {" · "}{data.files} / {data.limitFiles} 个文件 · 有效期 {retention(data.retentionHours)}</span>}
        {data && !data.available && <span role="status">缓存暂不可用，请检查数据目录权限与可用空间后刷新。</span>}
        {!feedback?.unavailable && <button ref={refresh} type="button" className="btn btn--ghost" disabled={!!busy || confirm} onClick={() => void run("read")}>
          <IconRefresh size={14} /> {busy === "read" ? "正在读取…" : "刷新缓存用量"}
        </button>}
      </div>
      {data?.available && <>
        <div className="pack-cache__actions">
          <label><input ref={checkbox} type="checkbox" checked={draft ?? data.enabled} disabled={!!busy || confirm}
            aria-describedby={panelId + "-note"} onChange={e => {
              setDraft(e.target.checked === data.enabled ? undefined : e.target.checked);
              setFeedback(undefined);
            }} />启用小文件复用</label>
          <Button variant="primary" disabled={!dirty || !!busy || confirm} onClick={() => void run("save")}>
            {busy === "save" ? "正在保存…" : "保存复用设置"}
          </Button>
          {dirty && <Button disabled={!!busy || confirm} onClick={() => { setDraft(undefined); setFeedback(undefined); }}>撤销修改</Button>}
          <button className="btn btn--secondary" type="button" disabled={!canClear || !!busy}
            onClick={e => { e.currentTarget.focus(); setConfirm(true); }}>
            {busy === "clear" ? "正在清理…" : "清理小文件缓存"}
          </button>
        </div>
        <p id={panelId + "-note"}>启用时会清理过期文件。关闭后停止复用和自动清理，可随时手动清理。保存设置不会启动下载。</p>
      </>}
      {feedback && <p role={feedback.error ? "alert" : "status"}>{feedback.message}</p>}
    </div>
    {confirm && data && <Dialog open destructive title="清理整合包小文件缓存" onClose={() => setConfirm(false)}
      footer={<>
        <Button data-cancel="true" onClick={() => setConfirm(false)}>取消</Button>
        <Button variant="danger" onClick={() => void run("clear")}>确认清理</Button>
      </>}>
      <p>当前缓存 {data.files} 个文件，共 {formatBytes(data.bytes)}。清理后再次导入时可能需要重新下载。</p>
      <p>仅清理受管的小文件缓存，使用中的文件可能会保留。不删除大文件断点或已安装文件，也不更改复用设置。</p>
      {dirty && <p>未保存的选择将保留。</p>}
    </Dialog>}
  </div>;
});
