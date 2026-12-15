import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { ScheduledCleanupItem, ScheduledCleanupPolicy, ScheduledCleanupResult, WorldRecord } from "../../api/types";
import { Banner, Button, ErrorState, formatBytes } from "../../components/primitives";
import { Dialog } from "../../components/dialog";
import { cleanupComplete, cleanupPlan, cleanupReason, type CleanupPlan } from "./cleanupReview";

const DAY = 86_400_000;
const PAGE = 10;
const date = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "medium" });
const worldName = (w: WorldRecord) => (w.levelName && w.levelName !== w.relPath ? w.levelName + "（" + w.relPath + "）" : w.relPath)
  + (w.present === false ? " · 当前缺失" : "");
const stale = "清单已过期或备份发生变化。请重新预览，核对更新后的清单。";
const unknown = "无法确认清理结果。备份历史已请求刷新，请先核对后再决定是否继续。";
type State =
  | { step: "input"; warning?: string; error?: unknown }
  | { step: "loading" }
  | { step: "review" | "confirm" | "deleting"; plan: CleanupPlan }
  | { step: "done"; result: ScheduledCleanupResult; skipped: ScheduledCleanupItem[] };
interface CleanupProps {
  api: ApiClient;
  instanceId: string;
  worlds: WorldRecord[];
  initialWorldId?: string;
  preset?: { policy: ScheduledCleanupPolicy; label: string };
  onRefresh: () => void;
  onClose: () => void;
}

async function requestPlan(api: ApiClient, instanceId: string, input: CleanupPlan["input"], signal: AbortSignal) {
  const started = Date.now();
  const { review } = await api.previewScheduledCleanup(instanceId, input, signal);
  return signal.aborted ? null : cleanupPlan(input, review, started);
}

function skipLabel(code: string) {
  switch (code) {
    case "STORAGE_SNAPSHOT_PROTECTED": return "备份受保护";
    case "STORAGE_RETENTION_STALE": return "备份状态已变化";
    case "STORAGE_INVALID_SNAPSHOT": return "备份不可用";
    case "STORAGE_SNAPSHOT_DELETE_FAILED_RESTORED": return "未能删除，已回退";
    case "STORAGE_SNAPSHOT_DELETE_RECOVERY_REQUIRED": return "需要人工核对，请保留现场文件";
    case "STORAGE_SNAPSHOT_DELETE_CAS_FAILED": return "索引已变化，请核对备份";
    default: return "删除结果待核对";
  }
}

function Rows({ items, label, skipped }: { items: ScheduledCleanupItem[]; label: string; skipped?: Map<string, string> }) {
  const [page, setPage] = useState(0);
  const pages = Math.ceil(items.length / PAGE);
  return <div role="region" aria-label={label} className="cleanup-list">
    <ul>{items.slice(page * PAGE, (page + 1) * PAGE).map(row =>
      <li key={row.snapshotId}>
        <div><strong>{date.format(row.createdAtMs)}</strong><span>{formatBytes(row.totalBytes)}</span></div>
        <div><span>{skipped ? skipLabel(skipped.get(row.snapshotId) ?? "") : cleanupReason(row)}</span><code title={row.snapshotId}>{row.snapshotId.slice(-12)}</code></div>
      </li>)}</ul>
    {pages > 1 ? <div className="archive-actions">
      <Button disabled={!page} onClick={() => setPage(page - 1)}>上一页</Button>
      <span role="status">第 {page + 1} / {pages} 页</span>
      <Button disabled={page + 1 === pages} onClick={() => setPage(page + 1)}>下一页</Button>
    </div> : null}
  </div>;
}

function Decisions({ plan }: { plan: CleanupPlan }) {
  const [kept, setKept] = useState(!plan.removing.length);
  if (!plan.keeping.length) return <Banner>该世界暂无可评估的自动备份。</Banner>;
  return <>
    <div className="cleanup-tabs" role="group" aria-label="清理明细">
      <button type="button" disabled={!plan.removing.length} aria-pressed={!kept} onClick={() => setKept(false)}>待删除 {plan.removing.length} 份</button>
      <button type="button" aria-pressed={kept} onClick={() => setKept(true)}>保留 {plan.keeping.length} 份</button>
    </div>
    <Rows key={String(kept)} items={kept ? plan.keeping : plan.removing} label={kept ? "保留明细" : "待删除明细"} />
  </>;
}

