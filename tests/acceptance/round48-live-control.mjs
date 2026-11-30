// Round48 R3 read-only live-control measurement.
//
// Explicit, injected I/O only: the caller supplies an authenticated `request`
// callback and the exact `instanceId`/`expectedPid`. There is no CLI, no token
// environment variable, no base-URL discovery, and no "first running instance"
// fallback. This module performs GETs only; it never starts, stops, commands, or
// writes a game/config/log. The returned report intentionally scrubs raw config
// and raw console/log text.
//
// Request contract:
//   request(pathname: string) -> Promise<{ status: number, body: object }>
// The caller owns base URL, auth header, timeout, redirect policy and body
// bounds; this helper never sees or returns a token.
//
// Endpoints read (current backend contract):
//   GET /api/v1/instances/:id
//   GET /api/v1/instances/:id/metrics
//   GET /api/v1/instances/:id/config?path=server.properties  (twice)
//   GET /api/v1/instances/:id/logs?cursor=0&limit=200
//   GET /api/v1/instances/:id/logs?cursor=<lastSeq>&limit=200
import os from 'node:os';

export class LiveControlError extends Error {
  constructor(code, message) { super(message); this.name = 'LiveControlError'; this.code = code; }
}
const fail = (code, message) => { throw new LiveControlError(code, message); };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ETAG_RE = /^"sha256-[0-9a-f]{64}"$/;
const CORE_TYPES = new Set(['vanilla', 'paper', 'purpur', 'folia', 'fabric', 'forge', 'neoforge']);
const CONFIG_PATH = 'server.properties';
const CONFIG_MAX_BYTES = 1024 * 1024;
const LOG_MAX_LINE = 65536;
const PROCESS_RSS_MAX = 8 * 1024 ** 3;
const PROCESS_UPTIME_MAX = 7 * 24 * 3600 * 1000;
const SAMPLE_MAX_AGE = 60_000;

function object(value, code) { if (value === null || typeof value !== 'object' || Array.isArray(value)) fail(code, '响应不是对象'); return value; }
function integer(value, code, min = Number.MIN_SAFE_INTEGER) { if (!Number.isInteger(value) || value < min) fail(code, '字段不是合法整数'); return value; }
function finite(value, code, min = -Infinity, max = Infinity) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) fail(code, '字段超出阈值');
  return value;
}
function string(value, code, max = 512) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) fail(code, '字段不是合法字符串');
  return value;
}
function diskValue(disk) {
  object(disk, 'BAD_DISK_METRICS');
  const total = finite(disk.totalBytes, 'BAD_DISK_METRICS', 1);
  const free = finite(disk.freeBytes, 'BAD_DISK_METRICS', 0);
  const used = finite(disk.usedBytes, 'BAD_DISK_METRICS', 0);
  if (free > total || used > total) fail('BAD_DISK_METRICS', '磁盘用量超出总量');
  const tolerance = Math.max(1024 * 1024, Math.ceil(total * 0.01));
  if (Math.abs(total - free - used) > tolerance) fail('BAD_DISK_METRICS', '磁盘总量与 free+used 不一致');
  return { totalBytes: total, freeBytes: free, usedBytes: used };
}
// Product `sizeBytes` is the source file size; `raw` is masked/redacted and may
// legitimately have a different byte length. Never require equality.
function configMeta(body) {
  object(body, 'BAD_CONFIG');
  const path = string(body.path, 'BAD_CONFIG', 512);
  if (path !== CONFIG_PATH) fail('BAD_CONFIG', '配置路径不符');
  const format = string(body.format, 'BAD_CONFIG', 32);
  if (format !== 'properties') fail('BAD_CONFIG', '配置格式不符');
  const sizeBytes = integer(body.sizeBytes, 'BAD_CONFIG', 0);
  if (sizeBytes > CONFIG_MAX_BYTES) fail('BAD_CONFIG', '配置超过读取上限');
  string(body.etag, 'BAD_CONFIG', 128);
  if (!ETAG_RE.test(body.etag)) fail('BAD_CONFIG', '配置 ETag 不合法');
  if (typeof body.raw !== 'string') fail('BAD_CONFIG', '配置正文缺失');
  const returnedBytes = Buffer.byteLength(body.raw, 'utf8');
  // sizeBytes is the source file size; masked/redacted `raw` may differ in length.
  if (returnedBytes > 4 * CONFIG_MAX_BYTES) fail('BAD_CONFIG', '配置返回正文超限');
  if (!Array.isArray(body.redactedKeys)) fail('BAD_CONFIG', '配置脱敏字段缺失');
  if (!Array.isArray(body.errors)) fail('BAD_CONFIG', '配置校验字段缺失');
  return {
    path,
    format,
    sizeBytes,
    etag: body.etag,
    redactedKeyCount: body.redactedKeys.length,
    errorCount: body.errors.length,
    sourceBytes: sizeBytes,
    returnedBytes,
  };
}
// Product `firstSeq` is the buffer retention floor, not the first returned line
// for a nonzero cursor. Validate the returned items separately.
function logItems(body) {
  object(body, 'BAD_LOGS');
  if (!Array.isArray(body.items)) fail('BAD_LOGS', '日志 items 缺失');
  integer(body.firstSeq, 'BAD_LOGS', 1);
  integer(body.lastSeq, 'BAD_LOGS', 1);
  integer(body.dropped, 'BAD_LOGS', 0);
  if (body.lastSeq < body.firstSeq) fail('BAD_LOGS', '日志 seq 区间不合法');
  let last = 0;
  const streams = new Set();
  for (const item of body.items) {
    object(item, 'BAD_LOGS');
    const seq = integer(item.seq, 'BAD_LOGS', 1);
    if (seq <= last) fail('BAD_LOGS', '日志 seq 非严格递增');
    last = seq;
    finite(item.tsMs, 'BAD_LOGS');
    const stream = string(item.stream, 'BAD_LOGS', 32);
    streams.add(stream);
    if (typeof item.line !== 'string' || item.line.length > LOG_MAX_LINE) fail('BAD_LOGS', '日志行超限');
  }
  if (body.items.length > 0 && body.items.at(-1).seq !== body.lastSeq) fail('BAD_LOGS', '日志末行与 lastSeq 不一致');
  const firstItemSeq = body.items.length > 0 ? body.items[0].seq : null;
  if (firstItemSeq !== null && firstItemSeq < body.firstSeq) fail('BAD_LOGS', '日志首行早于保留窗口');
  return {
    count: body.items.length,
    firstSeq: body.firstSeq,
    lastSeq: body.lastSeq,
    dropped: body.dropped,
    streams: [...streams].sort(),
    lastSeqRead: last,
    firstItemSeq,
  };
}

