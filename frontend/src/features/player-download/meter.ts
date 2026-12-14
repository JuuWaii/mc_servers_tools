// Use only bytes delivered on this run. A jump in the saved offset or a
// discarded file affects completion, but is not a burst of network traffic.
const windowMs = 5000;
const stepMs = 250;
type Sample = { at: number; bytes: number };
export interface Reading {
  bytesPerSecond: number | null;
  secondsLeft: number | null;
}
export const pending: Reading = { bytesPerSecond: null, secondsLeft: null };

export function createMeter(initial: number, start = performance.now()) {
  let samples: Sample[] = [{ at: start, bytes: initial }];
  let last = samples[0]!;
  let lastChange = start;
  return (bytes: number, remaining: number | null, now = performance.now()): Reading => {
    // A suspended tab can miss several timer turns. Never extrapolate an
    // old speed across the gap or count data received before a resume.
    if (now < last.at || now - last.at > windowMs || bytes < last.bytes) {
      samples = [last = { at: now, bytes }];
      lastChange = now;
      return pending;
    }
    if (last.bytes !== bytes) lastChange = now;
    last = { at: now, bytes };
    if (now - samples[samples.length - 1]!.at >= stepMs) samples.push(last);
    while (samples.length > 1 && now - samples[1]!.at >= windowMs) samples.shift();
    const from = samples[0]!;
    const elapsed = now - from.at;
    if (now - lastChange >= windowMs) return { bytesPerSecond: 0, secondsLeft: null };
    if (elapsed < 1000 || bytes === from.bytes) return pending;
    const speed = (bytes - from.bytes) * 1000 / elapsed;
    const secondsLeft = elapsed >= 2000 && remaining !== null && remaining > 0
      ? Math.ceil(remaining / speed) : null;
    return { bytesPerSecond: Math.max(1, Math.round(speed)), secondsLeft };
  };
}

export function duration(seconds: number) {
  if (seconds < 60) return seconds + " 秒";
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return minutes + " 分钟";
  if (minutes >= 24 * 60) return "一天以上";
  return Math.floor(minutes / 60) + " 小时" + (minutes % 60 ? " " + minutes % 60 + " 分" : "");
}

export function percentage(bytes: number, total: number) {
  if (bytes <= 0 || !total) return "0%";
  if (bytes >= total) return "100%";
  return bytes * 100 < total ? "<1%" : Math.floor(bytes * 100 / total) + "%";
}
