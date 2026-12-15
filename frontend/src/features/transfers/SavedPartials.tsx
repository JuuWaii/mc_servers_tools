import { memo, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import { routeToHash } from "../../app/router";
import { useVisibleRead } from "../../app/useVisibleRead";
import { Dialog } from "../../components/dialog";
import { IconArchive, IconRefresh } from "../../components/icons";
import { Button, formatBytes } from "../../components/primitives";
import { BatchResumeDialog, type BatchSelection } from "./BatchResumeDialog";
import { matchesPartial, resumable, ResumePartialDialog } from "./ResumePartial";
import type { PartialItem, PartialList, ResumePlan } from "./types";
import "./partials.css";

const date = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
});
const instances = { name: "去实例列表", href: routeToHash({ kind: "instances" }) };
const cores = { name: "去核心库", href: routeToHash({ kind: "library", section: "cores" }) };
const destinations = new Map([
  ["core.fabric.prepare", { kind: "Fabric 原版服务端", ...instances }],
  ["core.install", { kind: "实例核心", ...instances }],
  ["core.library.download", { kind: "服务端核心", ...cores }],
  ["core.installer.install", { kind: "实例加载器", ...instances }],
  ["core.installer.download", { kind: "加载器安装包", ...cores }],
  ["runtime.library.install", { kind: "Java 运行时", name: "去 Java 库", href: routeToHash({ kind: "library", section: "runtimes" }) }],
  ["runtime.provision", { kind: "实例 Java", ...instances }],
  ["components.install", { kind: "实例组件", ...instances }],
  ["components.upgrade", { kind: "组件更新", ...instances }],
  ["import.commit", { kind: "整合包导入", name: "去导入页", href: routeToHash({ kind: "library", section: "imports" }) }],
]);

