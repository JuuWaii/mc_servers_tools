import { useLayoutEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { InstanceDetail, InstanceMemory } from "../../api/types";
import { useVisibleRead } from "../../app/useVisibleRead";
import { IconRefresh } from "../../components/icons";
import { Button, ErrorState, Spinner } from "../../components/primitives";
import "./instance-memory.css";

type Draft = { mode: "auto" | "manual"; initial: string; max: string };
type Capacity = NonNullable<InstanceMemory["capacity"]>;
type Props = { api: ApiClient; instance: InstanceDetail };

function heapText(heap: { initialMiB: number | null; maxMiB: number | null }) {
  if (heap.initialMiB == null || heap.maxMiB == null) return "暂无堆配置记录";
  return `初始 ${heap.initialMiB} MiB / 最大 ${heap.maxMiB} MiB`;
}

function savedDraft(memory: InstanceMemory): Draft {
  const heap = memory.setting.mode === "manual" ? memory.setting : memory.recommendation;
  return { mode: memory.setting.mode, initial: String(heap?.initialMiB ?? ""), max: String(heap?.maxMiB ?? "") };
}

function needed(max: number, capacity: Capacity) {
  return max + capacity.baseNativeMiB + Math.ceil(max / 8);
}

// Only project a draft when the backend supplied a consistent profile for this snapshot.
function capacityOf(memory: InstanceMemory) {
  const c = memory.capacity;
  if (!c || memory.blocked === "java-binding") return null;
  const { budgetMiB } = memory.budget;
  const max = memory.setting.mode === "manual" ? memory.setting.maxMiB : memory.recommendation?.maxMiB ?? c.minimumHeapMiB;
  if (![c.minimumHeapMiB, c.preferredHeapMiB, c.baseNativeMiB, c.minimumRequiredMiB, c.requestedMiB, c.shortfallMiB,
    c.maxFittingHeapMiB === null ? 0 : c.maxFittingHeapMiB, budgetMiB].every(n => Number.isSafeInteger(n) && n >= 0) ||
    c.minimumHeapMiB < memory.limits.minMiB || c.preferredHeapMiB < c.minimumHeapMiB ||
    c.minimumRequiredMiB !== needed(c.minimumHeapMiB, c) || c.requestedMiB !== needed(max, c) ||
    c.shortfallMiB !== Math.max(0, c.requestedMiB - budgetMiB) || Boolean(c.shortfallMiB) !== (memory.blocked === "insufficient-memory") ||
    (c.maxFittingHeapMiB !== null && (c.maxFittingHeapMiB < memory.limits.minMiB || c.maxFittingHeapMiB > memory.limits.maxMiB ||
      needed(c.maxFittingHeapMiB, c) > budgetMiB))) return null;
  return c;
}

function Budget({ memory, capacity, editing }: { memory: InstanceMemory; capacity: Capacity | null; editing: boolean }) {
  const { budget, running, setting, blocked, next, recommendation } = memory;
  const manual = setting.mode === "manual";
  const short = blocked === "insufficient-memory";
  const used = capacity?.requestedMiB;
  const title = blocked === "java-binding" ? "绑定 Java 后可估算启动内存"
    : short ? capacity ? `下次启动预计还差 ${capacity.shortfallMiB} MiB` : "当前内存预算不足"
    : next ? "当前预算预计够用" : "暂时无法估算启动内存";
  return <>
    <div className="memory-summary" data-short={short}>
      {editing && <span className="memory-saved-caption">按已保存设置估算</span>}
      <h3>{title}</h3>
      <p>当前预算 {budget.budgetMiB} MiB{used != null && ` · ${!manual && !recommendation ? "自动模式最低需要" : "预计需要"} ${used} MiB`}</p>
      {used != null && <div className="memory-bar" aria-hidden="true">
        <span style={{ width: `${100 * Math.min(used, budget.budgetMiB) / Math.max(used, budget.budgetMiB, 1)}%` }} />
      </div>}
      {manual && capacity && setting.maxMiB < capacity.minimumHeapMiB &&
        <p>已保存的最大堆低于核心自动最低堆 {capacity.minimumHeapMiB} MiB，可能影响稳定运行。</p>}
      {blocked === "java-binding" ? <p>请在「Java 绑定」中选择运行时，再刷新采样。</p>
        : !recommendation ? <p>暂无自动建议。请关闭不需要的应用，或在合适时正常停止闲置实例，再刷新采样。</p>
        : short && !editing && <p>{memory.editable ? "可将自动建议填入手动草稿并核对，或释放内存后刷新采样。" : "请释放内存后刷新采样，或请管理员检查堆设置。"}</p>}
    </div>
    <dl className="memory-lines">
      <div><dt>已保存 · {manual ? "手动" : "自动"}</dt><dd>下次启动 · {manual ? heapText(setting) : next ? heapText(next) : "待计算"}</dd></div>
      <div><dt>自动建议</dt><dd>{recommendation ? heapText(recommendation) : "暂无建议"}</dd></div>
      {running && <>
        <div><dt>当前进程的 Java 堆</dt><dd>{heapText(running)}</dd></div>
        <div><dt>进程 RSS 实测</dt><dd>{running.rssBytes == null ? "暂无采样" : `${Math.round(running.rssBytes / (1024 * 1024))} MiB`} · 驻留内存，包含堆与非堆</dd></div>
      </>}
    </dl>
    <details className="memory-detail">
      <summary>查看预算明细</summary>
      <dl className="memory-lines">
        <div><dt>系统预留</dt><dd>{budget.systemReserveMiB} MiB</dd></div>
        <div><dt>其他实例占用及预留</dt><dd>{budget.otherCommittedMiB} MiB</dd></div>
        {capacity && <>
          <div><dt>核心自动堆</dt><dd>最低 {capacity.minimumHeapMiB} MiB / 偏好 {capacity.preferredHeapMiB} MiB</dd></div>
          <div><dt>自动模式最低总量</dt><dd>{capacity.minimumRequiredMiB} MiB</dd></div>
          <div><dt>非堆预留</dt><dd>基础 {capacity.baseNativeMiB} MiB，加上最大堆的 1/8（向上取整）</dd></div>
          <div><dt>预算可容纳的手动堆</dt><dd>{capacity.maxFittingHeapMiB === null
            ? `不足以容纳手动下限 ${memory.limits.minMiB} MiB`
            : `最多 ${capacity.maxFittingHeapMiB} MiB，仅表示预算上限`}</dd></div>
        </>}
      </dl>
      <p>预算会随系统可用内存及其他实例变化。预计需要的总量包含最大堆和非堆预留，启动时会重新检查。</p>
    </details>
  </>;
}

function DraftEstimate({ max, memory, capacity, automatic = false }: { max: number; memory: InstanceMemory; capacity: Capacity | null; automatic?: boolean }) {
  if (!capacity) return <p>{memory.blocked === "java-binding" ? "绑定 Java 后才能估算草稿所需内存。" : "当前管理器未提供草稿预算估算。"}</p>;
  const total = needed(max, capacity);
  const gap = total - memory.budget.budgetMiB;
  return <>
    <p>{automatic ? memory.recommendation ? "自动草稿预计需要" : "自动草稿最低需要" : "手动草稿预计需要"} {total} MiB（含非堆预留 {total - max} MiB）
      <strong data-short={gap > 0}>{gap > 0 ? `超出预算 ${gap} MiB` : "在当前预算内"}</strong>
      {gap < 0 && <span> · 预计余量 {-gap} MiB</span>}
    </p>
    {max < capacity.minimumHeapMiB && <p data-short="true">最大堆低于该核心的自动最低堆 {capacity.minimumHeapMiB} MiB，可能影响稳定运行。建议先释放内存并重新采样。</p>}
  </>;
}

export function InstanceMemoryPanel(props: Props) {
  return <MemorySettings key={props.instance.id} {...props} />;
}

function MemorySettings({ api, instance }: Props) {
  const section = useRef<HTMLElement>(null);
  const mode = useRef<HTMLSelectElement>(null);
  const [open, setOpen] = useState(false);
  // A sample can invoke host process tools. Only sample an expanded fold.
  useLayoutEffect(() => {
    const fold = section.current?.closest("details");
    const sync = () => setOpen(fold?.open ?? true);
    sync();
    fold?.addEventListener("toggle", sync);
    return () => fold?.removeEventListener("toggle", sync);
  }, []);
  const [state, reload] = useVisibleRead(() => api.getInstanceMemory(instance.id),
    [api, instance.id, instance.core.type, instance.core.version, instance.core.loader, instance.core.loaderVersion,
      instance.mcVersion, instance.javaBinding?.runtimeId, instance.javaBinding?.version, instance.state,
      instance.isolation?.pid, instance.isolation?.startedAtMs], { enabled: open });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<unknown>(null);
  const write = useRef<symbol | null>(null);
  const memory = state.data;
  const denied = (error: unknown) => error instanceof ApiError && [401, 403].includes(error.status);
  const revoked = denied(state.error) || denied(saveError) || (!!memory && memory.editable !== true);
  const loading = state.status === "loading";
  const current = draft ?? (memory && savedDraft(memory));
  const initial = Number(current?.initial);
  const max = Number(current?.max);
  const valid = !!memory && !!current && (current.mode === "auto" || (
    Number.isInteger(initial) && Number.isInteger(max) &&
    initial >= memory.limits.minMiB && max <= memory.limits.maxMiB && max >= initial
  ));
  const capacity = memory && capacityOf(memory);

  useLayoutEffect(() => {
    setDraft(null);
    setMessage("");
    setSaving(false);
    setSaveError(null);
    return () => { write.current = null; };
  }, [api]);
  useLayoutEffect(() => {
    if (revoked) {
      write.current = null;
      setSaving(false);
      setDraft(null);
      setMessage("");
    }
  }, [revoked]);

  function edit(change: Partial<Draft>) {
    if (!current || !memory?.editable || revoked || loading || saving) return;
    setDraft({ ...current, ...change });
    setMessage("");
    setSaveError(null);
  }

  function refresh() {
    if (loading || saving) return;
    setMessage(draft ? "已刷新内存采样，保留了未保存的草稿。" : "已刷新内存采样。");
    setSaveError(null);
    reload();
  }

  async function save() {
    if (!draft || !valid || !memory?.editable || revoked || loading || write.current) return;
    const token = Symbol();
    write.current = token;
    setSaving(true);
    setSaveError(null);
    setMessage("");
    try {
      await api.updateInstanceMemory(instance.id, draft.mode === "auto"
        ? { mode: "auto" }
        : { mode: "manual", initialMiB: initial, maxMiB: max });
      if (write.current !== token) return;
      setDraft(null);
      setMessage("已保存内存设置，下次启动或正常重启时生效。");
      reload();
    } catch (error) {
      if (write.current === token) setSaveError(error);
    } finally {
      if (write.current === token) {
        write.current = null;
        setSaving(false);
      }
    }
  }

  return <section ref={section} className="memory-panel" aria-labelledby="instance-memory-title">
    <div className="memory-heading">
      <h2 id="instance-memory-title" className="section-title">实例内存</h2>
      {state.loadedAtMs != null && <time dateTime={new Date(state.loadedAtMs).toISOString()}>
        读取于 {new Date(state.loadedAtMs).toLocaleTimeString("zh-CN", { hour12: false })}
      </time>}
      <Button variant="ghost" onClick={refresh} disabled={saving || loading}><IconRefresh size={14} />
        {loading && memory ? "正在刷新…" : "刷新内存采样"}
      </Button>
    </div>
    {state.status === "error" && <>
      <ErrorState error={state.error} onRetry={refresh} compact />
      {draft && !revoked && <p>未保存的草稿仍保留在此页，重新读取后可继续编辑。</p>}
    </>}
    {!memory && loading && open && <Spinner label="正在读取内存设置" />}
    {memory && current && <>
      <Budget memory={memory} capacity={capacity} editing={!!draft} />
      {memory.editable && !revoked ? <form onSubmit={event => { event.preventDefault(); void save(); }}>
        <div className="memory-edit">
          <label className="field">
            <span className="field__label">模式</span>
            <select ref={mode} id="instance-memory-mode" className="field__input" value={current.mode} disabled={saving || loading}
              onChange={e => edit({ mode: e.target.value === "manual" ? "manual" : "auto" })}>
              <option value="auto">自动</option><option value="manual">手动</option>
            </select>
          </label>
          {current.mode === "manual" && <>
            <label className="field"><span className="field__label">初始 Java 堆（-Xms，MiB）</span>
              <input className="field__input" type="number" required min={memory.limits.minMiB} max={memory.limits.maxMiB}
                value={current.initial} disabled={saving || loading} onChange={e => edit({ initial: e.target.value })} />
            </label>
            <label className="field"><span className="field__label">最大 Java 堆（-Xmx，MiB）</span>
              <input className="field__input" type="number" required min={memory.limits.minMiB} max={memory.limits.maxMiB}
                value={current.max} disabled={saving || loading} onChange={e => edit({ max: e.target.value })} />
            </label>
          </>}
          {memory.recommendation && <Button disabled={saving || loading} onClick={() => {
            const heap = memory.recommendation!;
            edit({ mode: "manual", initial: String(heap.initialMiB), max: String(heap.maxMiB) });
            setMessage("已填入自动建议，保存后才会应用。");
          }}>填入自动建议</Button>}
        </div>
        <div className="memory-preview" data-preview={!!draft} role="status">
          {current.mode === "manual" && (!valid
            ? <p data-short="true">请输入 {memory.limits.minMiB} 至 {memory.limits.maxMiB} MiB 的整数，初始堆不能大于最大堆。</p>
            : draft && <DraftEstimate memory={memory} capacity={capacity} max={max} />)}
          {current.mode === "auto" && <>
            {draft && capacity && <DraftEstimate memory={memory} capacity={capacity} automatic
              max={memory.recommendation?.maxMiB ?? capacity.minimumHeapMiB} />}
            <p>启动时根据可用预算、核心和 Java 自动选择堆大小。</p>
          </>}
        </div>
        <div className="memory-actions">
          <p>{draft ? "草稿未保存。保存不会更改当前进程，启动时会重新检查预算。" : "设置在下次启动或正常重启时生效。"}</p>
          {draft && <Button variant="ghost" disabled={saving} onClick={() => {
            setDraft(null); setSaveError(null); setMessage("已取消修改。");
            mode.current?.focus();
          }}>取消修改</Button>}
          <Button type="submit" variant="primary" disabled={!draft || !valid || saving || loading}>
            {saving ? "保存中…" : "保存内存设置"}
          </Button>
        </div>
      </form> : <p>当前会话仅可查看内存设置。</p>}
    </>}
    {message && state.status === "success" && <p role="status" className="memory-feedback">{message}</p>}
    {!!saveError && <ErrorState error={saveError} compact />}
  </section>;
}
