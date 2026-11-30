import { useState } from "react";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, InstanceMemory } from "../../api/types";
import { useAsync } from "../../app/hooks";
import { Button, ErrorState, Spinner } from "../../components/primitives";

type Draft = { mode: "auto" | "manual"; initial: string; max: string };

function heapText(heap: { initialMiB: number | null; maxMiB: number | null } | null) {
  if (heap?.initialMiB == null || heap.maxMiB == null) return "暂无记录";
  return `初始 ${heap.initialMiB} MiB / 最大 ${heap.maxMiB} MiB`;
}

function savedDraft(memory: InstanceMemory): Draft {
  const heap = memory.setting.mode === "manual" ? memory.setting : memory.recommendation;
  return { mode: memory.setting.mode, initial: String(heap?.initialMiB ?? ""), max: String(heap?.maxMiB ?? "") };
}

export function InstanceMemoryPanel({ api, instance }: { api: ApiClient; instance: InstanceDetail }) {
  const [state, reload] = useAsync(() => api.getInstanceMemory(instance.id),
    [api, instance.id, instance.core, instance.javaBinding?.runtimeId, instance.state, instance.isolation?.pid]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<unknown>(null);
  const memory = state.data;
  const current = draft ?? (memory && savedDraft(memory));
  const initial = Number(current?.initial);
  const max = Number(current?.max);
  const valid = memory && (current?.mode === "auto" || (
    Number.isInteger(initial) && Number.isInteger(max) &&
    initial >= memory.limits.minMiB && max <= memory.limits.maxMiB && max >= initial
  ));

  function edit(change: Partial<Draft>) {
    if (!current) return;
    setDraft({ ...current, ...change });
    setSaved(false);
    setSaveError(null);
  }

  async function save() {
    if (!valid || !current) return;
    setSaving(true);
    setSaveError(null);
    try {
      await api.updateInstanceMemory(instance.id, current.mode === "auto"
        ? { mode: "auto" }
        : { mode: "manual", initialMiB: initial, maxMiB: max });
      setDraft(null);
      setSaved(true);
      reload();
    } catch (error) {
      setSaveError(error);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby="instance-memory-title">
      <h2 id="instance-memory-title" className="section-title">实例内存</h2>
      {!memory && state.status === "loading" ? <Spinner label="正在读取内存设置" /> : null}
      {state.status === "error" ? <ErrorState error={state.error} onRetry={reload} /> : null}
      {memory && current ? <>
        <dl className="facts-grid">
          <div className="fact"><dt>自动建议</dt><dd>{memory.recommendation ? heapText(memory.recommendation) : "暂无建议"}</dd></div>
          <div className="fact"><dt>下次启动的 Java 堆</dt><dd>{memory.next ? heapText(memory.next) : "未就绪"}</dd></div>
          <div className="fact"><dt>当前进程的 Java 堆</dt><dd>{memory.running ? heapText(memory.running) : "未运行"}</dd></div>
          <div className="fact"><dt>当前进程的 RSS 实测</dt><dd>{memory.running?.rssBytes == null
            ? "暂无采样"
            : `${Math.round(memory.running.rssBytes / (1024 * 1024))} MiB`}</dd></div>
          <div className="fact"><dt>当前可分配预算</dt><dd>{memory.budget.budgetMiB} MiB（含 JVM 非堆预留）</dd></div>
        </dl>
        <p className="section-hint">RSS 是操作系统采样的进程驻留内存，包含堆与非堆内存。自动建议会随宿主内存、其他实例、核心和 Java 绑定变化。</p>
        {memory.blocked === "java-binding" ? <p>绑定 Java 后可计算下次启动的内存。</p> : null}
        {memory.blocked === "insufficient-memory" ? <p role="status">当前内存预算不足以启动此配置。</p> : null}
        {memory.editable ? (
          <form className="form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
            <div className="field">
              <label className="field__label" htmlFor="instance-memory-mode">模式</label>
              <select id="instance-memory-mode" className="field__input" value={current.mode} disabled={saving} onChange={(event) => edit({ mode: event.target.value === "manual" ? "manual" : "auto" })}>
                <option value="auto">自动</option>
                <option value="manual">手动</option>
              </select>
            </div>
            {current.mode === "manual" ? <>
              <label className="field"><span className="field__label">初始 Java 堆（-Xms，MiB）</span>
                <input className="field__input" type="number" required min={memory.limits.minMiB} max={memory.limits.maxMiB} value={current.initial}
                  disabled={saving} onChange={(event) => edit({ initial: event.target.value })} />
              </label>
              <label className="field"><span className="field__label">最大 Java 堆（-Xmx，MiB）</span>
                <input className="field__input" type="number" required min={memory.limits.minMiB} max={memory.limits.maxMiB} value={current.max}
                  disabled={saving} onChange={(event) => edit({ max: event.target.value })} />
              </label>
            </> : null}
            <p className="section-hint">保存后在下次启动或正常重启时生效。</p>
            <div className="toolbar">
              <Button type="button" variant="ghost" onClick={reload} disabled={saving || state.status === "loading"}>刷新内存采样</Button>
              <Button type="submit" disabled={!draft || !valid || saving || state.status === "loading"}>保存内存设置</Button>
            </div>
          </form>
        ) : <>
          <p>已保存模式 · {memory.setting.mode === "auto" ? "自动" : "手动"}</p>
          <Button variant="ghost" onClick={reload} disabled={state.status === "loading"}>刷新内存采样</Button>
        </>}
        {saved ? <p role="status">已保存内存设置。</p> : null}
        {saveError ? <ErrorState error={saveError} /> : null}
      </> : null}
    </section>
  );
}
