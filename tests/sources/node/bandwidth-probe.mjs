// For the fixed-cap loopback fixture, starting both files at zero. Observe
// actual grants, not server writes (which may already be in TCP buffers).
// No polling: a sleep or descheduled process can cross the sample deadline
// before monitorEventLoopDelay gets another turn. Include the final gap.
export function observeBudget(limiter, a, b) {
  const take = limiter.take.bind(limiter);
  let bytes = 0, grants = 0, pending = 0, waitingSince = 0, waited = 0;
  const bytesPerMs = limiter.limitKiBps * 1024 / 1000;
  const spill = { queued: 0, writing: 0, idle: 0 };
  let creditMs = 0, last = performance.now();
  let window, cpu, loop;
  function account(event) {
    const now = performance.now();
    const gap = now - last;
    creditMs += gap;
    const overflow = Math.max(0, creditMs - 75);
    if (overflow > 0) {
      // The previous grant may still be awaiting its write. Neither a
      // pending promise nor a write proves the cause of a callback gap.
      const unwritten = bytes - a.bytes - b.bytes;
      const state = pending ? 'queued' : unwritten > 0 ? 'writing' : 'idle';
      spill[state] += overflow;
      creditMs = 75;
      if (window && gap >= 75) {
        window.count++;
        window.lost += overflow;
        const usage = process.cpuUsage(cpu);
        const top = window.top;
        top.push({ fromMs: Math.round(last - window.start), toMs: Math.round(now - window.start),
          state, pending, unwritten, event, spillMs: Math.round(overflow),
          cpuMs: Math.round((usage.user + usage.system) / 1000),
          activeMs: Math.round(performance.eventLoopUtilization(loop).active) });
        top.sort((x, y) => y.spillMs - x.spillMs);
        if (top.length > 3) top.pop();
      }
    }
    last = now;
    if (window) {
      cpu = process.cpuUsage();
      loop = performance.eventLoopUtilization();
    }
  }
  for (const task of [a, b]) {
    const measure = task.measure.bind(task);
    // The public task.attempt may advance before backoff ends. Only the
    // progress callback confirms a new attempt actually reached the file.
    let attempt = 1;
    task.measure = (...args) => {
      account(args[2] > attempt ? 'retry-progress' : 'progress');
      attempt = args[2] ?? 1;
      return measure(...args);
    };
  }
  const record = n => {
    creditMs -= n / bytesPerMs;
    bytes += n;
    grants++;
    return n;
  };
  limiter.take = (...args) => {
    account('take');
    const n = take(...args);
    if (typeof n === 'number') return record(n);
    if (!pending++) waitingSince = performance.now();
    const done = event => {
      account(event);
      if (!--pending) waited += performance.now() - waitingSince;
    };
    return n.then(count => { done('grant'); return record(count); }, error => { done('reject'); throw error; });
  };
  return () => {
    account('sample');
    const sample = { bytes, grants, waited: waited + (pending ? performance.now() - waitingSince : 0),
      spill: { ...spill }, creditMs, at: last };
    if (window) {
      sample.gaps = { count: window.count, spillMs: Math.round(window.lost), top: window.top };
      window = undefined;
    } else {
      window = { start: last, count: 0, lost: 0, top: [] };
      cpu = process.cpuUsage();
      loop = performance.eventLoopUtilization();
    }
    return sample;
  };
}