/**
 * Measure read-only live control facts for one exact running instance.
 * @param {{request: Function, instanceId: string, expectedPid: number}} input
 * @returns {Promise<object>} scrubbed, thresholded report (never raw config/log text)
 */
export async function measureLiveControl({ request, instanceId, expectedPid } = {}) {
  if (typeof request !== 'function') fail('BAD_REQUEST', 'request 必须是函数');
  if (typeof instanceId !== 'string' || !UUID_RE.test(instanceId)) fail('BAD_INSTANCE_ID', 'instanceId 必须是显式 UUID');
  if (!Number.isInteger(expectedPid) || expectedPid <= 0) fail('BAD_EXPECTED_PID', 'expectedPid 必须是正整数');
  const base = `/api/v1/instances/${encodeURIComponent(instanceId)}`;

  async function read(path) {
    let result;
    try { result = await request(path); }
    catch { fail('REQUEST_FAILED', 'GET 请求失败'); }
    object(result, 'BAD_RESPONSE');
    if (result.status !== 200) fail('BAD_STATUS', 'GET 未返回 200');
    return object(result.body, 'BAD_RESPONSE');
  }

  const detailBody = await read(base);
  const instance = object(detailBody.instance, 'BAD_INSTANCE');
  if (instance.id !== instanceId) fail('BAD_INSTANCE', '实例 id 不一致');
  if (instance.state !== 'running') fail('INSTANCE_NOT_RUNNING', '实例不是 running');
  const isolation = object(instance.isolation, 'BAD_INSTANCE');
  if (isolation.trustBoundary !== 'same-user-process') fail('BAD_INSTANCE', '隔离边界不符');
  const pid = integer(isolation.pid, 'PID_MISMATCH', 1);
  if (pid !== expectedPid) fail('PID_MISMATCH', '实例 pid 与 expectedPid 不一致');
  const startedAtMs = finite(isolation.startedAtMs, 'BAD_INSTANCE', 0);
  if (typeof isolation.rootDir !== 'string' || isolation.rootDir.length === 0) fail('BAD_INSTANCE', '实例根目录缺失');
  if (!instance.core || !CORE_TYPES.has(instance.core.type)) fail('BAD_INSTANCE', 'core 类型不合法');
  string(instance.name, 'BAD_INSTANCE', 80);
  if (instance.port !== null && (!Number.isInteger(instance.port) || instance.port < 1 || instance.port > 65535)) fail('BAD_INSTANCE', 'port 不合法');

  const metricsBody = await read(`${base}/metrics`);
  const metrics = object(metricsBody.metrics, 'BAD_METRICS');
  if (metrics.instanceId !== instanceId) fail('BAD_METRICS', '指标实例 id 不一致');
  const sampledAtMs = finite(metrics.sampledAtMs, 'STALE_METRICS', 0);
  const ageMs = Date.now() - sampledAtMs;
  if (ageMs < 0 || ageMs > SAMPLE_MAX_AGE) fail('STALE_METRICS', '指标采样不新鲜');
  const process = object(metrics.process, 'BAD_METRICS');
  if (integer(process.pid, 'PID_MISMATCH', 1) !== expectedPid) fail('PID_MISMATCH', '指标 pid 与 expectedPid 不一致');
  const cpuPercent = finite(process.cpuPercent, 'BAD_PROCESS_METRICS', 0, 100 * Math.max(1, os.cpus().length) * 2);
  const rssBytes = finite(process.rssBytes, 'BAD_PROCESS_METRICS', 1, PROCESS_RSS_MAX);
  const uptimeMs = finite(process.uptimeMs, 'BAD_PROCESS_METRICS', 0, PROCESS_UPTIME_MAX);
  if (process.sampledFrom !== undefined && process.sampledFrom !== 'ps') fail('BAD_PROCESS_METRICS', 'process 采样来源不符');
  const disk = diskValue(metrics.disk);
  if (metrics.tps !== null || metrics.mspt !== null) fail('FAKE_TPS', 'TPS/MSPT 不应有伪造值');
  if (metrics.tpsReason !== 'no-source' || metrics.msptReason !== 'no-source') fail('BAD_METRICS', 'TPS/MSPT reason 不符');
  if (metrics.players?.online !== null || metrics.players?.max !== null || metrics.players?.reason !== 'no-source') {
    fail('BAD_METRICS', 'players 不应有伪造来源');
  }

  const config = configMeta(await read(`${base}/config?path=${encodeURIComponent(CONFIG_PATH)}`));
  const configAgain = configMeta(await read(`${base}/config?path=${encodeURIComponent(CONFIG_PATH)}`));
  if (configAgain.etag !== config.etag) fail('CONFIG_UNSTABLE', '两次只读配置 ETag 不一致');

  const logs = logItems(await read(`${base}/logs?cursor=0&limit=200`));
  if (logs.count === 0) fail('BAD_LOGS', 'console 日志为空');
  const later = await read(`${base}/logs?cursor=${logs.lastSeqRead}&limit=200`);
  const laterItems = logItems(later);
  if (laterItems.count > 0 && laterItems.firstItemSeq <= logs.lastSeqRead) fail('BAD_LOGS', '日志游标返回旧行');

  // Final detail read: the process must be the same PID and same start time as
  // the first detail read; otherwise the instance restarted mid-measurement.
  const finalDetailBody = await read(base);
  const finalInstance = object(finalDetailBody.instance, 'BAD_INSTANCE');
  const finalIsolation = object(finalInstance.isolation, 'BAD_INSTANCE');
  if (finalInstance.id !== instanceId || finalInstance.state !== 'running') fail('PROCESS_CHANGED', '测量结束时实例状态已变化');
  if (finalIsolation.pid !== expectedPid || finalIsolation.startedAtMs !== startedAtMs) {
    fail('PROCESS_CHANGED', '测量结束时进程 pid/startAt 已变化');
  }

  return Object.freeze({
    schema: 'round48/live-control@1',
    instanceId,
    expectedPid,
    instance: { state: instance.state, pid, startedAtMs, coreType: instance.core.type, port: instance.port },
    metrics: {
      sampledAtMs, sampleAgeMs: ageMs,
      process: { pid: process.pid, cpuPercent, rssBytes, uptimeMs, ...(process.sampledFrom ? { sampledFrom: process.sampledFrom } : {}) },
      disk,
      tps: null, mspt: null, players: { online: null, max: null },
    },
    config: {
      path: config.path, format: config.format, sourceBytes: config.sourceBytes, returnedBytes: config.returnedBytes,
      redactedKeyCount: config.redactedKeyCount, errorCount: config.errorCount,
    },
    logs: { count: logs.count, firstItemSeq: logs.firstItemSeq, retainedFirstSeq: logs.firstSeq, lastSeq: logs.lastSeq, dropped: logs.dropped, streams: logs.streams, laterCount: laterItems.count, laterFirstItemSeq: laterItems.firstItemSeq },
    thresholds: Object.freeze({
      instanceRunning: true,
      pidMatched: true,
      sampleFresh: true,
      processMetricsBounded: true,
      diskConsistent: true,
      noFabricatedTps: true,
      noFabricatedPlayers: true,
      configReadStable: true,
      consoleReadOrdered: true,
      finalPidAndStartStable: true,
    }),
  });
}
