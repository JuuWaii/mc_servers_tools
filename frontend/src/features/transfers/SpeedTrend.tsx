import { useEffect, useState } from "react";

type Sample = { at: number; speed: number };
const span = 30_000;

// Use the snapshots already requested by this page. Keep no cross-page or
// cross-session history and don't draw over missing observations.
export function SpeedTrend({ at, speed, format }: {
  at: number; speed: number | null; format: (bytes: number) => string;
}) {
  const [samples, setSamples] = useState<Sample[]>([]);
  useEffect(() => {
    setSamples(history => {
      if (speed == null || !Number.isFinite(speed) || speed < 0) return [];
      const last = history[history.length - 1];
      if (!last || at < last.at || at - last.at > 2800) return [{ at, speed }];
      const visible = history.filter(point => point.at >= at - span && point.at < at);
      if (at !== last.at && at - last.at < 400) visible.pop();
      return [...visible.slice(-75), { at, speed }];
    });
  }, [at, speed]);

  const peak = Math.max(0, ...samples.map(sample => sample.speed));
  const newest = samples[samples.length - 1]?.at ?? at;
  const points = samples.map(s => ({
    x: Math.round((1 - (newest - s.at) / span) * 2960) / 10 + 2,
    y: 34 - Math.round(305 * s.speed / Math.max(peak, 1)) / 10,
  }));
  const start = points[0];
  const end = points[points.length - 1];
  const trace = points.map(p => p.x + "," + p.y).join(" ");
  const label = peak > 0 ? "峰值 " + format(peak) + "/s" : speed === 0 ? "暂无写入" : "等待采样";
  return <div className="transfer-trend" role="img" aria-label={"可见下载最近 30 秒的速度，" + label}>
    <div className="transfer-trend__info"><span>最近 30 秒</span><span>{label}</span></div>
    <svg aria-hidden="true" viewBox="0 0 300 38" preserveAspectRatio="none">
      <path d="M2 34 H298 M2 18.5 H298 M2 3 H298" fill="none" stroke="currentColor" strokeOpacity=".18"
        vectorEffect="non-scaling-stroke" strokeDasharray="2 4" />
      {start && end && <>
        <polygon fill="currentColor" fillOpacity=".13" points={start.x + ",34 " + trace + " " + end.x + ",34"} />
        <polyline fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke"
          strokeLinejoin="round" strokeLinecap="round" points={trace} />
        <circle cx={end.x} cy={end.y} fill="currentColor" r="2" />
      </>}
    </svg>
  </div>;
}
