import type { TransferList } from "./types";

export type SpeedSample = {
  at: number; speed: number; files?: number; capKiBps?: number; limitReason?: TransferList["limitReason"];
};

type Point = { x: number; y: number };
export function changedLimit(before: SpeedSample | undefined, capKiBps?: number) {
  return before?.capKiBps != null && capKiBps != null && before.capKiBps !== capKiBps;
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
