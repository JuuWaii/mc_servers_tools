import { useRef, useState, type ReactNode } from "react";
import { Dialog } from "../../components/dialog";
import { IconSearch } from "../../components/icons";
import { Button } from "../../components/primitives";
import { elapsed, handoffBytes, measured, reassignmentNote, resumedAt, size, transferContext, transferHint, transferTitle } from "./transferSummary";
import type { SavedTransfer, Transfer } from "./types";
import "./transfer-history.css";

const COMPACT_COUNT = 8;
export const results = { succeeded: "已完成", failed: "未完成", cancelled: "已取消" } as const;
const fallbacks = { range: "分段不可用", network: "网络不稳定", limit: "来源限流或繁忙" } as const;
const progressNote = "接收量只统计本次受管下载读到的文件数据，含重试时重复接收的部分。已有断点和本地复用的内容不计入。总耗时包括排队、暂停、校验和安装。";

// A resume offset may include bytes from this operation. Compare the two
// measured totals, never add an offset to traffic or extrapolate a saving.
function retryBytes({ receivedBytes, retryWrittenBytes }: Transfer) {
  return measured(receivedBytes) && measured(retryWrittenBytes) && retryWrittenBytes > 0 && retryWrittenBytes <= receivedBytes
    ? retryWrittenBytes : undefined;
}

function TransferComparison({ item }: { item: Transfer }) {
  const { kind, state, bytes, total, receivedBytes } = item;
  const recovered = retryBytes(item);
  const overlap = handoffBytes(item);
  const file = (kind === "core.library.download" || kind === "runtime.library.install") && state === "succeeded" &&
    !item.files && !item.pack && !item.libraries && measured(total) && total > 0 && bytes === total && measured(receivedBytes);
  if (!file && !recovered && !overlap) return null;
  const delta = file ? receivedBytes - total : 0;
  const difference = Math.abs(delta).toLocaleString("zh-CN") + " B";
  return <div className="transfer-comparison" role="note" aria-label="接收量说明">
    {file && <>
      <div>
        <strong>文件 {size(total)}</strong>
        <span>{delta === 0 ? "接收量与文件大小一致" : (delta > 0 ? "本次多接收 " : "本次少接收 ") + difference}</span>
      </div>
      {delta > 0 && <p>{overlap ? "文件已通过校验。" : "重试或分段交接可能读到重叠内容，文件已通过校验。"}</p>}
      {delta < 0 && <p>本次接收不含已有的本地数据。续传位置可能包含这次已写的内容，不能和接收量相加。</p>}
    </>}
    {overlap && <p>分段交接时，旧连接多读了 {overlap.toLocaleString("zh-CN")} B。这部分计入本次接收，不重复写入文件。</p>}
    {recovered && <p>短时重试从缓冲写入 {size(recovered)}，这部分已计入本次接收。</p>}
  </div>;
}

// Deliberately enumerate shareable values. Never copy an operation, free-form
// error, filename, instance, identifier or URL from a remote response.
function summary(item: Transfer) {
  const result = Object.hasOwn(results, item.state) ? results[item.state as keyof typeof results] : "未知状态";
  const { receivedBytes, elapsedMs, slowRestarts, fallback } = item;
  const resumed = resumedAt(item);
  const recovered = retryBytes(item);
  const overlap = handoffBytes(item);
  return [
    "方屿 · " + transferTitle(item) + " · " + result,
    measured(receivedBytes) && "本次接收 " + receivedBytes + " B",
    measured(elapsedMs) && "总耗时 " + elapsedMs + " ms",
    resumed && "最近一次续传时已有 " + resumed + " B",
    recovered && "重试时从缓冲写入 " + recovered + " B（已计入本次接收）",
    reassignmentNote(item),
    overlap && "分段交接时多读 " + overlap + " B（已计入本次接收）",
    item.manualRestarts === 1 && "手动重连 1 次",
    measured(slowRestarts) && slowRestarts > 0 && "慢速分段重连 " + slowRestarts + " 次",
    fallback && Object.hasOwn(fallbacks, fallback) && "改用单连接 · " + fallbacks[fallback],
  ].filter(Boolean).join("\n");
}

