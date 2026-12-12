import assert from "node:assert/strict";
import test from "node:test";
import { watchMarketplace } from "./marketplace-watch.mjs";

const op = { id: "secret-id", kind: "import.commit", state: "running" };
function run(sample, options) {
  let elapsed = 0;
  const notes = [];
  const promise = watchMarketplace({
    now: () => elapsed, sleep: async ms => { elapsed += ms; }, read: async () => sample(elapsed),
    note: n => notes.push(n), ...options,
  });
  return { promise, notes, elapsed: () => elapsed };
}

test("ongoing file bytes and completed files extend observation past 150s", async () => {
  const { promise, elapsed, notes } = run(t => {
    if (!t) throw Object.assign(new Error(), { status: 404 });
    if (t < 2000) return { ...op, progress: { phase: "pack-download", bytes: 1000000, total: 2000000 } };
    if (t >= 220000) return { ...op, state: "succeeded", result: { instanceId: "created" } };
    return { ...op, state: "committing", progress: { phase: "download", done: Math.floor(t / 20000),
      total: 11, bytes: t % 20000, fileTotalBytes: 20000, file: "/secret/file" } };
  }, { idleMs: 4000 });
  assert.equal((await promise).result.instanceId, "created");
  assert.ok(elapsed() >= 220000);
  assert.equal(notes[0].totalBytes, 2000000);
  assert.ok(notes.some(n => n.filesTotal === 11 && n.currentTotalBytes === 20000));
  assert.doesNotMatch(JSON.stringify(notes), /secret/);
});

test("5/11 ECONNRESET reports the failure immediately with counts and no request data", async () => {
  const { promise, notes, elapsed } = run(t => ({ ...op, state: t < 46000 ? "running" : "failed",
    progress: { phase: "download", done: 5, total: 11, bytes: 4096 },
    error: { code: "ECONNRESET", message: "https://example.invalid/private" } }));
  await assert.rejects(promise, { message: "INSTALL_FAILED_ECONNRESET" });
  assert.equal(elapsed(), 46000);
  assert.equal(notes.at(-1).filesDone, 5);
  assert.doesNotMatch(JSON.stringify(notes), /secret|private/);
});

test("repeated prefixes and new attempts do not reset the idle clock", async () => {
  const { promise, elapsed } = run(t => ({ ...op, progress: { phase: "download",
    done: 5, total: 11, bytes: t % 2000, attempt: t / 1000 + 1 } }), { idleMs: 4000 });
  await assert.rejects(promise, { code: "INSTALL_STALLED" });
  assert.equal(elapsed(), 5000);
});

test("overall deadline applies during progress, and pending receipt has a short independent bound", async () => {
  await assert.rejects(run(t => ({ ...op, progress: { phase: "pack-download", bytes: t } }),
    { limitMs: 4000 }).promise, { code: "INSTALL_TIME_LIMIT" });
  await assert.rejects(run(() => null, { receiptMs: 1500 }).promise, { code: "INSTALL_RECEIPT_TIMEOUT" });
});

test("different operations or targets, cancellation and lost reads never pass", async () => {
  await assert.rejects(run(t => t ? { ...op, id: "other", state: "succeeded" } : op).promise,
    { code: "INSTALL_TARGET_MISMATCH" });
  await assert.rejects(run(() => ({ ...op, kind: "components.install", instanceId: "other" }),
    { instanceId: "expected" }).promise, { code: "INSTALL_TARGET_MISMATCH" });
  await assert.rejects(run(() => ({ ...op, state: "cancelled" })).promise, { code: "INSTALL_CANCELLED" });
  await assert.rejects(run(() => { throw new TypeError("secret"); }).promise, { code: "INSTALL_LOOKUP_FAILED" });
});
