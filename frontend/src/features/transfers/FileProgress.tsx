import { useState } from "react";
import { intervalWrites, readSegments, writeSample } from "./fileSegments";
import { handoffBytes, reassignmentNote } from "./transferSummary";
import type { Transfer } from "./types";
import "./segments.css";

const labels = { complete: "已写满", active: "传输中", pending: "等待分配", paused: "已暂停" };

// Consume the existing immutable poll result only while details are open.
// A close, invalid snapshot or transition also drops the baseline.
function useWrites(item: Transfer, parts: ReturnType<typeof readSegments>, open: boolean) {
  type Window = { item: Transfer; sample: ReturnType<typeof writeSample>; change: ReturnType<typeof intervalWrites> };
  const [observed, setObserved] = useState<Window>();
  if (!open) {
    if (observed) setObserved(undefined);
    return;
  }
  if (observed?.item === item) return observed.change;
  const sample = writeSample(item, parts);
  const change = intervalWrites(observed?.sample, sample);
  setObserved({ item, sample, change });
  return change;
}

// This is a second pass over a completed range download. Do not derive
// integrity progress from transfer counters or carry it across poll snapshots.
export function diskVerification(item: Transfer) {
  const read = item.verification;
  if (item.state !== "verifying" || !read || item.pack || item.libraries || item.parallelProgress?.length ||
    item.total !== item.bytes || read.totalBytes !== item.total ||
    !Number.isSafeInteger(read.totalBytes) || read.totalBytes <= 0 ||
    !Number.isSafeInteger(read.checkedBytes) || read.checkedBytes < 0 || read.checkedBytes > read.totalBytes) return;
  return { checkedBytes: read.checkedBytes, totalBytes: read.totalBytes };
}

export function FileProgress({ item, label, total, size }: {
  item: Transfer;
  label: string;
  total: number;
  size: (bytes: number) => string;
}) {
  const parts = readSegments(item, total);
  const meter = <progress className={parts ? "sr-only" : undefined} aria-label={label}
    value={Math.min(total, item.bytes)} max={total} />;
  if (!parts) return meter;
  const percent = (n: number) => (n / total * 100) + "%";
  return <div className="file-parts">
    {meter}
    <svg width="100%" height="9" aria-hidden="true" focusable="false">
      {parts.map(p => <g key={p.start} data-state={p.state}>
        <rect x={percent(p.start)} width={percent(p.bytes)} height="100%" />
        {p.start > 0 && <line x1={percent(p.start)} x2={percent(p.start)} y2="100%" />}
      </g>)}
    </svg>
    <SegmentDetails key={item.id} item={item} parts={parts} size={size} />
  </div>;
}

function SegmentDetails({ item, parts, size }: {
  item: Transfer;
  parts: NonNullable<ReturnType<typeof readSegments>>;
  size: (bytes: number) => string;
}) {
  const [open, setOpen] = useState(false);
  const [onlyActive, setOnlyActive] = useState(false);
  const change = useWrites(item, parts, open);
  const canFilter = parts.length > 2 && item.state === "downloading";
  const filtered = canFilter && onlyActive;
  const note = reassignmentNote(item);
  const overlap = handoffBytes(item);
  const complete = parts.filter(p => p.state === "complete").length;
  function writeLabel(bytes: number, ms: number) {
    if (!bytes) return "本次无新增";
    const rate = bytes * 1000 / ms;
    return rate < 1 ? "不到 1 B/s" : size(Math.round(rate)) + "/s";
  }
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>分段详情 <span>已写满 {complete} / {parts.length}</span></summary>
    <div className="file-parts__tools">
      <span>{change ? "最近 " + (change.ms / 1000).toFixed(1) + " 秒内各段的平均写入速度" : "按文件位置编号"}</span>
      {canFilter && <label>
        <input type="checkbox" checked={onlyActive} onChange={e => setOnlyActive(e.target.checked)} />
        只看传输中
      </label>}
    </div>
    {filtered && !parts.some(p => p.active) && <p>当前没有正在传输的分段。</p>}
    <ol aria-label="按文件位置排列的分段">
      {parts.map((p, i) => filtered && !p.active ? null : <li key={p.start} data-state={p.state}>
        <span>第 {i + 1} 段</span>
        <span>{labels[p.state]}</span>
        <span>{Math.floor(p.bytes * 100 / p.size)}%</span>
        <span className="file-parts__bytes">
          {change && change.deltas[i] !== undefined && <small>
            {writeLabel(change.deltas[i], change.ms)}
          </small>}
          <span title={p.bytes + " / " + p.size + " B"}>{size(p.bytes)} / {size(p.size)}</span>
        </span>
      </li>)}
    </ol>
    {overlap && <p title={overlap + " B"}>本次交接累计多读 {size(overlap)}，只计入接收量，不增加写入进度。</p>}
    <p>{note ? <>本次任务{note}。分段数可能随之变化。</> : "空闲连接接手后，分段数可能变化。"}填色表示已经写入的部分，写满后还要校验文件。</p>
  </details>;
}