function ReceiptDialog({ item, close }: { item: Transfer; close: () => void }) {
  const [state, setState] = useState<"ready" | "copying" | "copied" | "manual">("ready");
  const box = useRef<HTMLTextAreaElement>(null);
  const report = summary(item);

  async function copy() {
    setState("copying");
    try {
      await navigator.clipboard.writeText(report);
      setState("copied");
    } catch {
      setState("manual");
      box.current?.select();
    }
  }

  return <Dialog open onClose={close} title="下载统计" description={progressNote}
    footer={<>
      <Button onClick={close}>关闭</Button>
      <Button variant="primary" disabled={state === "copying"} onClick={() => void copy()}>复制统计</Button>
    </>}>
    <TransferComparison item={item} />
    <textarea ref={box} className="transfer-report mono" aria-label="可复制的统计内容" readOnly
      rows={Math.max(4, report.split("\n").length)} value={report} />
    <p className="transfer-report-note" role="status">
      {state === "copied" ? "已复制上方内容。" : state === "manual" ? "请选中上方内容手动复制。" :
        "只复制上方内容，不含服务器名称、文件名、地址或任务编号。"}
    </p>
  </Dialog>;
}

export function TransferReceipt({ item }: { item: Transfer }) {
  const [open, setOpen] = useState(false);
  const { receivedBytes, elapsedMs } = item;
  if (!measured(receivedBytes) && !measured(elapsedMs)) return null;
  return <div className="transfer-receipt">
    {measured(receivedBytes) && <span title={receivedBytes + " B"}>本次接收 <b>{size(receivedBytes)}</b></span>}
    {measured(elapsedMs) && <span title={elapsedMs + " ms"}>总耗时 <b>{elapsed(elapsedMs)}</b></span>}
    <button type="button" className="transfer-inspect" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      查看统计
    </button>
    {open && <ReceiptDialog item={item} close={() => setOpen(false)} />}
  </div>;
}

function total(items: Pick<Transfer, "receivedBytes">[]) {
  // Never infer traffic from file offsets or pack progress. Servers may
  // report only elapsed time or have no measurements at all.
  let count = 0;
  let bytes = 0;
  for (const item of items) {
    if (measured(item.receivedBytes)) {
      count++;
      bytes += item.receivedBytes;
    }
  }
  return count && measured(bytes) ? { count, bytes } : null;
}

export function TransferHistory<T extends Transfer | SavedTransfer>({ history, renderRow, saved = false }: {
  history: T[];
  renderRow: (item: T) => ReactNode;
  saved?: boolean;
}) {
  const title = saved ? "已保存的下载" : "最近结束";
  const [query, setQuery] = useState("");
  const [state, setState] = useState("");
  const [expanded, setExpanded] = useState(false);
  const needle = query.trim().toLowerCase();
  const items = history.filter(item => (!state || state === item.state) &&
    (!needle || [transferContext(item), item.label, transferTitle(item), transferHint(item, saved)]
      .some(value => value?.toLowerCase().includes(needle))));
  const first = expanded ? items : items.slice(0, COMPACT_COUNT);
  const known = total(items);
  const filtering = Boolean(state || query);

  return <section className="transfer-history" aria-label={title}>
    <div className="transfer-history__bar">
      <h2>{title} <span>{filtering ? items.length + " / " : ""}{history.length}</span></h2>
      {((saved && history.length > 0) || history.length > 4 || filtering) && <div className="transfer-history__filters">
        <label>
          <IconSearch size={15} />
          <input type="search" aria-label="搜索下载记录" placeholder={saved ? "实例、版本或任务尾号" : "实例、文件或任务"} maxLength={128}
            value={query} onChange={e => { setQuery(e.currentTarget.value); setExpanded(false); }} />
        </label>
        <select aria-label="下载结果" value={state} onChange={e => { setState(e.currentTarget.value); setExpanded(false); }}>
          <option value="">全部结果</option>
          {Object.entries(results).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
        </select>
        {filtering && <Button variant="ghost" onClick={() => { setQuery(""); setState(""); setExpanded(false); }}>清除筛选</Button>}
      </div>}
    </div>
    <div className="transfer-history__note" role="status">
      {!items.length ? "没有符合条件的记录。" : <>
        {known && <span title={known.bytes + " B"}>{known.count} 项共接收 <b>{size(known.bytes)}</b>
          {known.count < items.length && "，另有 " + (items.length - known.count) + " 项无统计"}</span>}
        {items.length > COMPACT_COUNT && <span>显示 {first.length} / {items.length} 项</span>}
      </>}
    </div>
    {first.map(renderRow)}
    {items.length > COMPACT_COUNT && <Button variant="ghost" onClick={() => setExpanded(!expanded)}>
      {expanded ? "收起记录" : "显示全部 " + items.length + " 项"}
    </Button>}
  </section>;
}
