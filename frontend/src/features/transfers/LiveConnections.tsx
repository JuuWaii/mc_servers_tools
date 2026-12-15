import { useId } from "react";
import { lastPiece } from "./fileSegments";
import { size } from "./transferSummary";
import type { Transfer } from "./types";
import "./live-connections.css";

// These counts belong to one backend snapshot. In particular, the global
// preference alone does not prove that a server accepted a range request.
export function connectionInfo(item: Transfer) {
  const live = item.liveParallelism;
  if (item.state !== "downloading" || !item.resumable || item.fallback || !live ||
      item.parallelProgress?.length || (item.pack?.parallelFiles ?? 0) > 1 ||
      (item.libraries?.parallelFiles ?? 0) > 1 ||
      ![1, 2, 4].includes(live.target) || !Number.isInteger(live.pending) ||
      live.pending < 0 || live.pending > 24 ||
      !Number.isInteger(item.connections) || item.connections < 1 || item.connections > 4) return;
  const { target, pending } = live;
  const draining = item.connections > target;
  const state = draining ? "正在降至 " + target + " 个，旧分段传完后收回连接"
    : !pending ? "没有待分配的分段"
    : item.connections < target ? "可用上限 " + target + " 个，待分配 " + pending + " 段"
    : "待分配 " + pending + " 段";
  return { target, draining, state };
}

export function LiveConnections({ item, adjust }: { item: Transfer; adjust?: () => void }) {
  const description = useId();
  if (item.state !== "downloading" || !(item.connections > 0)) return null;
  const info = adjust && connectionInfo(item);
  const piece = lastPiece(item);
  const tail = piece && "仅剩第 " + piece.number + " 段，还差 " + size(piece.remaining);
  if (!info) return <><span>{item.connections} 个连接</span>{tail && <span>{tail}</span>}</>;
  return <span className="live-connections">
    <button type="button" onClick={adjust} aria-describedby={description} title="前往下载设置，调整所有任务的连接上限">
      <span aria-hidden="true" className="live-connections__slots">
        {[1, 2, 3, 4].map(index => <i key={index} data-slot={index > item.connections ? "free"
          : index > info.target ? "draining" : "active"} />)}
      </span>
      <span>{item.connections} 个连接</span>
      <span className="sr-only">，调整全局下载连接</span>
    </button>
    <span id={description} data-draining={info.draining}>{tail ?? info.state}</span>
  </span>;
}
