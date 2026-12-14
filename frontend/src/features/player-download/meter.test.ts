import { describe, expect, it } from "vitest";
import { createMeter, duration, pending, percentage } from "./meter";

describe("standalone transfer readings", () => {
  it("counts fresh bytes only and waits for a stable window before estimating", () => {
    const sample = createMeter(20_000, 0);
    expect(sample(20_100, 2000, 90)).toEqual(pending);
    expect(sample(21_000, 2000, 1000)).toEqual({ bytesPerSecond: 1000, secondsLeft: null });
    expect(sample(22_000, 1001, 2000)).toEqual({ bytesPerSecond: 1000, secondsLeft: 2 });
    expect(sample(23_000, null, 3000)).toEqual({ bytesPerSecond: 1000, secondsLeft: null });
    expect(sample(24_000, 0, 4000).secondsLeft).toBeNull();
  });
  it("decays to zero when reads stop, without reporting a countdown", () => {
    const sample = createMeter(0, 0);
    expect(sample(0, 9000, 3000)).toEqual(pending);
    expect(sample(0, 9000, 5000)).toEqual({ bytesPerSecond: 0, secondsLeft: null });
    expect(sample(2000, 7000, 6000).bytesPerSecond).toBeGreaterThan(0);
    expect(sample(2000, 7000, 11000)).toEqual({ bytesPerSecond: 0, secondsLeft: null });
  });
  it("forgets stale samples, including background tab gaps and resets", () => {
    const sample = createMeter(0, 0);
    for (let i = 1; i <= 1000; i++) sample(50_000 + i, 500, 10 * i);
    expect(sample(51_100, 301, 11000)).toEqual({ bytesPerSecond: 100, secondsLeft: 4 });
    expect(sample(51_200, 201, 41000)).toEqual(pending);
    expect(sample(51_400, 1, 43000)).toEqual({ bytesPerSecond: 100, secondsLeft: 1 });
    expect(sample(7, 42, 44000)).toEqual(pending);
    expect(sample(15, 34, 43999)).toEqual(pending);
  });
  it("rounds transfer estimates without claiming that an incomplete file is done", () => {
    expect([28, 60, 121, 3600, 3601, 99999].map(duration))
      .toEqual(["28 秒", "1 分钟", "3 分钟", "1 小时", "1 小时 1 分", "一天以上"]);
    expect([0, 1, 98, 999, 1000].map(v => percentage(v, 1000))).toEqual(["0%", "<1%", "9%", "99%", "100%"]);
  });
});
