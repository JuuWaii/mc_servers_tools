import assert from "node:assert/strict";
import test from "node:test";

import { capacity, runOperation } from "../../../backend/sources/operations.mjs";

function fakeOperations() {
  const runs = new Map();
  let seq = 0;
  return {
    runs,
    create({ kind, instanceId }) {
      const op = {
        id: `op-${++seq}`, kind, instanceId, state: "queued",
        controller: new AbortController(), error: null,
      };
      return op;
    },
    start(op, run) {
      op.state = "running";
      runs.set(op.id, op);
      op.promise = Promise.resolve()
        .then(() => run({ signal: op.controller.signal, progress: () => {} }))
        .then((r) => { op.state = "succeeded"; op.result = r; })
        .catch((e) => {
          op.state = op.controller.signal.aborted ? "cancelled" : "failed";
          op.error = { code: e.code, message: e.message };
        });
    },
    cancel(id) {
      const op = runs.get(id);
      if (op) op.controller.abort();
    },
  };
}

test("bounded worker queues beyond 2 and cancels a queued operation", async () => {
  const services = { operations: fakeOperations() };
  let release = [];
  const blocker = () => new Promise((resolve) => release.push(resolve));
  const op1 = runOperation({ services, kind: "test", run: blocker });
  const op2 = runOperation({ services, kind: "test", run: blocker });
  const op3 = runOperation({ services, kind: "test", run: () => "third" });
  await new Promise((r) => setImmediate(r));
  assert.equal(capacity().active, 2);
  assert.equal(capacity().queued, 1);

  services.operations.cancel(op3.id);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(op3.state, "cancelled");

  release.forEach((fn) => fn());
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(capacity().active, 0);
  assert.equal(capacity().queued, 0);
  assert.equal(op1.state, "succeeded");
  assert.equal(op2.state, "succeeded");
});
