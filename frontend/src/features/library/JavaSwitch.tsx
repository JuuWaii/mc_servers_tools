import { useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { RuntimeRecord, RuntimeReferences, RuntimeSwitchRequest, RuntimeSwitchResult } from "../../api/types";
import { Dialog } from "../../components/dialog";
import { Banner, Button } from "../../components/primitives";

type Row = RuntimeReferences["items"][number];
const limit = 20;

export function switchTargets(from: RuntimeRecord, options: RuntimeRecord[]) {
  if (!from.major || !Number.isInteger(from.major)) return [];
  return options.filter(to => to.id !== from.id && !!to.id && to.absPath !== from.absPath &&
    to.major === from.major && to.state === "active" && !to.needsRebind && !to.recoverable &&
    !to.rosetta && ((to.verifiedAtMs ?? 0) > 0 || to.verified === true));
}

function matches(result: RuntimeSwitchResult, request: RuntimeSwitchRequest, selected: Row[]) {
  return result?.applied === request.confirm && result.fromRuntimeId === request.fromRuntimeId &&
    result.toRuntimeId === request.toRuntimeId && typeof result.planHash === "string" &&
    /^[a-f0-9]{64}$/.test(result.planHash) && (!request.confirm || request.planHash === result.planHash) &&
    Array.isArray(result.items) && result.items.length === selected.length &&
    result.items.every((item, i) => item && item.instanceId === selected[i]?.instanceId &&
      item.name === selected[i]?.name && item.mcVersion === selected[i]?.mcVersion && typeof item.running === "boolean");
}

function describe(runtime: RuntimeRecord) {
  return runtime.vendor + " " + runtime.version + " · " + runtime.arch;
}

type Props = {
  api: ApiClient;
  runtime: RuntimeRecord;
  targets: RuntimeRecord[];
  references: RuntimeReferences;
  close: () => void;
  back: () => void;
  finish: (message: string) => void;
};

export function JavaSwitch({ api, runtime, targets, references, close, back, finish }: Props) {
  const [targetId, setTargetId] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<RuntimeSwitchResult>();
  const [error, setError] = useState("");
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const target = targets.find(row => row.id === targetId);
  const eligible = references.items.filter(row => row.configured);
  const selected = eligible.filter(row => selectedIds.includes(row.instanceId));
  const needle = query.trim().toLowerCase();
  const shown = eligible.filter(row => [row.name, row.mcVersion, row.instanceId].some(value => value.toLowerCase().includes(needle)));
  const hiddenCount = selected.length - shown.filter(row => selectedIds.includes(row.instanceId)).length;
  const combined = [...new Set([...selectedIds, ...shown.map(row => row.instanceId)])];
  const applying = busy && !!review;

  async function submit() {
    if (pending.current || error || !target || selected.length < 1 || selected.length > limit) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    const timer = window.setTimeout(() => controller.abort(), 20_000);
    const request: RuntimeSwitchRequest = {
      fromRuntimeId: runtime.id, toRuntimeId: target.id, instanceIds: selected.map(row => row.instanceId),
      ...(review ? { confirm: true, planHash: review.planHash } : { confirm: false }),
    };
    try {
      const result = await api.switchRuntimes(request, controller.signal);
      if (controller.signal.aborted || !matches(result, request, selected)) throw new Error();
      if (review) {
        finish("已更换 " + selected.length + " 个实例下次启动的 Java，当前进程不受影响");
      } else {
        setReview(result);
      }
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 403) {
        setError("仅本机管理员可批量更换 Java。请检查当前连接和权限。");
      } else if (cause instanceof ApiError && cause.status === 409) {
        setError(review
          ? "绑定或运行时已变化。请返回引用列表，重新核对所选实例和目标 Java。"
          : "无法一并更换。请核对实例是否正在执行任务、直接绑定原 Java，并与目标版本兼容。");
      } else {
        setError(review
          ? "无法确认更换结果。请返回查看各实例的实际绑定，确认前不要重复提交。"
          : "无法预览。请确认实例直接绑定了这份 Java，游戏版本受支持，且目标 Java 仍然可用。");
      }
    } finally {
      window.clearTimeout(timer);
      pending.current = null;
      setBusy(false);
    }
  }

  return <Dialog open key={review ? "review" : "choose"}
    title={review ? "确认下次启动的 Java" : "更换下次启动的 Java"}
    description={"原来使用 " + describe(runtime)}
    onClose={applying ? () => {} : close}
    footer={<>
      <Button disabled={applying} onClick={review && !error ? () => setReview(undefined) : back}>
        {review && !error ? "返回修改" : "返回引用列表"}
      </Button>
      {!error && <Button variant="primary" disabled={!target || !selected.length || busy} onClick={() => void submit()}>
        {review ? applying ? "正在更换…" : "确认更换（" + selected.length + "）" : busy ? "正在核对…" : "预览更换"}
      </Button>}
    </>}>
    <div className="runtime-switch">
      {error && <Banner tone="warning" role="alert">{error}</Banner>}
      {review && target ? <>
        <div className="runtime-switch__target">
          <b>改用 {describe(target)}</b>
          <small className="mono">{target.absPath}</small>
        </div>
        <p>只更改以下 {review.items.length} 个实例的下次启动设置。不会重启服务端，也不会删除旧 Java。</p>
        <ul>{review.items.map(row =>
          <li key={row.instanceId}>
            <div><b>{row.name}</b><small>Minecraft {row.mcVersion} · {row.instanceId.slice(-8)}</small></div>
            {row.running && <span>当前进程不变</span>}
          </li>)}</ul>
      </> : <>
        <label>目标 Java
          <select className="field__input" value={targetId} disabled={busy || !!error}
            onChange={event => setTargetId(event.target.value)}>
            <option value="">请选择已登记的 Java {runtime.major}</option>
            {targets.map(row => <option key={row.id} value={row.id}>
              {describe(row)} · {row.kind === "managed" ? "托管" : "本机"} · {row.id.slice(-8)}
            </option>)}
          </select>
        </label>
        {target && <small className="mono">{target.absPath}</small>}
        <p>只列出下次启动使用这份 Java 的实例。可选 1 至 {limit} 个，先预览，再确认。</p>
        {references.total > references.items.length && <p>仅包含引用列表前 {references.items.length} 项中的可选实例。</p>}
        {eligible.length > 6 && <input className="field__input" aria-label="筛选可更换的实例" type="search"
          value={query} onChange={event => setQuery(event.target.value)} placeholder="名称、游戏版本或实例 ID" />}
        <div className="runtime-switch__tools">
          <strong role="status">已选 {selected.length} 个{hiddenCount ? "（含筛选外 " + hiddenCount + " 个）" : ""}</strong>
          <button type="button" className="linkish" disabled={busy || !!error || combined.length > limit || combined.length === selected.length}
            onClick={() => setSelectedIds(combined)}>全选当前结果（{shown.length}）</button>
          <button type="button" className="linkish" disabled={busy || !!error || !selected.length}
            onClick={() => setSelectedIds([])}>清空选择</button>
        </div>
        {combined.length > limit && <small>一次最多选 {limit} 个。可先搜索或逐个勾选。</small>}
        {!shown.length && <p>没有匹配的实例。</p>}
        <ul>{shown.map(row => {
          const checked = selectedIds.includes(row.instanceId);
          return <li key={row.instanceId}>
            <label>
              <input type="checkbox" checked={checked} disabled={busy || !!error || (!checked && selected.length >= limit)}
                onChange={() => setSelectedIds(checked ? selectedIds.filter(id => id !== row.instanceId)
                  : [...selectedIds, row.instanceId])} />
              <span className="runtime-switch__name"><b>{row.name}</b><small>Minecraft {row.mcVersion} · {row.instanceId.slice(-8)}</small></span>
              {row.running && <span>当前进程也在用</span>}
            </label>
          </li>;
        })}</ul>
      </>}
    </div>
  </Dialog>;
}
