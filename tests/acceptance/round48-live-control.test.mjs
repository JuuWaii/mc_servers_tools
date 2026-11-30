// Round48 private captured-DTO tests for the exported read-only measurement.
// No server, no game launch, no network, no token/CLI, no repo writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { measureLiveControl, LiveControlError } from './round48-live-control.mjs';

const ID = '0199b5c1-2a3d-7c4e-8f01-123456789abc';
const NOW = Date.now();
const SECRET_CONFIG = 'rcon.password=DO_NOT_LEAK_CONFIG\noperator-token=DO_NOT_LEAK_TOKEN\nserver-port=36543\nmotd=welcome\n';
const SECRET_LOG = '[Server thread/INFO]: DO_NOT_LEAK_LOG';
const etag = (text) => `"sha256-${createHash('sha256').update(text, 'utf8').digest('hex')}"`;

function captured(overrides = {}) {
  const configSource = overrides.configRaw ?? SECRET_CONFIG;
  const configReturned = overrides.returnedConfigRaw ?? configSource.replace('DO_NOT_LEAK_TOKEN', '****************');
  const base = {
    detail: {
      instance: {
        id: ID, name: 'r48-private', state: 'running', stateReason: null,
        mcVersion: '1.21.4', core: { type: 'fabric', version: null, loader: 'fabric', loaderVersion: '0.20.1' },
        javaBinding: null, javaBindingRunning: null, port: 36543,
        players: null, metrics: { tps: null, mspt: null, tpsReason: 'no-source', msptReason: 'no-source' },
        isolation: { rootDir: '/private/tmp/r48-owned', pid: 4321, startedAtMs: NOW - 120000, trustBoundary: 'same-user-process' },
        createdAtMs: NOW - 300000, updatedAtMs: NOW - 1000,
      },
    },
    metrics: {
      metrics: {
        instanceId: ID, sampledAtMs: NOW, process: { pid: 4321, cpuPercent: 12.5, rssBytes: 512 * 1024 * 1024, uptimeMs: 120000, sampledFrom: 'ps' },
        disk: { totalBytes: 100 * 1024 ** 3, freeBytes: 40 * 1024 ** 3, usedBytes: 60 * 1024 ** 3 },
        players: { online: null, max: null, reason: 'no-source' },
        tps: null, mspt: null, tpsReason: 'no-source', msptReason: 'no-source',
      },
    },
    config: {
      path: 'server.properties', format: 'properties', sizeBytes: Buffer.byteLength(configSource, 'utf8'),
      etag: etag(configSource), raw: configReturned, redactedKeys: ['rcon.password', 'operator-token'], parsed: null,
      errors: [],
    },
    logs: {
      items: [
        { seq: 1, tsMs: NOW - 2000, stream: 'stdout', line: 'starting' },
        { seq: 2, tsMs: NOW - 1000, stream: 'stdout', line: SECRET_LOG },
        { seq: 3, tsMs: NOW - 500, stream: 'stdout', line: 'Done' },
      ],
      firstSeq: 1, lastSeq: 3, dropped: 0, disk: null,
    },
    later: {
      items: [{ seq: 4, tsMs: NOW, stream: 'stdout', line: SECRET_LOG }],
      firstSeq: 4, lastSeq: 4, dropped: 0, disk: null,
    },
  };
  return {
    ...base,
    detail: overrides.detail ?? base.detail,
    metrics: overrides.metrics ?? base.metrics,
    config: overrides.config ?? base.config,
    logs: overrides.logs ?? base.logs,
    later: overrides.later ?? base.later,
  };
}
function requestFor(fixture, options = {}) {
  const calls = [];
  let configReads = 0;
  let detailReads = 0;
  const base = `/api/v1/instances/${ID}`;
  const request = async (path) => {
    calls.push(path);
    if (options.throwSecret) throw new Error(`DO_NOT_LEAK_TOKEN at ${path}`);
    if (path === base) {
      detailReads += 1;
      if (detailReads === 2 && options.finalDetail) return { status: 200, body: structuredClone(options.finalDetail) };
      return { status: 200, body: structuredClone(fixture.detail) };
    }
    if (path === `${base}/metrics`) return { status: 200, body: structuredClone(fixture.metrics) };
    if (path === `${base}/config?path=server.properties`) {
      configReads += 1;
      const config = structuredClone(fixture.config);
      if (options.secondEtag && configReads === 2) config.etag = options.secondEtag;
      if (options.configStatus && options.configStatus !== 200) return { status: options.configStatus, body: { error: { code: 'PRIVATE' } } };
      return { status: 200, body: config };
    }
    if (path === `${base}/logs?cursor=0&limit=200`) {
      if (options.logsStatus && options.logsStatus !== 200) return { status: options.logsStatus, body: { error: { code: 'PRIVATE' } } };
      return { status: 200, body: structuredClone(fixture.logs) };
    }
    if (path === `${base}/logs?cursor=${fixture.logs.lastSeq}&limit=200`) return { status: 200, body: structuredClone(fixture.later) };
    if (options.throwSecret) throw new Error(`DO_NOT_LEAK_TOKEN at ${path}`);
    return { status: 404, body: { error: { code: 'PRIVATE_NOT_FOUND' } } };
  };
  return { request, calls };
}
const measure = (fixture, options = {}) => {
  const { request, calls } = requestFor(fixture, options);
  return { promise: measureLiveControl({ request, instanceId: ID, expectedPid: 4321, ...options.input }), calls };
};
const rejectCode = async (fixture, code, options = {}) => {
  const { promise } = measure(fixture, options);
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof LiveControlError);
    assert.equal(error.code, code);
    assert.equal(String(error.message).includes('DO_NOT_LEAK'), false);
    return true;
  });
};

