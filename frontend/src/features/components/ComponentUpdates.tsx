import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { AvailableComponentUpdate, ComponentRecord, InstanceDetail, Meta } from "../../api/types";
import { IconRefresh } from "../../components/icons";
import { Button, formatBytes } from "../../components/primitives";
import { ComponentInstallDialog } from "./ComponentInstallDialog";
import { checkedBatch, installedVersion, linkedComponents, matchesPlan, type UpdateReview } from "./updateReview";
import "./component-updates.css";

const labels = {
  current: "未发现更新的兼容正式版",
  unavailable: "查询失败，可稍后重试",
  unsupported: "暂不支持此组件",
  unverified: "无法核实版本或文件",
};
function queryMessage(reason: unknown) {
  switch (reason) {
    case "timeout": return "查询超时，可稍后补查";
    case "rate-limit": return "来源限制了查询频率，请稍后补查";
    case "network": return "连接 Modrinth 失败，检查网络后可补查";
    case "unpublished": return "项目暂未公开提供，请到来源核实";
    case "not-found": return "来源未找到此项目或版本，请核对安装记录";
    default: return labels.unavailable;
  }
}

const batchSize = 16;
// A batch has a single deadline. A smaller, user-requested follow-up
// prevents a few slow projects from holding up a whole page.
const retrySize = 4;
const pageSize = 6;
type Result = ReturnType<typeof checkedBatch>[number];
type Filter = "all" | "available" | "retry" | "review" | "current";

function bucket({ update }: Result): Exclude<Filter, "all"> {
  if (update.status === "available" || update.status === "current") return update.status;
  if (update.status === "unavailable" && update.reason !== "unpublished" && update.reason !== "not-found") return "retry";
  return "review";
}

function failure(error: unknown) {
  if (error instanceof ApiError) {
    if ([401, 403].includes(error.status)) return "当前会话无法检查此实例，请核对操作权限。";
    if ([404, 405].includes(error.status)) return "找不到实例或更新检查入口，请刷新页面并核对管理器版本。";
    if (error.status === 409) return "组件或实例状态可能已变化，请刷新组件列表再试。";
    if (error.status === 503 && error.code === "COMPONENT_UPDATE_TIMEOUT") return "这批查询超时，稍后可点「补查」重试。";
    if (error.status === 429) return "请求过于频繁，请稍后重试。";
  }
  return "未取得有效结果，请检查网络和管理器版本后重试。";
}

