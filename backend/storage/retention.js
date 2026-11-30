// 保留策略：按数量/年龄/总逻辑大小评估，确定性、纯函数（便于测试与预览）。
// 保护规则：最新快照、pre_restore 保底快照、显式 protectIds 永不自动删。
export const DEFAULT_RETENTION = Object.freeze({
  keepLast: 24,
  maxAgeMs: null,
  maxTotalBytes: null,
  keepPreRestore: true,
  protectIds: [],
});

export function normalizeRetention(policy = {}) {
  const merged = { ...DEFAULT_RETENTION, ...policy };
  const intOr = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : fallback;
  };
  const optOr = (value) => (value == null ? null : intOr(value, null));
  return {
    keepLast: intOr(merged.keepLast, DEFAULT_RETENTION.keepLast),
    maxAgeMs: optOr(merged.maxAgeMs),
    maxTotalBytes: optOr(merged.maxTotalBytes),
    keepPreRestore: Boolean(merged.keepPreRestore),
    protectIds: Array.isArray(merged.protectIds) ? merged.protectIds.filter((x) => typeof x === 'string') : [],
  };
}

/**
 * @param {Array<{id:string, createdAtMs:number, totalBytes?:number, kind?:string, state?:string, worldId?:string}>} snapshots
 * @param {ReturnType<typeof normalizeRetention>|object} policy
 * @param {{now?: number}} [opts]
 * @returns {{keep: Array, delete: Array<{snapshot: object, reason: string}>}}
 */
export function evaluateRetention(snapshots, policy = {}, { now = Date.now() } = {}) {
  const p = normalizeRetention(policy);
  const eligible = snapshots.filter((s) => s.state === 'ready' || s.state === undefined);
  const sorted = [...eligible].sort((a, b) => b.createdAtMs - a.createdAtMs || (b.id < a.id ? -1 : 1));
  const keep = new Map();
  const del = [];
  const protectedIds = new Set(p.protectIds);
  const latestByWorld = new Map();
  for (const s of sorted) {
    const key = s.worldId ?? '__all__';
    if (!latestByWorld.has(key)) latestByWorld.set(key, s.id);
  }
  for (const s of sorted) {
    const isLatest = [...latestByWorld.values()].includes(s.id);
    const isPreRestore = s.kind === 'pre_restore';
    if (protectedIds.has(s.id) || isLatest || (p.keepPreRestore && isPreRestore)) {
      keep.set(s.id, { snapshot: s, reason: 'protected' });
    }
  }
  // 数量：最新的 keepLast 个（含已保护）优先保留
  sorted.slice(0, p.keepLast).forEach((s) => keep.set(s.id, { snapshot: s, reason: 'keep-last' }));
  // 年龄：配置了 maxAgeMs 才按年龄保留/过期；未配置时剩余交给容量/数量决定
  if (p.maxAgeMs != null) {
    for (const s of sorted) {
      if (keep.has(s.id)) continue;
      if (now - s.createdAtMs > p.maxAgeMs) del.push({ snapshot: s, reason: 'expired' });
      else keep.set(s.id, { snapshot: s, reason: 'within-age' });
    }
  }
  // 容量：从最旧开始删，直到总逻辑大小 <= maxTotalBytes
  if (p.maxTotalBytes != null) {
    let total = [...keep.values()].reduce((a, { snapshot }) => a + Number(snapshot.totalBytes || 0), 0);
    const stillKept = [...keep.values()].sort((a, b) => a.snapshot.createdAtMs - b.snapshot.createdAtMs);
    for (const entry of stillKept) {
      if (total <= p.maxTotalBytes) break;
      if (entry.reason === 'protected') continue;
      total -= Number(entry.snapshot.totalBytes || 0);
      keep.delete(entry.snapshot.id);
      del.push({ snapshot: entry.snapshot, reason: 'over-capacity' });
    }
  }
  // 其余（超出 keepLast 且未被年龄/容量保留）按数量超限删除
  for (const s of sorted) {
    if (keep.has(s.id)) continue;
    if (!del.some((d) => d.snapshot.id === s.id)) del.push({ snapshot: s, reason: 'excess-count' });
  }
  return { keep: [...keep.values()].sort((a, b) => b.snapshot.createdAtMs - a.snapshot.createdAtMs), delete: del };
}
