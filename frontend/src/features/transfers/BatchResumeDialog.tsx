import { useLayoutEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import { Dialog } from "../../components/dialog";
import { Button, formatBytes } from "../../components/primitives";
import { batchLimit, checkBatch, queueBatch, recheckFailed, type Receipt, type Review } from "./batchResume";
import { PlanIdentity, resumable } from "./ResumePartial";
import type { PartialItem, PartialList } from "./types";
import "./batch-resume.css";

export interface BatchSelection {
  client: ApiClient;
  snapshot: PartialList;
  loadedAtMs: number;
}

interface Props extends BatchSelection {
  stale: boolean;
  denied: boolean;
  activeJobs: string;
  onAccepted: () => void;
  titleOf: (item: PartialItem) => string;
  onExit: (feedback?: { error: boolean; message: string }, refresh?: boolean) => void;
}

type Step = "choose" | "checking" | "review" | "submitting" | "done";

const messages: Record<Receipt, string> = {
  waiting: "等待前一份提交或下载完成",
  sending: "提交中…",
  busy: "资源库有其他任务，未提交",
  tracking: "无法确认前一份任务的状态，未提交",
  queued: "已提交到下载队列",
  expired: "核对过期，未提交",
  changed: "版本或进度已变，请重新核对",
  lookup: "暂时无法查询官方版本，未提交",
  limited: "队列已满或请求频繁，稍后再试",
  unknown: "结果未确认，请先查看下载队列",
  notSent: "未提交",
};
const captions: Record<Step, string> = {
  choose: "选择要续传的文件", checking: "正在核对官方版本", review: "确认续传版本",
  submitting: "正在逐份提交", done: "续传提交结果",
};
const when = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

function SelectionTotal({ items, available }: { items: PartialItem[]; available?: number }) {
  const written = items.reduce((sum, item) => sum + item.bytes, 0);
  const remaining = items.reduce((sum, item) => sum + item.total - item.bytes, 0);
  return <div className="resume-total" aria-live="polite">
    <span>已选 <strong>{items.length} 份</strong></span>
    <span>已写 {formatBytes(written)}</span>
    <span>还需约 <strong>{formatBytes(remaining)}</strong></span>
    {available !== undefined && available < remaining && <p role="alert">
      下载空间还差 {formatBytes(remaining - available)}。请减少选择，或腾出空间后刷新断点。
    </p>}
  </div>;
}

export function BatchResumeDialog({ client, snapshot, loadedAtMs, stale, denied, activeJobs, onAccepted, titleOf, onExit }: Props) {
  const [step, setStep] = useState<Step>("choose");
  const [selected, setSelected] = useState<string[]>([]);
  const [reviews, setReviews] = useState<Review[]>([]);
  const [recovered, setRecovered] = useState<string[]>([]);
  const [checked, setChecked] = useState(0);
  const [results, setResults] = useState<Receipt[]>([]);
  const [compact, setCompact] = useState(false);
  const running = useRef(new Set<string>());
  useLayoutEffect(() => {
    running.current = new Set(activeJobs.split(",").map(value => value.replace(/:resumed$/, "")));
  }, [activeJobs]);
  const request = useRef<AbortController | null>(null);
  const content = useRef<HTMLDivElement>(null);
  const inline = useRef<HTMLDivElement>(null);
  const candidates = snapshot.items.filter(resumable);
  const chosen = candidates.filter(item => selected.includes(item.id));
  const picked = reviews.filter(row => row.plan && selected.includes(row.item.id));
  const excluded = reviews.filter(row => !row.plan).length;
  const retryItems = reviews.filter(row => !row.plan && row.retryable).map(row => row.item);
  const rechecking = step === "checking" && reviews.length > 0;
  const available = snapshot.availableBytes;
  const lowSpace = available !== undefined && chosen.reduce((n, item) => n + item.total - item.bytes, 0) > available;
  const earliest = Math.min(...reviews.map(row => row.plan?.expiresAtMs ?? Infinity));
  const queued = results.filter(value => value === "queued").length;
  const started = step === "submitting" || step === "done";
  const sequential = new Set(picked.map(row => row.plan?.kind)).size < picked.length;
  const completed = results.filter(value => value !== "sending" && value !== "waiting").length;
  const choosing = step === "choose";

  function now() {
    return snapshot.sampledAtMs + Math.max(0, Date.now() - loadedAtMs);
  }

  function exit(note?: string, refresh = false) {
    request.current?.abort();
    request.current = null;
    if (note) return onExit({ error: true, message: note }, refresh);
    if (started) {
      const message = step === "submitting" ? "已停止后续提交。已发出的请求可能生效，请先查看下载队列。" :
        "已提交 " + queued + " 份。" + (queued === chosen.length ? "请在下载队列查看进度。" : "请先查看下载队列，再处理其余断点。");
      return onExit({ error: step === "submitting" || queued !== chosen.length, message }, true);
    }
    onExit();
  }

  useLayoutEffect(() => () => request.current?.abort(), [client]);
  useLayoutEffect(() => {
    function hide() { if (document.hidden) exit(); }
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  });

  // A confirmed item can change the active jobs before the next request.
  // Discard stale reviews, but let an explicitly confirmed set finish.
  useLayoutEffect(() => {
    if (denied) return exit("断点权限已变化，请检查会话和下载队列。", true);
    if (started) return;
    if (stale) return exit("断点列表已更新，请重新选择并核对版本。");
    if (!Number.isFinite(earliest)) return;
    const timer = window.setTimeout(() => exit("续传核对已过期，请重新选择断点。", true),
      Math.max(0, Math.min(86400000, earliest - now())));
    return () => window.clearTimeout(timer);
  }, [denied, stale, started, earliest]);

  useLayoutEffect(() => {
    if (step === "choose") {
      content.current?.parentElement?.scrollTo?.(0, 0);
      return;
    }
    if (compact) {
      if (step === "submitting") inline.current?.focus();
      return;
    }
    const body = content.current?.parentElement;
    if (body) body.scrollTop = 0;
    content.current?.focus({ preventScroll: true });
  }, [step, compact]);

  function toggle(id: string) {
    setSelected(values => values.includes(id) ? values.filter(key => key !== id)
      : values.length < batchLimit ? [...values, id] : values);
  }

  async function check() {
    const repeat = step === "review";
    const pending = repeat ? retryItems : chosen;
    if (request.current || (!choosing && !repeat) || stale || denied || !pending.length || lowSpace || document.hidden) return;
    if (earliest <= now() || pending.some(item => item.expiresAtMs <= now())) return exit("断点或核对已到期，请刷新列表。", true);
    const task = new AbortController();
    request.current = task;
    setChecked(0);
    setStep("checking");
    try {
      const rows = repeat
        ? await recheckFailed(client, reviews, task.signal, setChecked)
        : await checkBatch(client, pending, task.signal, setChecked);
      if (task.signal.aborted || document.hidden) return;
      if (rows.some(row => row.plan && row.plan.expiresAtMs <= now())) {
        return exit("续传核对已过期，请重新选择断点。", true);
      }
      setReviews(rows);
      if (repeat) {
        // Keep opt-outs as well as opt-ins. A newly resolved identity needs a fresh choice.
        const added = rows.filter(row => row.plan && retryItems.some(item => item.id === row.item.id));
        setRecovered(previous => [...previous, ...added.map(row => row.item.id)]);
      } else {
        setRecovered([]);
        setSelected(rows.filter(row => row.plan).map(row => row.item.id));
      }
      setStep("review");
    } catch (error) {
      if (!task.signal.aborted) exit(error instanceof ApiError && [401, 403].includes(error.status)
        ? "当前会话无权核对断点，请检查管理员身份。"
        : "核对结果不可用，未提交任何下载。请刷新断点。", true);
    } finally {
      if (request.current === task) request.current = null;
    }
  }

  async function submit() {
    if (request.current || step !== "review" || stale || denied || document.hidden ||
        !picked.length || chosen.length !== picked.length || lowSpace) return;
    if (earliest <= now()) return exit("续传核对已过期，请重新选择断点。", true);
    const task = new AbortController();
    request.current = task;
    setResults(picked.map(() => "waiting"));
    setStep("submitting");
    try {
      await queueBatch(client, picked.map(row => row.plan!), task.signal, now,
        id => running.current.has(id), (index, receipt) => {
          setResults(previous => previous.map((value, i) => i === index ? receipt : value));
          if (receipt === "queued") onAccepted();
        });
      if (!task.signal.aborted && !document.hidden) setStep("done");
    } catch {
      if (!task.signal.aborted) exit("提交已中止，请检查会话和下载队列。已提交的任务不会撤回。", true);
    } finally {
      if (request.current === task) request.current = null;
    }
  }

  if (compact) return <div className="resume-inline" ref={inline} tabIndex={-1}>
    <div>
      <strong role="status">{step === "done" ? "批量续传已处理" : "正在按资源库依次提交"} · 已提交 {queued} / {picked.length} 份</strong>
      {step === "done" ? <p>{queued === picked.length ? "请在下载队列查看进度。" : "部分请求未成功或未确认，请查看结果。"}</p>
        : <p>请保持下载中心可见，离开将停止后续提交。</p>}
    </div>
    <Button onClick={() => setCompact(false)}>{step === "done" ? "查看结果" : "查看进度"}</Button>
    <Button onClick={() => exit()}>{step === "done" ? "完成" : "停止后续提交"}</Button>
  </div>;

  const footer = <>
    {(choosing || step === "review") && <SelectionTotal items={chosen} available={available} />}
    <Button data-cancel="true" onClick={() => exit()}>
      {step === "done" ? "完成" : step === "submitting" ? "停止后续提交" : "取消"}
    </Button>
    {step === "submitting" && <Button onClick={() => setCompact(true)}>收起进度</Button>}
    {choosing && <Button variant="primary" disabled={!chosen.length || lowSpace}
      onClick={() => void check()}>核对所选版本</Button>}
    {step === "review" && <>
      <Button onClick={() => { setReviews([]); setStep("choose"); }}>重选</Button>
      {reviews.some(row => row.plan) && <Button variant="primary" disabled={!picked.length || lowSpace}
        onClick={() => void submit()}>确认续传 {picked.length} 份</Button>}
    </>}
  </>;
  const full = chosen.length === Math.min(candidates.length, batchLimit);
  return <Dialog open destructive title={captions[step]} onClose={() => exit()} footer={footer}>
    <div className="batch-resume" tabIndex={-1} ref={content}>
      {choosing && <>
        <div className="resume-choose">
          <span>每次最多选 {batchLimit} 份，核对后再确认。</span>
          <Button onClick={() => setSelected(full ? [] : candidates.slice(0, batchLimit).map(item => item.id))}>
            {full ? "清空选择" : candidates.length > batchLimit ? "选前 6 份" : "全选"}
          </Button>
        </div>
        {candidates.map(item => <label className="resume-candidate" key={item.id}>
          <input type="checkbox" checked={selected.includes(item.id)} disabled={full && !selected.includes(item.id)}
            onChange={() => toggle(item.id)} />
          <span><strong>{titleOf(item)}</strong><small>还需约 {formatBytes(item.total - item.bytes)} · {when.format(item.expiresAtMs)} 到期</small></span>
        </label>)}
      </>}
      {step === "checking" && <p role="status">{rechecking ? "已重查" : "已核对"} {checked} / {rechecking ? retryItems.length : chosen.length} 份，尚未开始下载。</p>}
      {step === "review" && <>
        <p>Java 将安装到全局 Java 库，核心下载到全局核心库。不会绑定实例。</p>
        {sequential && <p>同一资源库内需逐份下载。请保持下载中心可见，离开将停止后续提交。</p>}
        {excluded > 0 && <div className="resume-recheck">
          <p role="alert">已排除 {excluded} 份未通过核对的文件。</p>
          {retryItems.length > 0 && <Button onClick={() => void check()}>
            重查暂时失败的 {retryItems.length} 份
          </Button>}
        </div>}
        {reviews.map(({ item, plan, problem }) => <div className="resume-version" key={item.id}>
          {plan ? <>
            <label className="resume-candidate">
              <input type="checkbox" checked={selected.includes(item.id)} onChange={() => toggle(item.id)} />
              <span>{recovered.includes(item.id) && <span className="resume-recovered">
                {selected.includes(item.id) ? "重查通过 · 已勾选" : "重查通过 · 核对后可勾选"}
              </span>}<PlanIdentity plan={plan} /><small>已写 {formatBytes(item.bytes)} · 还需约 {formatBytes(item.total - item.bytes)}</small></span>
            </label>
            <details><summary tabIndex={0}>校验摘要 · {plan.algorithm.toUpperCase().replace("SHA", "SHA-")}</summary>
              <code className="mono">{plan.digest}</code>
            </details>
          </> : <p><strong>{titleOf(item)}</strong> · {problem}</p>}
        </div>)}
        {Number.isFinite(earliest) && <p className="resume-timing">请在 {when.format(earliest)} 前确认。文件下载后还会完整校验，解压和安装需要额外空间。</p>}
      </>}
      {started && <>
        <p role="status">{step === "done" ? "已提交 " + queued + " / " + picked.length + " 份。请在下载队列查看进度。"
          : "已处理 " + completed + " / " + picked.length + " 份。收起进度可查看队列，离开下载中心将停止后续提交。"}</p>
        {results.includes("unknown") && <p role="alert">有请求未收到明确回执，已停止后续提交。请先查看队列，避免重复下载。</p>}
        {picked.map((row, i) => {
          const result = results[i];
          return <div className="resume-result" key={row.item.id}>
            <strong>{titleOf(row.item)}</strong>
            <span className={result && !["queued", "sending", "waiting"].includes(result) ? "resume-problem" : undefined}>
              {messages[result ?? "waiting"]}
            </span>
          </div>;
        })}
      </>}
    </div>
  </Dialog>;
}
