import type { Transfer, TransferList } from "./types";

const groups = ["Java", "服务端核心", "加载器", "整合包", "组件", "其他"] as const;
type Category = typeof groups[number];
export type SpeedGroup = {
  name: Category;
  tasks: number;
  speed: number;
  starting: number;
  stalled: number;
};

function category(kind: string): Category {
  switch (kind) {
    case "runtime.provision": case "runtime.library.install": return "Java";
    case "core.install": case "core.library.download": case "core.fabric.prepare": return "服务端核心";
    case "core.installer.install": case "core.installer.download": return "加载器";
    case "import.commit": return "整合包";
    case "components.install": case "components.upgrade": return "组件";
    default: return "其他";
  }
}

// Reuse the row's whole-task meter. Nothing identifying a task, file, instance
// or origin is part of a sample, and even a long queue yields at most six rows.
export function speedSummary(rows: readonly Transfer[], timing: (row: Transfer) => { speed: number; meter?: string | null }) {
  const byGroup = new Map<Category, SpeedGroup>();
  let speed = 0, downloading = 0, stalled = 0;
  for (const row of rows) {
    if (row.state !== "downloading") continue;
    const name = category(row.kind);
    const group = byGroup.get(name) ?? { name, tasks: 0, speed: 0, starting: 0, stalled: 0 };
    const rate = timing(row);
    const value = rate.speed;
    group.tasks++;
    downloading++;
    if (rate.meter === "stalled") {
      group.stalled++;
      stalled++;
    } else if (rate.meter === "starting" || !Number.isFinite(value) || value < 0) {
      group.starting++;
    } else {
      group.speed += value;
      speed += value;
    }
    byGroup.set(name, group);
  }
  const breakdown = groups.flatMap(name => byGroup.get(name) ?? []);
  return { speed, downloading, waitingForData: stalled > 0 && stalled === downloading, breakdown };
}

export type SpeedSample = {
  breakdown?: readonly SpeedGroup[];
  at: number; speed: number; files?: number; capKiBps?: number; limitReason?: TransferList["limitReason"];
};

type Point = { x: number; y: number };
export function changedLimit(before: SpeedSample | undefined, capKiBps?: number) {
  return before?.capKiBps != null && capKiBps != null && before.capKiBps !== capKiBps;
}

// A cap change starts a new trace. Never treat a missing or warming meter
// as a drop. The comparison is of visible totals, including changes in work.
export function speedDrop(samples: SpeedSample[], index: number) {
  const a = samples[index - 1], b = samples[index];
  if (!a || !b || b.at <= a.at || b.at - a.at > 2800 || changedLimit(a, b.capKiBps) ||
      a.breakdown?.some(row => row.starting) || b.breakdown?.some(row => row.starting)) return 0;
  return Math.max(0, a.speed - b.speed);
}

// Each group is a total, so a completed task may account for a decrease.
export function biggestCategoryLoss(previous: readonly SpeedGroup[], current: readonly SpeedGroup[]) {
  let answer;
  let max = 0;
  for (const row of previous) {
    const next = current.find(group => group.name === row.name);
    const after = next?.speed ?? 0;
    if (row.speed - after > max) {
      max = row.speed - after;
      answer = { name: row.name, before: row.speed, after, left: !next };
    }
  }
  return answer;
}

export function largestDrop(samples: SpeedSample[]) {
  let index: number | undefined;
  let loss = 0;
  for (let i = 1; i < samples.length; i++) {
    const delta = speedDrop(samples, i);
    if (delta > loss) { index = i; loss = delta; }
  }
  return index;
}

// The daemon resets its rolling speed meter on an effective limit change.
// Plot each side independently. Never fabricate a speed during recalibration.
export function traces(samples: SpeedSample[], points: Point[], floor: number) {
  const groups: Point[][] = [];
  points.forEach((p, i) => {
    if (!i || changedLimit(samples[i - 1], samples[i]?.capKiBps)) groups.push([]);
    groups[groups.length - 1]!.push(p);
  });
  return groups.map(group => {
    const first = group[0]!;
    const last = group[group.length - 1]!;
    const line = group.map(p => p.x.toFixed(3) + "," + p.y.toFixed(3)).join(" ");
    return { first, line, area: group.length > 1 ? first.x + "," + floor + " " + line + " " + last.x + "," + floor : null };
  });
}