export function ScheduledCleanupDialog({ api, instanceId, worlds, initialWorldId, preset, onRefresh, onClose }: CleanupProps) {
  const [id, setId] = useState(initialWorldId || (worlds.length === 1 ? worlds[0]!.id : ""));
  const [mode, setMode] = useState<"count" | "days">("count");
  const [amount, setAmount] = useState("10");
  const [state, setState] = useState<State>({ step: "input" });
  const read = useRef<AbortController | null>(null);
  const submitting = useRef(false);
  const body = useRef<HTMLDivElement>(null);
  const target = worlds.find(w => w.id === id);
  const world = target ? worldName(target) : "未选择世界";
  const rule = preset?.label ?? `保留最近 ${amount} ${mode === "days" ? "天" : "份"}`;
  const valid = target && (preset || (/^\d+$/.test(amount) && Number.isSafeInteger(Number(amount))
    && (mode === "count" || Number(amount) <= 36500)));
  const waiting = state.step === "loading";
  const deleting = state.step === "deleting";
  const plan = state.step === "review" || state.step === "confirm" ? state.plan : null;
  const summary = plan ? `${plan.removing.length} 份 · 逻辑大小 ${formatBytes(plan.bytes)}` : "";

  useEffect(() => () => read.current?.abort(), []);
  useEffect(() => {
    if (!plan) return;
    const timer = window.setTimeout(() => {
      if (!submitting.current) setState({ step: "input", warning: stale });
    }, Math.max(0, plan.expires - Date.now()));
    return () => window.clearTimeout(timer);
  }, [plan]);
  useLayoutEffect(() => {
    const panel = body.current?.closest(".dialog");
    panel?.querySelector(".dialog__body")?.scrollTo?.(0, 0);
    if (state.step === "confirm" || state.step === "review" || state.step === "done") {
      panel?.querySelector<HTMLElement>("[data-cancel]")?.focus({ preventScroll: true });
    }
  }, [state.step]);

  async function preview() {
    if (!valid || read.current || submitting.current) return;
    const input = { worldId: id, policy: preset?.policy ?? (mode === "count" ? { keepLast: Number(amount) }
      : { keepLast: 0, maxAgeMs: Number(amount) * DAY }) };
    const controller = new AbortController();
    read.current = controller;
    setState({ step: "loading" });
    try {
      const parsed = await requestPlan(api, instanceId, input, controller.signal);
      if (controller.signal.aborted) return;
      if (!parsed) setState({ step: "input", warning: "预览数据不完整，无法清理。请重新预览。" });
      else if (parsed.expires <= Date.now()) setState({ step: "input", warning: stale });
      else setState({ step: "review", plan: parsed });
    } catch (error) {
      if (!controller.signal.aborted) setState({ step: "input", error });
    } finally {
      read.current = null;
    }
  }

  async function apply() {
    if (state.step !== "confirm" || submitting.current) return;
    const plan = state.plan;
    if (!target || id !== plan.input.worldId || Date.now() >= plan.expires) {
      setState({ step: "input", warning: stale });
      return;
    }
    submitting.current = true;
    setState({ step: "deleting", plan });
    try {
      const { cleanup } = await api.applyScheduledCleanup(instanceId, plan.input, plan.token);
      if (!cleanupComplete(plan, cleanup)) setState({ step: "input", warning: unknown });
      else {
        const skipped = new Set(cleanup.skipped.map(row => row.snapshotId));
        setState({ step: "done", result: cleanup, skipped: plan.removing.filter(row => skipped.has(row.snapshotId)) });
      }
    } catch (error) {
      if (error instanceof ApiError && error.code === "STORAGE_RETENTION_STALE") setState({ step: "input", warning: stale });
      else setState({ step: "input", warning: unknown, error });
    } finally {
      submitting.current = false;
      onRefresh();
    }
  }

  const close = () => { if (!submitting.current) onClose(); };
  const back = () => setState({ step: "input" });
  const heading = state.step === "confirm" || deleting ? "确认删除自动备份" : state.step === "done" ? "清理结果" : "清理自动备份";
  const footer = state.step === "input" || waiting ? <>
    <Button onClick={close} data-cancel="true">取消</Button>
    <Button variant="primary" disabled={!valid || waiting} onClick={() => void preview()}>{waiting ? "正在预览…" : "预览清单"}</Button>
  </> : state.step === "done" ? <Button data-cancel="true" onClick={close}>完成</Button>
    : state.step === "review" ? <>
      <Button onClick={back} data-cancel="true">{preset ? "返回" : "调整规则"}</Button>
      {state.plan.removing.length > 0 ? <Button variant="danger"
        onClick={() => setState({ step: "confirm", plan: state.plan })}>清理 {state.plan.removing.length} 份…</Button>
        : <Button variant="primary" onClick={close}>完成</Button>}
    </> : <>
      <Button data-cancel="true" disabled={deleting} onClick={() => setState({ step: "review", plan: state.plan })}>返回核对</Button>
      <Button variant="danger" disabled={deleting || !target} onClick={() => void apply()}>{deleting ? "正在删除…" : `确认删除 ${state.plan.removing.length} 份`}</Button>
    </>;

  return <Dialog open title={heading} onClose={close} destructive footer={footer}>
    <div ref={body} className="cleanup-panel">
      {state.step === "input" || waiting ? <>
        {preset ? <p><strong>{world}</strong> · {rule}</p> : <>
          <label className="field"><span className="field__label">清理范围</span>
            <select className="field__input" value={id} onChange={e => setId(e.target.value)} disabled={waiting}>
              <option value="" disabled>选择一个世界</option>
              {worlds.map(w => <option key={w.id} value={w.id}>{worldName(w)}</option>)}
            </select>
          </label>
          <div className="archive-filters">
            <label className="field"><span className="field__label">保留方式</span>
              <select className="field__input" value={mode} disabled={waiting} onChange={e => {
                const days = e.target.value === "days";
                setMode(days ? "days" : "count");
                setAmount(days ? "30" : "10");
              }}>
                <option value="count">保留最近几份</option>
                <option value="days">保留最近几天</option>
              </select>
            </label>
            <label className="field"><span className="field__label">{mode === "count" ? "保留份数" : "保留天数"}</span>
              <input className="field__input" type="number" min={0} max={mode === "days" ? 36500 : undefined}
                value={amount} required disabled={waiting} onChange={e => setAmount(e.target.value)} />
            </label>
          </div>
          {!valid && target ? <p className="field-hint" role="alert">{mode === "days" ? "请输入 0 到 36500 之间的整数天数。" : "请输入非负整数份数。"}</p> : null}
        </>}
        <p>此世界各个计划生成的自动备份一起计算，至少保留最新的一份。手动备份、导入备份和恢复前保全均不参与清理。</p>
        <p className="field-hint">预览不会删除文件。此次清理不会修改定时计划。计划下次执行时会先新建备份，再按当时的情况计算。</p>
        {state.step === "input" && state.warning ? <Banner tone="warning" role="alert">{state.warning}</Banner> : null}
        {state.step === "input" && state.error ? <ErrorState error={state.error} compact /> : null}
      </> : state.step === "done" ? <>
        <p><strong>{world}</strong></p>
        <Banner tone={state.skipped.length ? "warning" : "success"}>已删除 {state.result.deletedIds.length} 份自动备份{state.skipped.length ? `，跳过 ${state.skipped.length} 份` : ""}。</Banner>
        {state.skipped.length ? <>
          <p>以下备份已跳过。请在备份历史中核对状态，再决定是否重新预览。</p>
          <Rows items={state.skipped} label="跳过的备份" skipped={new Map(state.result.skipped.map(row => [row.snapshotId, row.code]))} />
        </> : null}
      </> : <>
        <p><strong>{world}</strong> · {rule}</p>
        {state.step === "review" ? <>
          {state.plan.removing.length ? <p>待删除 {summary}。实际释放空间可能更少。清单有效期为 5 分钟。</p> : state.plan.keeping.length ? <Banner>没有需要清理的自动备份。</Banner> : null}
          <Decisions plan={state.plan} />
        </> : deleting ? <p role="status">正在按确认的清单清理，请稍候。</p>
          : <Banner tone="danger">将永久删除{state.plan.removing.length > PAGE ? "全部分页" : "清单"}中的 {summary}。保留 {state.plan.keeping.length} 份自动备份。此操作无法撤销。</Banner>}
      </>}
    </div>
  </Dialog>;
}

