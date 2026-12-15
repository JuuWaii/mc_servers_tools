import { useEffect, useRef, useState } from "react";
import { SpeedReview } from "./SpeedReview";
import { changedLimit, traces, type SpeedSample } from "./speedSamples";

const span = 30_000;

// Reuse the page's normal snapshots. Keep a bounded series in this view only.
// A new download after idle, a missing observation or a clock jump starts a
// new timeline. A paused/finished transfer leaves the last graph available.
export function SpeedTrend({ at, speed, format, running = true, files, capKiBps, limitReason, breakdown }: {
  at: number; speed: number | null; format: (bytes: number) => string;
  breakdown?: SpeedSample["breakdown"];
  running?: boolean; files?: number; capKiBps?: number; limitReason?: SpeedSample["limitReason"];
}) {
  const [samples, setSamples] = useState<SpeedSample[]>([]);
  const [review, setReview] = useState<SpeedSample[]>();
  const continuous = useRef(false);
  useEffect(() => {
    const restart = !continuous.current;
    continuous.current = running;
    if (!running) return;
    setSamples(history => {
      if (!Number.isFinite(at)) return [];
      const last = history[history.length - 1];
      const delay = last ? at - last.at : 0;
      // A changed global cap resets the daemon's speed meter for a few reads.
      // Keep the previous trace briefly, without adding a zero or extending it.
      const changing = !restart && changedLimit(last, capKiBps) && delay >= 0 && delay <= 5000;
      if (speed == null) return changing ? history : [];
      if (!Number.isFinite(speed) || speed < 0) return [];
      const sample = { at, speed, files, capKiBps, limitReason, breakdown };
      if (restart || !last || delay < 0 || (!changing && delay > 2800)) return [sample];
      const visible = history.filter(point => point.at >= at - span && point.at < at);
      if (!changing && delay > 0 && delay < 400) visible.pop();
      return [...visible.slice(-75), sample];
    });
  }, [at, speed, running, files, capKiBps, limitReason, breakdown]);

  const view = review && <SpeedReview samples={review} format={format} onClose={() => setReview(undefined)}
    onRefresh={running && samples.length && samples !== review ? () => setReview(samples) : undefined} />;
  if (!running) return <>
    {samples.length > 0 && <button type="button" className="speed-history-link" onClick={() => setReview(samples)}>
      回看上次速度
    </button>}
    {view}
  </>;

  const peak = Math.max(0, ...samples.map(sample => sample.speed));
  const newest = samples[samples.length - 1]?.at ?? at;
  const points = samples.map(s => ({
    x: Math.round((1 - (newest - s.at) / span) * 2960) / 10 + 2,
    y: 34 - Math.round(305 * s.speed / Math.max(peak, 1)) / 10,
  }));
  const end = points[points.length - 1];
  const segments = traces(samples, points, 34);
  const label = peak > 0 ? "峰值 " + format(peak) + "/s" : speed === 0 ? "暂无写入" : "等待采样";
  return <>
    <div className="transfer-trend">
      <div className="transfer-trend__info">
        <button type="button" className="speed-history-link" disabled={!samples.length}
          onClick={() => setReview(samples)}>回看 30 秒</button>
        <span>{label}</span>
      </div>
      <svg role="img" aria-label={"可见下载最近 30 秒的速度，" + label}
        viewBox="0 0 300 38" preserveAspectRatio="none">
        <path d="M2 34 H298 M2 18.5 H298 M2 3 H298" fill="none" stroke="currentColor" strokeOpacity=".18"
          vectorEffect="non-scaling-stroke" strokeDasharray="2 4" />
        {segments.map(({ area, line, first }, i) => <g key={i}>
          {area ? <polygon fill="currentColor" fillOpacity=".13" points={area} />
            : <circle cx={first.x} cy={first.y} fill="currentColor" r="2" />}
          <polyline fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke"
            strokeLinejoin="round" strokeLinecap="round" points={line} />
        </g>)}
        {end && <circle cx={end.x} cy={end.y} fill="currentColor" r="2" />}
      </svg>
    </div>
    {view}
  </>;
}