test('captured running DTO produces scrubbed threshold report, no raw config/log text', async () => {
  const fixture = captured();
  const { promise, calls } = measure(fixture);
  const report = await promise;
  assert.equal(report.schema, 'round48/live-control@1');
  assert.equal(report.instanceId, ID);
  assert.equal(report.expectedPid, 4321);
  assert.deepEqual(report.instance, { state: 'running', pid: 4321, startedAtMs: NOW - 120000, coreType: 'fabric', port: 36543 });
  assert.equal(report.metrics.process.pid, 4321);
  assert.equal(report.metrics.process.cpuPercent, 12.5);
  assert.equal(report.metrics.tps, null);
  assert.equal(report.metrics.mspt, null);
  assert.equal(report.metrics.players.online, null);
  assert.equal(report.config.path, 'server.properties');
  assert.equal(report.config.format, 'properties');
  assert.equal(report.config.sourceBytes, Buffer.byteLength(SECRET_CONFIG, 'utf8'));
  assert.equal(report.config.returnedBytes, Buffer.byteLength(SECRET_CONFIG.replace('DO_NOT_LEAK_TOKEN', '****************'), 'utf8'));
  assert.notEqual(report.config.returnedBytes, report.config.sourceBytes, 'redacted raw length may differ from source size');
  assert.equal(report.config.redactedKeyCount, 2);
  assert.equal(report.config.errorCount, 0);
  assert.equal(report.config.etag === undefined, true, 'raw ETag is sanitized out of the report');
  assert.deepEqual(report.logs, { count: 3, firstItemSeq: 1, retainedFirstSeq: 1, lastSeq: 3, dropped: 0, streams: ['stdout'], laterCount: 1, laterFirstItemSeq: 4 });
  assert.deepEqual(report.thresholds, {
    instanceRunning: true, pidMatched: true, sampleFresh: true, processMetricsBounded: true,
    diskConsistent: true, noFabricatedTps: true, noFabricatedPlayers: true,
    configReadStable: true, consoleReadOrdered: true, finalPidAndStartStable: true,
  });
  const serialized = JSON.stringify(report);
  for (const secret of ['DO_NOT_LEAK_CONFIG', 'DO_NOT_LEAK_LOG', 'DO_NOT_LEAK_TOKEN', SECRET_CONFIG, SECRET_LOG, '/private/tmp/r48-owned']) {
    assert.equal(serialized.includes(secret), false, `report leaked ${secret}`);
  }
  assert.deepEqual(calls, [
    `/api/v1/instances/${ID}`,
    `/api/v1/instances/${ID}/metrics`,
    `/api/v1/instances/${ID}/config?path=server.properties`,
    `/api/v1/instances/${ID}/config?path=server.properties`,
    `/api/v1/instances/${ID}/logs?cursor=0&limit=200`,
    `/api/v1/instances/${ID}/logs?cursor=3&limit=200`,
    `/api/v1/instances/${ID}`,
  ]);
  assert.equal(calls.some((path) => path.includes('console') || path.includes('actions')), false);
});