function nameOf(item: PartialItem) {
  const target = destinations.get(item.kind ?? "");
  const label = item.label;
  // The server supplies public descriptions. Never fall back to raw kinds,
  // filenames, request identifiers or locations.
  const privateText = /[\\/:@?&#=\p{Cc}\p{Cf}]|\.(jar|zip|mrpack|tar|gz|xz|dmg)$|[a-f0-9]{32}|[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}/iu;
  const title = typeof label === "string" && label.length <= 128 && !privateText.test(label) ? label.trim() : null;
  return { target, title: title || target?.kind || "旧版下载", detail: title ? target?.kind : null };
}

const day = 86400000;

function canExtend(snapshot: PartialList, item: PartialItem) {
  return snapshot.canExtend === true && item.extended === undefined && item.bytes > 0 &&
    Number.isSafeInteger(item.lastWriteMs) && item.lastWriteMs > 0 && item.lastWriteMs <= snapshot.sampledAtMs &&
    item.expiresAtMs === item.lastWriteMs + day && validTime(item.lastWriteMs + 7 * day);
}

function validTime(value: number) {
  return Number.isFinite(value) && value >= 0 && value <= 8.64e15;
}

async function readList(client: ApiClient, signal: AbortSignal) {
  const snapshot = await client.getTransferPartials(signal);
  const ids = new Set<string>();
  if (!validTime(snapshot.sampledAtMs) || !Array.isArray(snapshot.items)) throw new Error();
  const items = snapshot.items.filter(item => {
    if (typeof item.id !== "string" || !/^[a-f0-9]{64}$/.test(item.id) || ids.has(item.id) ||
        !Number.isSafeInteger(item.bytes) || !Number.isSafeInteger(item.total) ||
        item.bytes < 0 || item.total <= 0 || item.bytes > item.total ||
        !validTime(item.expiresAtMs) || !validTime(item.lastWriteMs)) throw new Error();
    ids.add(item.id);
    return item.expiresAtMs > snapshot.sampledAtMs;
  });
  const free = snapshot.availableBytes;
  const availableBytes = typeof free === "number" && Number.isSafeInteger(free) && free >= 0 ? free : undefined;
  return { sampledAtMs: snapshot.sampledAtMs, items, availableBytes,
    ...(snapshot.canExtend === true && { canExtend: true as const }) };
}

function nextExpiry(snapshot: PartialList | null) {
  if (!snapshot?.items.length) return undefined;
  const next = Math.min(...snapshot.items.map(item => item.expiresAtMs));
  return Math.min(86400000, Math.max(1000, next - snapshot.sampledAtMs));
}

function Times({ item, onExtend, busy }: { item: PartialItem; onExtend?: () => void; busy?: boolean }) {
  return <div className="partial-times">
    <span>上次写入 <time dateTime={new Date(item.lastWriteMs).toISOString()}>{date.format(item.lastWriteMs)}</time></span>
    <span>预计失效 <time dateTime={new Date(item.expiresAtMs).toISOString()}>{date.format(item.expiresAtMs)}</time></span>
    {item.extended === true && item.expiresAtMs === item.lastWriteMs + 7 * day &&
      <span className="partial-extended">已延长至 7 天</span>}
    {onExtend && <button type="button" className="partial-extend" disabled={busy} aria-haspopup="dialog"
      onClick={event => { event.currentTarget.focus(); onExtend(); }}>延长至 7 天…</button>}
  </div>;
}

function PartialRow({ item, availableBytes, onDelete, onResume, onExtend, busy, retry }: {
  retry: boolean;
  onExtend?: () => void;
  availableBytes?: number;
  item: PartialItem; onDelete: () => void; onResume: () => void; busy: boolean;
}) {
  const { title, detail, target } = nameOf(item);
  const remaining = item.total - item.bytes;
  const shortfall = availableBytes === undefined ? 0 : remaining - availableBytes;
  const heading = useId();
  return <article className={resumable(item) ? "partial-row can-resume" : "partial-row"} aria-labelledby={heading}>
    <div className="partial-info">
      <h3 id={heading}>{title}{detail && <> <small>{detail}</small></>}</h3>
      <Times item={item} onExtend={onExtend} busy={busy} />
    </div>
    <div className="partial-written">
      <span>已写 <b>{formatBytes(item.bytes)}</b> / {formatBytes(item.total)}</span>
      <progress value={item.bytes} max={item.total} aria-label="已写比例，尚未校验" />
      {shortfall > 0 && <span className="partial-shortfall">
        还需下载 {formatBytes(remaining)}，空间约差 {formatBytes(shortfall)}
      </span>}
    </div>
    <div className="partial-actions">
      {resumable(item) && <button type="button" className="btn btn--primary" disabled={busy}
        aria-haspopup="dialog" onClick={event => { event.currentTarget.focus(); onResume(); }}>{retry ? "重新核对版本…" : "继续下载…"}</button>}
      {target && <a className="btn btn--secondary" href={target.href}>{target.name}</a>}
      <button type="button" className="btn btn--ghost" disabled={busy}
        onClick={event => { event.currentTarget.focus(); onDelete(); }}>删除断点</button>
    </div>
  </article>;
}

type Selection = { item: PartialItem; snapshot: PartialList; action: "delete" | "resume" | "extend"; plan?: ResumePlan };
type Feedback = { error: boolean; message: string; reviewId?: string; fallback?: { name: string; href: string } };
function resumeFailure(item: PartialItem, error: unknown, submitted: boolean): Feedback {
  const status = error instanceof ApiError ? error.status : null;
  if (status === 401 || status === 403) return { error: true, message: "当前会话无权续传，请检查管理员身份。" };
  // Only the backend's explicit pre-admission lookup error establishes that
  // the request was not queued. A proxy error or a lost reply is ambiguous.
  if (error instanceof ApiError && status === 502 && error.code === "RESUME_LOOKUP_FAILED") {
    return { error: true, reviewId: item.id,
      message: "暂时无法核对官方版本，本次没有提交下载。若列表中仍有这份断点，请稍后重新核对版本。" };
  }
  const message = status === 409 || status === 404 || status === 400
    ? "断点已变化、过期或正在使用，或来源已更新。请重新核对最新列表。"
    : submitted ? "未能确认续传结果。请先查看下载队列，避免重复提交。"
      : "未能核对相同的版本与进度。请刷新断点后重试，或从原入口重新选择。";
  return { error: true, message, fallback: item.resumeKind === "java" ? destinations.get("runtime.library.install") : cores };
}
type Props = { client: ApiClient; activeJobs: string; reloadQueue: () => void };

// A job may be listed before it claims a saved prefix. Refresh on that
// transition as well as arrival/departure, never on every byte or speed tick.
export const SavedPartials = memo(function SavedPartials({ client, activeJobs, reloadQueue }: Props) {
  const [open, setOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const [selection, setSelection] = useState<Selection>();
  const [batch, setBatch] = useState<BatchSelection>();
  const [feedback, setFeedback] = useState<Feedback>();
  const [applying, setApplying] = useState(false);
  const changing = useRef<AbortController | null>(null);
  const planning = useRef<AbortController | null>(null);
  const submitting = useRef<AbortController | null>(null);
  const [resuming, setResuming] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const hadDialog = useRef(false);
  const focusAfterBatch = useRef(false);
  useLayoutEffect(() => {
    if (batch || !focusAfterBatch.current) return;
    focusAfterBatch.current = false;
    if (!document.hidden) toggle.current?.focus();
  }, [batch]);
  const details = useId();
  const [state, refresh] = useVisibleRead(signal => readList(client, signal), [client, activeJobs, revision], {
    interval: snapshot => nextExpiry(snapshot.data),
  });
  const loading = state.status === "loading";
  const elapsed = Math.max(0, Date.now() - (state.loadedAtMs ?? Date.now()));
  const expiresIn = nextExpiry(state.data);
  // Do not keep showing expired progress while awaiting its replacement.
  const data = loading && expiresIn !== undefined && elapsed >= expiresIn ? null : state.data;
  const selected = selection && selection.snapshot === data && !loading && open ? selection.item : null;
  const extending = selection?.action === "extend";
  const review = selected && (selection?.action === "delete" || extending) && nameOf(selected);
  const resume = selected && selection?.action === "resume" ? selection : undefined;
  const denied = state.error instanceof ApiError && [401, 403].includes(state.error.status);
  const eligible = data?.items.filter(resumable).length ?? 0;
  const hasResume = eligible > 0;
  const availableBytes = !loading && state.status === "success" ? data?.availableBytes : undefined;
  const short = availableBytes !== undefined && data?.items.some(item => item.total - item.bytes > availableBytes);
  const written = data?.items.reduce((sum, item) => sum + item.bytes, 0) ?? 0;

  useLayoutEffect(() => {
    if (selection?.action === "resume" && !resume) {
      planning.current?.abort();
      planning.current = null;
      const expired = selection.plan && selection.plan.expiresAtMs <= selection.snapshot.sampledAtMs + elapsed;
      setFeedback({ error: true, message: expired ? "续传核对已过期，请重新选择断点。" : "断点列表已更新，请重新选择并核对版本。" });
    }
  }, [selection, resume]);

  useEffect(() => {
    // Dialog restores focus on cancel. After a deletion, conflict or expiry
    // its trigger may be gone; a disabled confirmation can also blur in WebKit.
    if (hadDialog.current && !selected && !document.hidden && document.activeElement === document.body) {
      toggle.current?.focus();
    }
    hadDialog.current = !!selected;
    if (selection && !selected) setSelection(undefined);
  }, [selection, selected]);

  useEffect(() => {
    function hide() {
      if (!document.hidden) return;
      // Discard the list and confirmation on hide. useVisibleRead aborts
      // the old read and waits until visible before reading another one.
      if (selection?.action === "resume") setFeedback({ error: true, message: "已退出续传核对，请重新选择断点。" });
      closeReview();
      setRevision(value => value + 1);
    }
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  }, [selection]);

  useLayoutEffect(() => { setBatch(undefined); setApplying(false); setFeedback(undefined); }, [client]);

  useLayoutEffect(() => () => {
    planning.current?.abort();
    submitting.current?.abort();
    changing.current?.abort();
    changing.current = null;
  }, [client]);

  function closeReview() {
    planning.current?.abort();
    planning.current = null;
    setSelection(undefined);
  }

  function invalidate() {
    closeReview();
    setRevision(value => value + 1);
  }

  // Anchor the expiry to the server sample instead of trusting the device clock.
  function serverNow() {
    return (data?.sampledAtMs ?? 0) + Math.max(0, Date.now() - (state.loadedAtMs ?? Date.now()));
  }

  function expire() {
    setFeedback({ error: true, message: "续传核对已过期，请重新选择断点。" });
    invalidate();
  }

  useEffect(() => {
    if (!resume?.plan) return;
    const timer = window.setTimeout(expire, Math.max(0, resume.plan.expiresAtMs - serverNow()));
    return () => window.clearTimeout(timer);
  }, [resume]);

  async function prepare(item: PartialItem) {
    if (!data || !resumable(item) || loading || selection || document.hidden ||
        changing.current || submitting.current || planning.current) return;
    if (item.expiresAtMs <= serverNow()) return expire();
    const task = new AbortController();
    planning.current = task;
    setFeedback(undefined);
    setSelection({ action: "resume", item, snapshot: data });
    try {
      const { plan } = await client.planTransferPartial(item.id, task.signal);
      if (task.signal.aborted) return;
      if (!matchesPartial(plan, item)) throw new Error();
      const expiresAtMs = Math.min(item.expiresAtMs, plan.expiresAtMs);
      if (expiresAtMs <= serverNow()) return expire();
      setSelection({ action: "resume", item, snapshot: data, plan: { ...plan, expiresAtMs } });
    } catch (error) {
      if (task.signal.aborted) return;
      setFeedback(resumeFailure(item, error, false));
      invalidate();
      if (error instanceof ApiError && [401, 403].includes(error.status)) reloadQueue();
    } finally {
      if (planning.current === task) planning.current = null;
    }
  }

  async function submit() {
    if (!resume?.plan || document.hidden || submitting.current || changing.current || planning.current) return;
    const { item, plan } = resume;
    if (plan.expiresAtMs <= serverNow()) return expire();
    const task = new AbortController();
    submitting.current = task;
    setResuming(true);
    setSelection(undefined);
    try {
      const { operation } = await client.resumeTransferPartial(item.id, plan.fingerprint, task.signal);
      if (task.signal.aborted) return;
      if (!operation || typeof operation.id !== "string" || !operation.id) throw new Error();
      setFeedback({ error: false, message: "已提交续传任务，请在下载队列中查看进度和结果。" });
    } catch (error) {
      if (!task.signal.aborted) setFeedback(resumeFailure(item, error, true));
    } finally {
      if (!task.signal.aborted) {
        submitting.current = null;
        setResuming(false);
        invalidate();
        reloadQueue();
      }
    }
  }

  function selectForChange(item: PartialItem, action: "delete" | "extend") {
    if (!data || selection || planning.current || submitting.current || changing.current || document.hidden) return;
    setFeedback(undefined);
    setSelection({ item, snapshot: data, action });
  }

  async function applyChange() {
    if (changing.current || submitting.current || !review || !selected || !data || document.hidden) return;
    if (extending && !canExtend(data, selected)) return;
    if (selected.expiresAtMs <= serverNow()) {
      setFeedback({ error: true, message: "这份断点已到期，请核对最新列表。" });
      invalidate();
      return;
    }
    const task = new AbortController();
    changing.current = task;
    setApplying(true);
    setFeedback(undefined);
    try {
      if (extending) {
        const result = await client.extendTransferPartial(selected.id, task.signal);
        if (task.signal.aborted) return;
        if (result.extended !== true || result.expiresAtMs !== selected.lastWriteMs + 7 * day) throw new Error();
        setFeedback({ error: false, message: "已延长这份断点的保留时间，预计 " + date.format(result.expiresAtMs) + " 失效。" });
        return;
      }
      const result = await client.removeTransferPartial(selected.id, task.signal);
      if (task.signal.aborted) return;
      if (result.removed !== true) throw new Error();
      setFeedback({ error: false, message: "已删除这份断点，已下载的文件和缓存未受影响。" });
    } catch (error) {
      if (task.signal.aborted) return;
      const status = error instanceof ApiError ? error.status : null;
      const action = extending ? "延长" : "删除";
      const message = status === 409 || status === 404 || status === 400
        ? "断点已变化、正在使用或已清理，请核对最新列表。"
        : status === 401 || status === 403 ? "当前会话无权" + action + "断点。请在重新登录后核对最新列表。"
          : "未能确认" + action + "结果，请先核对最新列表。";
      setFeedback({ error: true, message });
    } finally {
      if (changing.current === task) changing.current = null;
      if (!task.signal.aborted) {
        setApplying(false);
        invalidate();
      }
    }
  }

  return <section className="partial-panel" aria-label="保留的断点">
    <div className="partial-bar">
      <div>
        <h2><IconArchive size={16} /> 保留的断点</h2>
        {data && <span>{data.items.length ? data.items.length + " 份 · 已写约 " + formatBytes(written) : "暂无可用断点"}</span>}
        {availableBytes !== undefined && <span className={short ? "partial-shortfall" : undefined}>
          下载可用 {formatBytes(availableBytes)}{short ? " · 空间不足" : ""}
        </span>}
        {!data && <span>{state.status === "error" ? "读取失败" : "正在核对…"}</span>}
      </div>
      <div>
        {open && data && eligible > 1 && <button type="button" className="btn btn--secondary" aria-haspopup="dialog"
          disabled={loading || applying || resuming || !!selection || !!batch}
          onClick={event => {
            if (document.hidden || denied || batch) return;
            event.currentTarget.focus();
            setFeedback(undefined);
            setBatch({ client, snapshot: data, loadedAtMs: state.loadedAtMs ?? Date.now() });
          }}>批量续传…</button>}
        {open && <button type="button" className="btn btn--ghost" disabled={loading || applying || resuming || !!batch}
          onClick={() => { setFeedback(undefined); refresh(); }}><IconRefresh size={14} />刷新断点</button>}
        <button ref={toggle} type="button" className="btn btn--secondary" aria-expanded={open} aria-controls={details}
          disabled={!!batch} onClick={() => setOpen(!open)}>{open ? "收起断点" : "查看断点"}</button>
      </div>
    </div>
    {batch?.client === client && <BatchResumeDialog {...batch} stale={!open || loading || data !== batch.snapshot}
      activeJobs={activeJobs} onAccepted={reloadQueue} denied={denied} titleOf={item => nameOf(item).title} onExit={(message, reread) => {
        setBatch(undefined);
        if (message) setFeedback(message);
        if (reread) { invalidate(); reloadQueue(); }
        if (reread || loading || data !== batch.snapshot) focusAfterBatch.current = true;
      }} />}
    <div id={details} className={hasResume ? "partial-body has-resume" : "partial-body"} hidden={!open || batch?.client === client}>
      {resuming && <p role="status">正在提交续传请求，请稍候…</p>}
      {feedback && !denied && <p role={feedback.error ? "alert" : "status"}>{feedback.message}
        {feedback.fallback && <> <a href={feedback.fallback.href}>{feedback.fallback.name}</a></>}</p>}
      {state.status === "error" && <p role="alert">{denied
        ? "当前会话无权查看断点，请检查管理员身份。" : "无法读取断点。请检查后台连接或版本后刷新断点。"}</p>}
      {data && !!data.items.length && <>
        {short && <p className="partial-shortfall">请先在服务器所在设备腾出空间，再点「刷新断点」。</p>}
        <p>{hasResume ? "「继续下载…」会先核对版本。没有该按钮时，请从原入口重选相同文件。" : "请从原入口重选相同文件，确认后续传。"}</p>
        {data.items.map(item => <PartialRow key={item.id} item={item} availableBytes={availableBytes}
          retry={feedback?.reviewId === item.id} busy={loading || applying || resuming}
          onResume={() => void prepare(item)}
          onExtend={canExtend(data, item) ? () => selectForChange(item, "extend") : undefined}
          onDelete={() => selectForChange(item, "delete")} />)}
      </>}
      {data && !data.items.length && <p>暂停的下载可在「暂停的任务」中继续。这里显示未被任务占用的断点。</p>}
      {data && (availableBytes !== undefined || data.items.length > 0) && <details className="partial-policy">
        <summary>{availableBytes !== undefined ? "可用空间与保留规则" : "断点保留规则"}</summary>
        {availableBytes !== undefined && <p>
          {date.format(data.sampledAtMs)} 采样，已扣除正在进行的分段下载所需空间。解压和安装还需额外空间。
        </p>}
        {!!data.items.length && <p>若全部匹配，最多可少传约 <b>{formatBytes(written)}</b>。已写量未经校验，不代表实际磁盘占用。</p>}
        <p>最后写入后默认保留 24 小时，超过 1 GiB 或 32 份时可能提前清理。</p>
        {(data.canExtend || data.items.some(item => item.extended)) &&
          <p>可以在本机将一份断点的期限延至最后写入后 7 天。续传写入新进度后恢复默认期限。</p>}
      </details>}
    </div>
    {resume && <ResumePartialDialog plan={resume.plan} onClose={closeReview} onConfirm={() => void submit()} />}
    <Dialog open={!!review} destructive={!extending} title={extending ? "将这份断点保留至 7 天？" : "删除这份断点？"} onClose={() => { if (!changing.current) setSelection(undefined); }}
      description={extending
        ? "从上次写入算起，延长一次。超过 1 GiB 或 32 份仍可能提前清理。续传写入新进度后恢复默认的 24 小时。"
        : "只删除这份未完成的下载进度。以后下载该文件需从头开始，不影响已下载的文件或缓存。"}
      footer={<>
        <Button data-cancel="true" disabled={applying} onClick={() => setSelection(undefined)}>取消</Button>
        <Button variant={extending ? "primary" : "danger"} disabled={applying} onClick={() => void applyChange()}>
          {extending ? applying ? "正在延长…" : "确认延长" : applying ? "正在删除…" : "确认删除"}
        </Button>
      </>}>
      {selected && review && <div className="partial-review">
        <strong>{review.title}</strong>{review.detail && " · " + review.detail}
        <p>已写 {formatBytes(selected.bytes)} / {formatBytes(selected.total)} · 尚未校验</p>
        {!extending && <p>{selected.bytes.toLocaleString("zh-CN")} 字节已写入，不代表实际可释放的空间。</p>}
        <Times item={selected} />
        {extending && <p className="partial-deadline">延长后预计失效时间 <strong>
          <time dateTime={new Date(selected.lastWriteMs + 7 * day).toISOString()}>{date.format(selected.lastWriteMs + 7 * day)}</time>
        </strong></p>}
      </div>}
    </Dialog>
  </section>;
});