// 编辑中的规则只读试算，结果不参与执行。父级按世界和规则重建此组件。
export function ScheduledRulePreview({ api, instanceId, worldId, policy, disabled }: {
  api: ApiClient;
  instanceId: string;
  worldId: string;
  policy: ScheduledCleanupPolicy;
  disabled: boolean;
}) {
  const active = useRef<AbortController | null>(null);
  const [reading, setReading] = useState(false);
  const [plan, setPlan] = useState<CleanupPlan | null>(null);
  const [failure, setFailure] = useState<unknown>();
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (!plan) return;
    const timer = window.setTimeout(() => setPlan(null), Math.max(0, plan.expires - Date.now()));
    return () => window.clearTimeout(timer);
  }, [plan]);

  async function read() {
    if (disabled || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setPlan(null);
    setFailure(null);
    setReading(true);
    try {
      const input = { worldId, policy };
      const parsed = await requestPlan(api, instanceId, input, controller.signal);
      if (controller.signal.aborted) return;
      if (!parsed || parsed.expires <= Date.now()) throw new Error("请重新试算保留规则。");
      setPlan(parsed);
    } catch (error) {
      if (!controller.signal.aborted) setFailure(error);
    } finally {
      if (!controller.signal.aborted) setReading(false);
      active.current = null;
    }
  }

  return <div className="cleanup-panel">
    <div className="archive-actions">
      <Button onClick={() => void read()} disabled={disabled || reading}>{reading ? "正在试算…" : plan ? "重新试算" : "试算保留规则"}</Button>
      {plan ? <Button variant="ghost" onClick={() => setPlan(null)}>收起明细</Button> : null}
    </div>
    {failure ? <ErrorState error={failure} compact /> : null}
    {plan ? <>
      <p className="field-hint" role="status">按当前备份试算，保留 {plan.keeping.length} 份，可清理 {plan.removing.length} 份。保存计划不会立即删除。下次成功备份后将包含新的一份，再按当时的清单计算。</p>
      <Decisions plan={plan} />
    </> : null}
  </div>;
}