test('explicit instance and expectedPid are mandatory; no first-instance fallback', async () => {
  const fixture = captured();
  const { request } = requestFor(fixture);
  await assert.rejects(measureLiveControl({ request, instanceId: '', expectedPid: 4321 }), (e) => e.code === 'BAD_INSTANCE_ID');
  await assert.rejects(measureLiveControl({ request, instanceId: ID, expectedPid: 0 }), (e) => e.code === 'BAD_EXPECTED_PID');
  // wrong expected pid fails even though the instance exists
  await rejectCode(fixture, 'PID_MISMATCH', { input: { expectedPid: 9999 } });
});

test('threshold robustness: stale/fake/invalid metrics and disk fail closed', async () => {
  const stale = captured();
  stale.metrics.metrics.sampledAtMs = Date.now() - 120000;
  await rejectCode(stale, 'STALE_METRICS');

  const fakeTps = captured();
  fakeTps.metrics.metrics.tps = 20;
  await rejectCode(fakeTps, 'FAKE_TPS');

  const fakePlayers = captured();
  fakePlayers.metrics.metrics.players = { online: 1, max: 20, reason: null };
  await rejectCode(fakePlayers, 'BAD_METRICS');

  const badDisk = captured();
  badDisk.metrics.metrics.disk.usedBytes = 90 * 1024 ** 3;
  await rejectCode(badDisk, 'BAD_DISK_METRICS');

  const nullProcess = captured();
  nullProcess.metrics.metrics.process = null;
  await rejectCode(nullProcess, 'BAD_METRICS');

  const wrongState = captured();
  wrongState.detail.instance.state = 'stopped';
  await rejectCode(wrongState, 'INSTANCE_NOT_RUNNING');
});

test('logs: retained firstSeq is a floor, not the returned cursor; later lines remain new', async () => {
  const fixture = captured();
  fixture.logs = {
    items: [
      { seq: 5, tsMs: NOW - 2000, stream: 'stdout', line: 'retained-5' },
      { seq: 6, tsMs: NOW - 1000, stream: 'stdout', line: 'retained-6' },
      { seq: 7, tsMs: NOW - 500, stream: 'stdout', line: 'retained-7' },
    ],
    firstSeq: 5, lastSeq: 7, dropped: 2, disk: null,
  };
  fixture.later = { items: [{ seq: 8, tsMs: NOW, stream: 'stdout', line: 'new-8' }], firstSeq: 5, lastSeq: 8, dropped: 2, disk: null };
  const report = await measure(fixture).promise;
  assert.deepEqual(report.logs, {
    count: 3, firstItemSeq: 5, retainedFirstSeq: 5, lastSeq: 7, dropped: 2,
    streams: ['stdout'], laterCount: 1, laterFirstItemSeq: 8,
  });
});

test('final detail must keep the same running PID and startAt', async () => {
  const changedPid = captured();
  const detailPid = structuredClone(changedPid.detail);
  detailPid.instance.isolation.pid = 5555;
  await rejectCode(changedPid, 'PROCESS_CHANGED', { finalDetail: detailPid });

  const changedStart = captured();
  const detailStart = structuredClone(changedStart.detail);
  detailStart.instance.isolation.startedAtMs = NOW;
  await rejectCode(changedStart, 'PROCESS_CHANGED', { finalDetail: detailStart });
});

test('config/log thresholds and private raw data fail closed or stay scrubbed', async () => {
  const fixture = captured();
  await rejectCode(fixture, 'CONFIG_UNSTABLE', { secondEtag: etag('different') });

  const badConfig = captured({ config: { ...captured().config, format: 'json' } });
  await rejectCode(badConfig, 'BAD_CONFIG');

  const badLogs = captured();
  badLogs.logs.items[1].seq = 1;
  await rejectCode(badLogs, 'BAD_LOGS');

  const oldCursor = captured();
  oldCursor.later.items = [{ seq: 3, tsMs: NOW, stream: 'stdout', line: SECRET_LOG }];
  oldCursor.later.firstSeq = 3; oldCursor.later.lastSeq = 3;
  await rejectCode(oldCursor, 'BAD_LOGS');

  const hugeLog = captured();
  hugeLog.logs.items[1].line = 'x'.repeat(65537);
  await rejectCode(hugeLog, 'BAD_LOGS');

  const secretRequestError = captured();
  await assert.rejects(measure(secretRequestError, { throwSecret: true }).promise, (error) => {
    assert.equal(error.code, 'REQUEST_FAILED');
    assert.equal(String(error.message).includes('DO_NOT_LEAK_TOKEN'), false);
    assert.equal(String(error.stack).includes('DO_NOT_LEAK_TOKEN'), false);
    return true;
  });
});
