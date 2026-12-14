import type { Transfer } from "./types";
import "./segments.css";

// A poll may straddle a retry, a fallback to a plain request or a worker
// handoff. In those cases keep the reliable, accessible file meter.
function readSegments(item: Transfer, total: number) {
  const parts = item.segments;
  if (!item.resumable || item.fallback || !["downloading", "paused"].includes(item.state) ||
      !Number.isSafeInteger(total) || total <= 0 || !Number.isSafeInteger(item.bytes) ||
      !Number.isSafeInteger(item.connections) || item.connections < 0 || item.connections > 4 ||
      !Array.isArray(parts) || parts.length < 2 || parts.length > 24) return;
  let active = 0, bytes = 0, cursor = 0;
  const entries = [];
  for (const part of parts) {
    if (!part || !Number.isSafeInteger(part.size) || !Number.isSafeInteger(part.bytes) ||
        part.size <= 0 || part.bytes < 0 || part.bytes > part.size || typeof part.active !== "boolean") return;
    const full = part.bytes === part.size;
    if (part.active && (full || item.state !== "downloading" || ++active > item.connections)) return;
    const state = full ? "complete" : item.state === "paused" ? "paused" : part.active ? "active" : "pending";
    entries.push({ ...part, start: cursor, state } as const);
    cursor += part.size;
    bytes += part.bytes;
  }
  if (cursor === total && bytes === item.bytes) return entries;
}

const labels = { complete: "已写满", active: "传输中", pending: "等待分配", paused: "已暂停" };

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
  const complete = parts.filter(p => p.state === "complete").length;
  return <div className="file-parts">
    {meter}
    <svg width="100%" height="9" aria-hidden="true" focusable="false">
      {parts.map(p => <g key={p.start} data-state={p.state}>
        <rect x={percent(p.start)} width={percent(p.bytes)} height="100%" />
        {p.start > 0 && <line x1={percent(p.start)} x2={percent(p.start)} y2="100%" />}
      </g>)}
    </svg>
    <details>
      <summary>分段详情 <span>已写满 {complete} / {parts.length}</span></summary>
      <ol aria-label="按文件位置排列的分段">
        {parts.map((p, i) => <li key={p.start} data-state={p.state}>
          <span>第 {i + 1} 段</span>
          <span>{labels[p.state]}</span>
          <span>{Math.floor(p.bytes * 100 / p.size)}%</span>
          <span title={p.bytes + " / " + p.size + " B"}>{size(p.bytes)} / {size(p.size)}</span>
        </li>)}
      </ol>
      <p>每段宽度对应文件大小，填色表示已写入的部分。空闲连接可接手剩余部分，分段数可能变化。写满后还要校验文件。</p>
    </details>
  </div>;
}
