import type { MemoryPreview, MemoryPreviewItem } from "../../api/types";
import { IconAlert, IconCheck, IconChevronRight } from "../../components/icons";
import { mib } from "./memory-preview";

export function IconArrow({ direction }: { direction: "left" | "up" | "down" }) {
  const rotation = direction === "up" ? 0 : direction === "down" ? 180 : -90;
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path transform={"rotate(" + rotation + " 8 8)"} d="M3.5 7.5 8 3l4.5 4.5M8 3v10" />
  </svg>;
}

const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

export function MemoryBudget({ data, balanced, change, names, locate }: {
  data: MemoryPreview;
  balanced: boolean;
  change: (value: boolean) => void;
  names: string[];
  locate: (index: number) => void;
}) {
  const { budget, balanced: plan, items } = data;
  const skipped = items.length - plan.count;
  const admitted = items.filter(item => item.status === "fits");
  const blocked = plan.count - admitted.length;
  const remaining = balanced ? plan.remainingMiB : data.remainingMiB;
  const used = remaining === null ? 0 : budget.budgetMiB - remaining;
  const fit = balanced ? plan.items.length : admitted.length;
  const warning = !!plan.count && (balanced ? plan.shortfallMiB > 0 : blocked > 0);
  const title = !plan.count ? "没有可估算的实例" : balanced && plan.shortfallMiB
    ? "最低配置还差 " + mib(plan.shortfallMiB)
    : balanced ? "可为 " + fit + " 台分配内存" : fit + " 台符合当前预算" + (blocked ? "，" + blocked + " 台不足" : "");
  const short = balanced ? -1 : items.findIndex(it => it.status === "insufficient-memory");
  const first = short >= 0 ? short : items.findIndex(it => it.status === "java-binding" || it.status === "not-stopped");
  const problem = items[first];
  return <section className="mp-budget" aria-label="预演结果">
    <div className="mp-row">
      <div className="mp-modes" role="group" aria-label="比较分配方式">
        {([false, true] as const).map(value => <button type="button" key={String(value)} aria-pressed={balanced === value}
          onClick={() => change(value)}>{value ? "均衡建议" : "当前设置"}</button>)}
      </div>
      <small>采样于 {clock.format(data.sampledAtMs)}</small>
    </div>
    <div role="status">
      <h3 data-warning={warning}>{title}</h3>
      {plan.count > 0 && remaining !== null && <>
        <div className="mp-row">
          <span>{balanced ? "建议使用" : "预计使用"} <b>{mib(used)}</b></span>
          <span>剩余 <b>{mib(remaining)}</b></span>
        </div>
        <div className="mp-bar" aria-hidden="true">
          <span style={{ width: (budget.budgetMiB > 0 ? 100 * used / budget.budgetMiB : 0) + "%" }} />
        </div>
      </>}
      <p>本次可分配 <b>{mib(budget.budgetMiB)}</b>{plan.count > 0 && balanced && <> · 自动最低合计 {mib(plan.minimumRequiredMiB)}</>}</p>
      {skipped > 0 && <p>{skipped} 台未参与计算，请检查 Java 绑定或运行状态。</p>}
    </div>
    {problem && <button type="button" className="mp-jump" onClick={() => locate(first)}>
      <IconAlert size={15} />
      <span><b>{names[first]}</b> · {problem.status === "java-binding" ? "需绑定 Java" :
        problem.status === "not-stopped" ? "状态已变化" : "还差 " + mib(problem.shortfallMiB!)}</span>
      <IconArrow direction="down" />
    </button>}
    <details>
      <summary>预算怎么算？</summary>
      <p>系统预留 {mib(budget.systemReserveMiB)}，其他实例已预留 {mib(budget.otherCommittedMiB)}。本次可分配量已考虑这些预留及主机当前的可用内存。</p>
      <p>每台的预计占用是最大堆加上堆外预留。这里不预测游戏中的实时用量。</p>
    </details>
    {balanced && plan.count > 0 ? <p>{plan.shortfallMiB > 0 ? "按自动最低配置仍然不足。可减少选择或释放内存后再试。"
      : "先保证每台的自动最低配置，再按顺序分配余量。建议值供手动设置参考，不会替你修改。"}</p>
      : blocked > 0 && <p>预演会跳过内存不足的实例。可以调整顺序，或查看均衡建议。</p>}
  </section>;
}

export function MemoryLine({ row, balanced, suggestion, open }: {
  row: MemoryPreviewItem;
  balanced: boolean;
  suggestion?: MemoryPreview["balanced"]["items"][number];
  open: () => void;
}) {
  const skipped = row.status === "java-binding" || row.status === "not-stopped";
  const values = balanced ? suggestion : skipped ? undefined : row;
  const insufficient = !balanced && row.status === "insufficient-memory";
  const title = row.status === "java-binding" ? "需绑定 Java"
    : row.status === "not-stopped" ? "状态已变化，请刷新"
    : balanced ? (suggestion ? "手动建议" : "最低需要 " + mib(row.minimumRequiredMiB!))
    : insufficient ? "还差 " + mib(row.shortfallMiB!) : "符合预算";
  return <div className="mp-details">
    <div className="mp-row">
      <span className="mp-chip" data-attention={insufficient || !values}>
        {insufficient || !values ? <IconAlert size={14} /> : <IconCheck size={14} />}{title}
      </span>
      {row.status !== "not-stopped" && <button type="button" className="mp-link" onClick={open}>
        {row.status === "java-binding" ? "绑定 Java" : "内存设置"} <IconChevronRight size={13} />
      </button>}
    </div>
    {values && <dl>
      <div><dt>{balanced ? "建议初始堆" : "初始堆"}</dt><dd>{mib(values.initialMiB!)}</dd></div>
      <div><dt>{balanced ? "建议最大堆" : "最大堆"}</dt><dd>{mib(values.maxMiB!)}</dd></div>
      <div><dt>堆外预留</dt><dd>{mib(values.nativeMiB!)}</dd></div>
      <div><dt>预计占用</dt><dd>{mib(values.requestedMiB!)}</dd></div>
    </dl>}
    {!balanced && !skipped && <p>{row.mode === "auto" ? insufficient ? "自动最低档" : "自动" : "手动"}
      {" · "}轮到时可用 {mib(row.budgetMiB)}{insufficient ? " · 本台跳过" : " · 分配后剩余 " + mib(row.remainingMiB)}</p>}
  </div>;
}
