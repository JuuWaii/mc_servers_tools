import { useSyncExternalStore } from "react";
import { IconDownload } from "../components/icons";
import { formatBytes } from "../components/primitives";
import { anticipate } from "./pages";
import { navigate } from "./router";

function count(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

function progressOf(value: unknown) {
  if (!value || typeof value !== "object") return;
  const { scope, receivedBytes, totalBytes } = value as Record<string, unknown>;
  const label = scope === "file" ? "当前文件" : scope === "pack" ? "整合包" : scope === "libraries" ? "启动依赖" : null;
  if (!label || !count(totalBytes) || !totalBytes || !count(receivedBytes) || receivedBytes > totalBytes) return;
  const percent = Math.floor(receivedBytes / totalBytes * 100);
  return { percent, label: `${label}已接收 ${percent}%` };
}

// The only retained data are the values the button actually displays.
// A missing aggregate speed is normal while any file is warming up.
export function downloadBadge(value: unknown) {
  if (!value || typeof value !== "object") return null;
  const { active, waiting, paused, processing, bytesPerSecond, progress } = value as Record<string, unknown>;
  if (!count(active) || !count(waiting) || !count(paused) || !count(processing)) return null;
  const total = active + waiting + paused + processing;
  if (!total || !count(total)) return null;
  const file = active === 1 ? progressOf(progress) : undefined;
  const detail = [
    active && `正在下载 ${active} 项`,
    file?.label,
    waiting && `排队 ${waiting} 项`,
    processing && `处理中 ${processing} 项`,
    paused && `已暂停 ${paused} 项`,
  ].filter(Boolean).join(" · ");
  const speed = active && count(bytesPerSecond) ? `${formatBytes(bytesPerSecond)}/s` : null;
  const caption = active ? speed ?? "速度采样中" : processing ? "处理中" : waiting ? "正在排队" : "已暂停";
  const note = speed ? detail + " · " + speed : detail;
  return { total, caption, note, percent: file?.percent, paused: paused === total };
}

export function createDownloadFeed() {
  let current: ReturnType<typeof downloadBadge> = null;
  const listeners = new Set<() => void>();
  return {
    read: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      document.addEventListener("visibilitychange", listener);
      return () => {
        listeners.delete(listener);
        document.removeEventListener("visibilitychange", listener);
      };
    },
    receive(value: unknown) {
      const next = downloadBadge(value);
      if (next?.note === current?.note) return;
      current = next;
      if (!document.hidden) listeners.forEach(listener => listener());
    },
  };
}

const idle = () => null;
const inactive = () => () => {};

export function DownloadButton({ feed, current }: { feed: ReturnType<typeof createDownloadFeed> | null; current: boolean }) {
  const show = !current && feed;
  const reading = useSyncExternalStore(show ? show.subscribe : inactive, show ? show.read : idle);
  const title = reading ? "下载中心 · " + reading.note : "下载中心";
  return <button type="button" className="transfer-trigger" {...anticipate("transfers")}
    aria-label="下载中心" title={title} aria-description={reading?.note}
    aria-current={current ? "page" : undefined} onClick={() => navigate({ kind: "transfers" })}>
    {reading ? <>
      <i className="transfer-activity" data-paused={reading.paused} aria-hidden="true">
        {reading.percent !== undefined && <svg className="transfer-ring" viewBox="0 0 30 30" fill="none" stroke="currentColor" strokeWidth={2}>
          <circle cx={15} cy={15} r={13} opacity={0.18} />
          <circle cx={15} cy={15} r={13} pathLength={100} strokeDasharray={`${reading.percent} 100`} />
        </svg>}
        <IconDownload size={15} />
        {(reading.total > 1 || reading.percent === undefined) &&
          <b>{reading.total > 99 ? "99+" : reading.total}</b>}
      </i>
      <span className="transfer-reading">下载中心
        {reading.percent !== undefined && <strong>{reading.percent}%</strong>}
        <small>{reading.caption}</small>
      </span>
    </> : <><IconDownload size={18} /><span>下载中心</span></>}
  </button>;
}
