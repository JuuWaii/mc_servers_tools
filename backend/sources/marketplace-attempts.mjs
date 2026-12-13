import { createHash } from "node:crypto";
import { ApiError, ERRORS } from "../core/errors.js";
import { runOperation } from "./operations.mjs";

const KEY = /^[a-zA-Z0-9_-]{16,128}$/;
const canOperate = session => typeof session?.sessionId === "string" && session.sessionId.length > 0 && session.scopes?.includes("operate");
const missing = () => new MarketplaceAttemptError("MARKETPLACE_ATTEMPT_NOT_FOUND", "市场安装尝试不存在", { status: 404 });
const digest = (domain, value) => createHash("sha256").update(domain).update("\0").update(value).digest("hex");

export function marketplaceRecoveryScope(session) {
  return canOperate(session) ? digest("mc001.marketplace.session.v1", session.sessionId) : null;
}

export class MarketplaceAttemptError extends ApiError {}

function keyDigest(value) {
  if (typeof value !== "string" || !KEY.test(value)) {
    throw new MarketplaceAttemptError("MARKETPLACE_IDEMPOTENCY_KEY_INVALID", "市场安装尝试键格式无效", { status: 400 });
  }
  return digest("mc001.marketplace.key.v1", value);
}

// Hash the entire parsed JSON payload in a canonical field order. Values
// such as omitted options and explicit null remain distinct.
function canonicalJson(value, depth = 0) {
  if (depth > 32) throw new MarketplaceAttemptError("BAD_JSON", "市场安装请求的结构过深", { status: 400 });
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item, depth + 1)).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key], depth + 1)}`).join(",")}}`;
}

export function requireMarketplaceAttempts(services) {
  if (!services.marketplaceAttempts) {
    throw new MarketplaceAttemptError("MARKETPLACE_INSTALL_RECOVERY_UNAVAILABLE", "市场安装恢复暂不可用", { status: 503 });
  }
  return services.marketplaceAttempts;
}

export class MarketplaceAttempts {
  constructor({ db, operations, instances }) {
    this.db = db;
    this.operations = operations;
    this.instances = instances;
  }

  allowed(session, instanceId) {
    if (!canOperate(session)) return false;
    if (instanceId === null) return session.scopes.includes("admin") && !Array.isArray(session.instanceIds);
    if (session.instanceIds && !session.instanceIds.includes(instanceId)) return false;
    const instance = this.instances.get(instanceId);
    return Boolean(instance && !instance.deletedAtMs);
  }

  viewer(session) {
    return canOperate(session) ? session.sessionId : null;
  }

  assertOperationAccess(session, operationId) {
    const row = this.db.prepare("SELECT session_id, instance_id FROM marketplace_install_attempt WHERE operation_id=?").get(operationId);
    if (row && (row.session_id !== session.sessionId || !this.allowed(session, row.instance_id))) throw ERRORS.OPERATION_NOT_FOUND();
  }

  project(operationId) {
    const operation = this.operations.get(operationId);
    // The commit barrier persists cancellable=false before any target write.
    // Wait for cancellation cleanup in this process before allowing a new key.
    const unsuccessful = operation.state === "failed" || operation.state === "cancelled";
    const settling = unsuccessful && !this.operations.isSettled(operationId);
    const retryable = unsuccessful && operation.cancellable === true && !settling;
    return { operation, retryable, ...(settling ? { settling: true } : {}) };
  }

  byKey(keySha256, session) {
    const row = this.db.prepare("SELECT * FROM marketplace_install_attempt WHERE key_sha256=?").get(keySha256);
    if (row && (row.session_id !== session.sessionId || !this.allowed(session, row.instance_id))) throw missing();
    return row;
  }

  get(key, session) {
    const row = this.byKey(keyDigest(key), session);
    if (!row) throw missing();
    return this.project(row.operation_id);
  }

  submit({ key, session, kind, instanceId = null, body, validate, run }) {
    const keySha256 = keyDigest(key);
    const requestDigest = () => digest("mc001.marketplace.request.v1", canonicalJson({ kind, instanceId, body }));
    const replay = () => {
      const row = this.byKey(keySha256, session);
      if (!row) return null;
      if (row.request_sha256 !== requestDigest()) {
        throw new MarketplaceAttemptError("MARKETPLACE_IDEMPOTENCY_CONFLICT", "同一市场尝试键不能用于不同的安装内容或目标", { status: 409 });
      }
      return this.project(row.operation_id);
    };
    const existing = replay();
    if (existing) return existing;
    if (!this.allowed(session, instanceId)) throw new MarketplaceAttemptError("FORBIDDEN", "当前会话无权提交此市场安装", { status: 403 });
    validate?.();
    const requestSha256 = requestDigest();
    const writeCompanion = id => {
      const previous = this.db.prepare(`SELECT operation_id FROM marketplace_install_attempt
        WHERE session_id=? AND request_sha256=? ORDER BY rowid DESC LIMIT 1`).get(session.sessionId, requestSha256);
      if (previous) {
        const prior = this.project(previous.operation_id);
        if (prior.operation.state !== "succeeded" && !prior.retryable) {
          throw new MarketplaceAttemptError("MARKETPLACE_ATTEMPT_UNRESOLVED", "同一安装仍在进行、清理或等待核对，请继续使用原尝试键", { status: 409 });
        }
      }
      this.db.prepare(`INSERT INTO marketplace_install_attempt
        (key_sha256, session_id, request_sha256, instance_id, operation_id) VALUES (?, ?, ?, ?, ?)`)
        .run(keySha256, session.sessionId, requestSha256, instanceId, id);
    };
    try {
      const op = runOperation({ services: { operations: this.operations }, kind, instanceId, run, writeCompanion, remoteFile: true });
      return this.project(op.id);
    } catch (error) {
      // If SQLite serialization found an existing key, reapply its ownership
      // and digest checks instead of starting a second operation.
      if (error.code === "ERR_SQLITE_ERROR" && [1555, 2067].includes(error.errcode)) {
        const accepted = replay();
        if (accepted) return accepted;
      }
      throw error;
    }
  }

  reconcileInterrupted() {
    this.db.prepare(`UPDATE operation SET state='failed',error_json=?,updated_at_ms=?
      WHERE state IN ('queued','running') AND id IN (SELECT operation_id FROM marketplace_install_attempt)`)
      .run(JSON.stringify({
        code: "MARKETPLACE_INSTALL_INTERRUPTED",
        message: "市场安装因后台中断而结束，请核对当前安装状态。",
      }), Date.now());
  }
}
