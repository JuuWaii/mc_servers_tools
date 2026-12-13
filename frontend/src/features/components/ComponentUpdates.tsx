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
const batchSize = 16;
const pageSize = 6;
type Result = ReturnType<typeof checkedBatch>[number];

function failure(error: unknown) {
  if (error instanceof ApiError) {
    if ([401, 403].includes(error.status)) return "当前会话无法检查此实例，请核对操作权限。";
    if ([404, 405].includes(error.status)) return "找不到实例或更新检查入口，请刷新页面并核对管理器版本。";
    if (error.status === 409) return "组件或实例状态可能已变化，请刷新组件列表再试。";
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
  const [busy, setBusy] = useState<"check" | "plan" | null>(null);
  const [message, setMessage] = useState("");
  const [review, setReview] = useState<UpdateReview | null>(null);
  const pending = useRef<AbortController | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const canUpgrade = instance.state === "stopped" && meta.capabilities.components?.upgrade === true;
  const available = results.filter(r => r.update.status === "available");
  const unresolved = results.filter(r => !["available", "current"].includes(r.update.status));
  const ordered = [...available, ...unresolved, ...results.filter(r => r.update.status === "current")];
  const remaining = linked.length - results.length;

  useLayoutEffect(() => {
    setResults([]);
    setReview(null);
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
    setResults([]);
    setMessage("");
    trigger.current?.focus();
  }

  function reportFailure(error: unknown) {
    if (error instanceof ApiError && [401, 403, 404, 405, 409].includes(error.status)) reset();
    setMessage(failure(error));
  }

  async function check() {
    if (pending.current || review || !linked.length) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy("check");
    setResults([]);
    setMessage("");
    setLimit(pageSize);
    try {
      for (let start = 0; start < linked.length; start += batchSize) {
        const batch = linked.slice(start, start + batchSize);
        const { items } = await api.checkComponentUpdates(instance.id, batch.map(c => c.id), controller.signal);
        if (controller.signal.aborted) return;
        const checked = checkedBatch(batch, items);
        setResults(previous => [...previous, ...checked]);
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
        <p id="check-updates-scope">点击后向 Modrinth 发送项目 ID、游戏版本和加载器，查找兼容正式版。不发送文件名或文件内容，不自动下载。
          {linked.length < components.length && ` 另有 ${components.length - linked.length} 项不在范围内。`}
          {linked.length > batchSize && " 每批最多 16 项，依次检查。"}</p>
      </div>
      <button ref={trigger} type="button" className="btn btn--secondary" aria-describedby="check-updates-scope"
        onClick={busy ? cancel : check}>{busy === "check" ? "停止检查" : busy === "plan" ? "取消查看计划" : results.length ? "重新检查" : "检查更新"}</button>
    </div>
    <div role="status" aria-atomic="true">
      {busy === "check" && <p>正在检查第 {Math.floor(results.length / batchSize) + 1} 批，共 {Math.ceil(linked.length / batchSize)} 批…</p>}
      {busy === "plan" && <p>正在核对升级计划…</p>}
      {results.length > 0 && <p>已检查 {results.length} / {linked.length} 项 · <strong>{available.length} 项有更新</strong>
        {unresolved.length > 0 && ` · ${unresolved.length} 项未能判断`}
        {remaining > 0 && ` · ${remaining} 项尚无结果`}</p>}
      {message && <p className="component-updates__message">{message}</p>}
    </div>
    {results.length > 0 && <>
      {available.length > 0 && !canUpgrade && <p>{!meta.capabilities.components?.upgrade ? "当前会话无法升级组件。" : "请先停服，再重新检查并逐项升级。"}</p>}
      <ul>{ordered.slice(0, limit).map(({ component, update }) => (
        <li key={component.id}>
          <div>
            <strong id={`update-name-${component.id}`}>{component.project?.title || component.project?.slug || component.project?.id}</strong>
            {update.status === "available" ? <>
              <p>{installedVersion(component)} → <b>{update.candidate.version}</b></p>
              <p>{new Date(update.candidate.publishedAt).toLocaleDateString("zh-CN")} · {formatBytes(update.candidate.size)}</p>
            </> : <p>{labels[update.status]}</p>}
          </div>
          {update.status === "available" && canUpgrade && <button type="button" className="btn btn--secondary"
            aria-describedby={`update-name-${component.id}`} aria-disabled={Boolean(busy)} onClick={() => void preview(component, update)}>查看升级计划</button>}
        </li>
      ))}</ul>
      {limit < results.length && <Button variant="ghost" onClick={() => setLimit(limit + pageSize)}>查看更多结果（余 {results.length - limit} 项）</Button>}
      {!busy && <Button variant="ghost" onClick={reset}>清除检查结果</Button>}
    </>}
    {review && <ComponentInstallDialog open mode="upgrade" component={review.component} checkedUpgrade={review}
      api={api} meta={meta} instance={instance} onInstalled={onInstalled} onClose={() => setReview(null)}
      onSubmitting={() => { setResults([]); setMessage(""); }} />}
  </section>;
}
