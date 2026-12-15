import { useState, type KeyboardEvent, type PointerEvent } from "react";
import { Dialog } from "../../components/dialog";
import { Button } from "../../components/primitives";
import { rate } from "./transferLimit";
import { biggestCategoryLoss, changedLimit, largestDrop, speedDrop, traces, type SpeedSample } from "./speedSamples";
import "./speed-review.css";

type Format = (bytes: number) => string;

const clock = new Intl.DateTimeFormat("zh-CN", { hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" });

function ByCategory({ sample, format }: { sample: SpeedSample; format: Format }) {
  if (!sample.breakdown?.length) return null;
  return <ul className="speed-share" aria-label="各类任务在所选时刻的下载速度">
    {sample.breakdown.map(row => {
      const width = sample.speed > 0 ? Math.min(100, row.speed * 100 / sample.speed) : 0;
      const starting = row.starting === row.tasks;
      const stalled = row.stalled === row.tasks;
      const unavailable = row.starting + row.stalled === row.tasks;
      return <li key={row.name}>
        <span>{row.name} <small>· {row.tasks} 项</small></span>
        <span className="speed-share__level" aria-hidden="true"><span style={{ width: width + "%" }} /></span>
        <strong>{starting ? "测速中" : stalled ? "等待数据" : unavailable ? "暂无读数" : format(row.speed) + "/s"}</strong>
        {!starting && !stalled && (row.starting > 0 || row.stalled > 0) &&
          <small className="speed-share__pending">
            {[row.starting > 0 && row.starting + " 项测速中", row.stalled > 0 && row.stalled + " 项等待数据"].filter(Boolean).join(" · ")}
          </small>}
      </li>;
    })}
  </ul>;
}

function Chart({ samples, format }: { samples: SpeedSample[]; format: Format }) {
  const last = samples.length - 1;
  const [index, select] = useState(last);
  const current = samples[index]!;
  const firstAt = samples[0]!.at;
  const endAt = samples[last]!.at;
  const duration = endAt - firstAt;
  const peak = samples.reduce((max, s, i) => samples[max]!.speed > s.speed ? max : i, 0);
  const highest = samples[peak]!.speed;
  const points = samples.map(s => ({
    x: duration ? (s.at - firstAt) / duration * 100 : 50,
    y: highest ? 96 - s.speed / highest * 92 : 96,
  }));
  const segments = traces(samples, points, 96);
  const selected = points[index]!;
  const most = largestDrop(samples);
  const drop = speedDrop(samples, index);
  const previous = samples[index - 1];
  const previousFiles = previous?.files;
  const categoryLoss = drop && previous?.breakdown && current.breakdown
    ? biggestCategoryLoss(previous.breakdown, current.breakdown)
    : undefined;
  const less = drop > 0 ? "比上个采样点少 " + format(drop) + "/s" : "";
  const cap = current.capKiBps;
  const count = current.files;
  const policy = !cap ? "" : current.limitReason === "game" ? "开服限速" :
    current.limitReason === "daily" ? "时段限速" :
      ["idle", "normal", "disabled"].includes(current.limitReason ?? "") ? "普通限速" : "";
  const changes = samples.flatMap((s, i) => changedLimit(samples[i - 1], s.capKiBps) ? [i] : []);
  const nextChange = changes.find(i => i > index) ?? changes[0];
  const speed = format(current.speed) + "/s";
  const value = [clock.format(current.at), speed, count != null && count + " 个下载任务",
    cap != null && "总上限 " + rate(cap), policy, less].filter(Boolean).join("，");

  function point(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width) return;
    const x = 100 * (event.clientX - rect.left) / rect.width;
    select(points.reduce((best, p, i) => Math.abs(p.x - x) < Math.abs(points[best]!.x - x) ? i : best, 0));
  }

  function move(event: KeyboardEvent<HTMLDivElement>) {
    let to;
    switch (event.key) {
      case "ArrowUp": case "ArrowRight": to = index + 1; break;
      case "ArrowDown": case "ArrowLeft": to = index - 1; break;
      case "Home": to = 0; break;
      case "End": to = last; break;
      default: return;
    }
    event.preventDefault();
    select(Math.max(0, Math.min(to, last)));
  }

  return <div className="speed-review">
    <div className="speed-review__header">
      <div>
        <span>可见任务合计速度</span>
        <strong>{speed}</strong>
      </div>
      <div>
        <time>{clock.format(current.at)}</time>
        <small>第 {index + 1} / {samples.length} 个采样点</small>
      </div>
    </div>
    <div className="speed-review__chart" tabIndex={0} role="slider" aria-label="选择下载速度采样点"
      aria-valuemin={1} aria-valuemax={samples.length} aria-valuenow={index + 1} aria-valuetext={value}
      onKeyDown={move} onPointerDown={e => {
        if (!e.isPrimary || e.button !== 0) return;
        e.currentTarget.focus({ preventScroll: true });
        e.currentTarget.setPointerCapture?.(e.pointerId);
        point(e);
      }}
      onPointerMove={e => { if (e.currentTarget.hasPointerCapture?.(e.pointerId)) point(e); }}>
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <path d="M0 4 H100 M0 50 H100 M0 96 H100" fill="none" stroke="currentColor" strokeOpacity=".25"
          vectorEffect="non-scaling-stroke" strokeDasharray="3 5" />
        {segments.map(({ area, line, first }, i) => <g key={i}>
          {area ? <polygon fill="currentColor" fillOpacity=".1" points={area} />
            : <circle cx={first.x} cy={first.y} r="1" fill="currentColor" />}
          <polyline fill="none" stroke="currentColor" strokeWidth="2.5" vectorEffect="non-scaling-stroke"
            strokeLinejoin="round" points={line} />
        </g>)}
        {changes.map(i => <line key={i} x1={points[i]!.x} x2={points[i]!.x} y1="0" y2="100"
          stroke="var(--color-warning)" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />)}
        <line x1={selected.x} x2={selected.x} y1="0" y2="100" stroke="currentColor" vectorEffect="non-scaling-stroke" />
      </svg>
      <span style={{ left: selected.x + "%", top: selected.y + "%" }} />
    </div>
    <div className="speed-review__axis">
      <span>{clock.format(firstAt)}</span>
      <span>{duration > 0 ? (duration / 1000).toFixed(1) + " 秒" : "单点采样"}</span>
      <span>{clock.format(endAt)}</span>
    </div>
    <div className="speed-review__readout">
      {count != null && <span>下载中 <b>{count} 项</b></span>}
      {cap != null && <span>当时总上限 <b>{rate(cap)}</b>{policy && " · " + policy}</span>}
      {nextChange != null && <button type="button" className="speed-history-link"
        onClick={() => select(nextChange)}>定位上限变化（{changes.length}）</button>}
    </div>
    <ByCategory sample={current} format={format} />
    {most != null && <div className="speed-review__difference">
      {less && <span>{less}{previousFiles != null && count != null && previousFiles !== count &&
        <> · 任务 {previousFiles} → {count} 项</>}</span>}
      <button type="button" className="speed-history-link" onClick={() => select(most)}>定位最大降速</button>
      {categoryLoss && <small>{categoryLoss.name}{categoryLoss.left
        ? " 已无任务在下载，上一点为 " + format(categoryLoss.before) + "/s"
        : " 降速最多，从 " + format(categoryLoss.before) + "/s 降到 " + format(categoryLoss.after) + "/s"}。</small>}
    </div>}
    <div className="speed-review__steps">
      <Button disabled={index <= 0} onClick={() => select(index - 1)}>前一点</Button>
      <Button onClick={() => select(peak)}>峰值 {format(highest)}/s</Button>
      <Button disabled={index === last} onClick={() => select(index + 1)}>后一点</Button>
    </div>
    <p>点按、拖动或用方向键查看最近 30 秒内的采样。{changes.length > 0 && "竖虚线标出新上限的首个采样。"}
      {most != null && "最大降速按相邻两点的合计速度差计算，跳过测速中和上限切换。任务结束也会影响合计速度。"}</p>
  </div>;
}

export function SpeedReview({ samples, format, onRefresh, onClose }: {
  samples: SpeedSample[]; format: Format; onRefresh?: () => void; onClose: () => void;
}) {
  return <Dialog open title="回看下载速度" description="回看时曲线保持不动，后台下载继续。"
    onClose={onClose} footer={<>
      <Button disabled={!onRefresh} onClick={onRefresh}>查看最新采样</Button>
      <Button variant="primary" onClick={onClose}>关闭</Button>
    </>}>
    <Chart key={samples[samples.length - 1]!.at + "/" + samples.length} samples={samples} format={format} />
  </Dialog>;
}
