import type { PackProgress, Transfer } from "./types";

// One file may use several connections. The group, not the connection
// preference, tells us how many files are currently receiving data.
export function parallelCount(item: Transfer, group?: PackProgress) {
  const count = group?.parallelFiles;
  if (item.state !== "downloading" || item.phase === "pack-download" || !group ||
      !(count === 2 || count === 3 || count === 4) || item.connections !== count ||
      count > group.total - group.completed) return 0;
  return count;
}

export function progressRows(item: Transfer, group?: PackProgress) {
  const rows = item.parallelProgress;
  const count = parallelCount(item, group);
  if (!count || !group || !Array.isArray(rows) || rows.length !== count || item.segments) return null;
  const seen = new Set<number>();
  let received = 0;
  for (const row of rows) {
    if (!row || !Number.isSafeInteger(row.index) || row.index < 1 || row.index > group.total || seen.has(row.index) ||
        !Number.isSafeInteger(row.bytes) || !Number.isSafeInteger(row.total) || row.total < 1 ||
        row.bytes < 0 || row.bytes > row.total || !Number.isSafeInteger(row.attempt) || row.attempt < 1) return null;
    received += row.bytes;
    seen.add(row.index);
  }
  if (!Number.isSafeInteger(received) || received > group.receivedBytes - group.verifiedBytes ||
      rows[0]!.bytes !== item.bytes || rows[0]!.total !== item.total || rows[0]!.attempt !== item.attempt) return null;
  return rows;
}

export function ParallelFiles({ rows, libraries, size }: {
  rows: NonNullable<Transfer["parallelProgress"]>;
  libraries: boolean;
  size: (value: number) => string;
}) {
  const unit = libraries ? "依赖" : "文件";
  return <ul className="parallel-files" aria-label={"正在下载的" + unit}>
    {rows.map(({ index, total, bytes, attempt }) => {
      const name = unit + " " + index;
      const progress = Math.floor(bytes * 100 / total) + "%";
      const amount = size(bytes) + " / " + size(total);
      return <li key={index}>
        <div><span>{name}</span><b>{progress}</b></div>
        <progress aria-label={name + " 接收进度"} aria-valuetext={progress + " · " + amount} value={bytes} max={total} />
        <small>{amount}</small>
        {attempt > 1 && <small>第 {attempt} 次连接</small>}
      </li>;
    })}
  </ul>;
}