export function ComponentUpdates({ api, meta, instance, components, onInstalled }: {
  api: ApiClient; meta: Meta; instance: InstanceDetail; components: ComponentRecord[];
  onInstalled: (message: string) => void;
}) {
  const linked = useMemo(() => linkedComponents(components), [components]);
  const [results, setResults] = useState<Result[]>([]);
  const [limit, setLimit] = useState(pageSize);
  const [filter, setFilter] = useState<Filter>("all");
  const [progress, setProgress] = useState<{ step: number; total: number; retry: boolean }>();
  const [busy, setBusy] = useState<"check" | "plan" | null>(null);
  const [message, setMessage] = useState("");
  const [review, setReview] = useState<UpdateReview | null>(null);
  const pending = useRef<AbortController | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const canUpgrade = instance.state === "stopped" && meta.capabilities.components?.upgrade === true;
  const available = results.filter(r => bucket(r) === "available");
  const failed = results.filter(r => bucket(r) === "retry");
  const reviewNeeded = results.filter(r => bucket(r) === "review");
  const current = results.filter(r => bucket(r) === "current");
  const unresolved = failed.length + reviewNeeded.length;
  const ordered = { all: [...available, ...failed, ...reviewNeeded, ...current], available, retry: failed, review: reviewNeeded, current };
  const visible = ordered[filter];
  const remaining = linked.length - results.length;
  const retryCount = failed.length + remaining;

  useLayoutEffect(() => {
    setResults([]);
    setReview(null);
    setProgress(undefined);
    setFilter("all");
    setBusy(null);
    setMessage("");
    return () => { pending.current?.abort(); pending.current = null; };
  }, [api, linked]);

  function cancel() {
    pending.current?.abort();
    pending.current = null;
    setMessage(busy === "plan" ? "已取消查看计划。" : "已停止检查。");
    setBusy(null);
  }

  function reset() {
    setProgress(undefined);
    setFilter("all");
    setResults([]);
    setMessage("");
    trigger.current?.focus();
  }

  function reportFailure(error: unknown) {
    if (error instanceof ApiError && [401, 403, 404, 405, 409].includes(error.status)) reset();
    setMessage(failure(error));
  }

  async function check(retry = false) {
    if (pending.current || review || !linked.length) return;
    // Freeze this click's scope. Replacing a failed result must not enqueue
    // another request, even if the service returns the same status again.
    const kept = retry ? results : [];
    const byId = new Map(kept.map(row => [row.component.id, row]));
    const work = linked.filter(c => {
      const row = byId.get(c.id);
      return !row || bucket(row) === "retry";
    });
    if (!work.length) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy("check");
    setResults(kept);
    setMessage("");
    setLimit(pageSize);
    setFilter("all");
    if (retry) trigger.current?.focus();
    const size = retry ? retrySize : batchSize;
    const total = Math.ceil(work.length / size);
    try {
      for (let start = 0; start < work.length; start += size) {
        setProgress({ step: 1 + start / size, total, retry });
        const batch = work.slice(start, start + size);
        const { items } = await api.checkComponentUpdates(instance.id, batch.map(c => c.id), controller.signal);
        if (controller.signal.aborted) return;
        for (const row of checkedBatch(batch, items)) byId.set(row.component.id, row);
        setResults(linked.flatMap(c => byId.get(c.id) ?? []));
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      reportFailure(error);
    } finally {
      if (pending.current === controller) { pending.current = null; setBusy(null); }
    }
  }

  async function preview(component: ComponentRecord, update: AvailableComponentUpdate) {
    if (pending.current || review || !canUpgrade) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy("plan");
    setMessage("");
    try {
      const { plan } = await api.planComponent(instance.id, {
        source: "modrinth", projectIdOrSlug: update.candidate.projectId,
        kind: component.kind ?? component.type, versionId: update.candidate.versionId,
      }, controller.signal);
      if (controller.signal.aborted) return;
      const selection = { component, update, plan };
      if (!matchesPlan(selection)) {
        reset();
        setMessage("无法核对计划中的项目、版本或文件校验值。请刷新组件列表并重新检查更新。");
        return;
      }
      setReview(selection);
    } catch (error) {
      if (controller.signal.aborted) return;
      reportFailure(error);
    } finally {
      if (pending.current === controller) { pending.current = null; setBusy(null); }
    }
  }

  if (!linked.length) return <p className="field-hint">没有关联 Modrinth 项目 ID 的模组或插件可供检查。</p>;
  return <section className="component-updates" aria-label="组件更新">
    <div className="component-updates__bar">
      <div>
        <h3><IconRefresh size={15} /> 已关联 Modrinth · {linked.length} 项</h3>
        <p id="check-updates-scope">仅在检查时向 Modrinth 发送项目 ID、游戏版本和加载器。不会上传文件或文件名，也不会自动下载。
          {linked.length < components.length && ` 另有 ${components.length - linked.length} 项不在范围内。`}
          {linked.length > batchSize && " 每批最多 16 项，依次检查。"}</p>
      </div>
      <button ref={trigger} type="button" className="btn btn--secondary" aria-describedby="check-updates-scope"
        onClick={busy ? cancel : () => void check()}>{busy === "check" ? "停止检查" : busy === "plan" ? "取消查看计划" : results.length ? "重新检查" : "检查更新"}</button>
    </div>
    <div role="status" aria-atomic="true">
      {busy === "check" && progress && <p>正在{progress.retry ? "补查" : "检查"}第 {progress.step} 批，共 {progress.total} 批…</p>}
      {busy === "plan" && <p>正在核对升级计划…</p>}
      {results.length > 0 && <p>已检查 {results.length} / {linked.length} 项 · <strong>{available.length} 项有更新</strong>
        {unresolved > 0 && ` · ${unresolved} 项未能判断`}
        {remaining > 0 && ` · ${remaining} 项尚无结果`}</p>}
      {message && <p className="component-updates__message">{message}</p>}
    </div>
    {progress && !busy && retryCount > 0 && <div className="component-updates__retry">
      <p id="retry-updates-scope">{[failed.length > 0 && "查询失败 " + failed.length + " 项",
        remaining > 0 && "尚无结果 " + remaining + " 项"].filter(Boolean).join("，")}。只补查这些项，保留其他结果。{retryCount > retrySize && `每批最多 ${retrySize} 项。`}</p>
      <button type="button" className="btn btn--secondary" aria-describedby="retry-updates-scope"
        onClick={() => void check(true)}>补查 {retryCount} 项</button>
    </div>}
    {results.length > 0 && <>
      {(results.length > pageSize || unresolved > 0) && <label className="component-updates__filter">筛选已查结果
        <select className="field__input" value={filter} onChange={event => { setFilter(event.currentTarget.value as Filter); setLimit(pageSize); }}>
          <option value="all">全部结果（{results.length}）</option>
          <option value="available">有更新（{available.length}）</option>
          <option value="retry">查询失败（{failed.length}）</option>
          <option value="review">需核实（{reviewNeeded.length}）</option>
          <option value="current">未发现更新（{current.length}）</option>
        </select>
      </label>}
      {available.length > 0 && !canUpgrade && <p>{!meta.capabilities.components?.upgrade ? "当前会话无法升级组件。" : "请先停服，再重新检查并逐项升级。"}</p>}
      {!visible.length && <p>当前筛选下没有结果。</p>}
      <ul>{visible.slice(0, limit).map(({ component, update }) => (
        <li key={component.id}>
          <div>
            <strong id={`update-name-${component.id}`}>{component.project?.title || component.project?.slug || component.project?.id}</strong>
            {update.status === "available" ? <>
              <p>{installedVersion(component)} → <b>{update.candidate.version}</b></p>
              <p>{new Date(update.candidate.publishedAt).toLocaleDateString("zh-CN")} · {formatBytes(update.candidate.size)}</p>
            </> : <p>{update.status === "unavailable" ? queryMessage(update.reason) : labels[update.status]}</p>}
          </div>
          {update.status === "available" && canUpgrade && <button type="button" className="btn btn--secondary"
            aria-describedby={`update-name-${component.id}`} aria-disabled={Boolean(busy)} onClick={() => void preview(component, update)}>查看升级计划</button>}
        </li>
      ))}</ul>
      {limit < visible.length && <Button variant="ghost" onClick={() => setLimit(limit + pageSize)}>查看更多结果（余 {visible.length - limit} 项）</Button>}
      {!busy && <Button variant="ghost" onClick={reset}>清除检查结果</Button>}
    </>}
    {review && <ComponentInstallDialog open mode="upgrade" component={review.component} checkedUpgrade={review}
      api={api} meta={meta} instance={instance} onInstalled={onInstalled} onClose={() => setReview(null)}
      onSubmitting={() => { setProgress(undefined); setResults([]); setMessage(""); }} />}
  </section>;
}
