import { createHash } from 'node:crypto';
import { isUuid } from '../core/ids.js';
import { checkpointDetails, isTransferKind } from '../sources/transfer-checkpoint.mjs';

const terminal = new Set(['succeeded', 'failed', 'cancelled']);
const count = value => Number.isSafeInteger(value) && value >= 0;

// Detect a damaged receipt or a changed association. This checksum confers
// no authority: visibility and all public fields are checked on every read.
function checksum({ id, kind, state, instanceId, createdAtMs, updatedAtMs, elapsedMs,
  receivedBytes, resumedBytes, library, market }) {
  return createHash('sha256').update(JSON.stringify([id, kind, state, instanceId, createdAtMs,
    updatedAtMs, elapsedMs, receivedBytes, resumedBytes, library, market])).digest('hex');
}

function project(row) {
  const { id, instanceId, kind, state, createdAtMs, updatedAtMs, elapsedMs, receivedBytes, resumedBytes } = row;
  if (!isUuid(id) || !isTransferKind(kind) || !terminal.has(state) ||
      (instanceId !== null && !isUuid(instanceId)) ||
      !count(createdAtMs) || createdAtMs > 8640000000000000 || !count(updatedAtMs) || !count(elapsedMs) ||
      (receivedBytes !== null && !count(receivedBytes)) ||
      (resumedBytes !== null && !(count(resumedBytes) && resumedBytes > 0)) ||
      checksum(row) !== row.checksum) return null;
  const item = { id, instanceId, kind, state, createdAtMs, updatedAtMs, elapsedMs };
  if (receivedBytes !== null) item.receivedBytes = receivedBytes;
  if (resumedBytes !== null) item.resumedBytes = resumedBytes;
  if (row.library && instanceId === null) {
    let library;
    try { library = JSON.parse(row.library); } catch { return null; }
    const { choice, description } = checkpointDetails(id, { kind, library });
    if (!choice) return null;
    // Only the normalized inputs for a fresh plan, never the stored binding.
    item.selection = choice;
    item.label = description.label ?? 'Temurin ' + choice.version;
  }
  return item;
}

// Only an index of completed transfers. Never read progress, errors, labels
// or paths from the operation log; never enumerate or backfill old operations.
export class TransferHistory {
  constructor(db, ownsLocalAttempt) {
    this.db = db;
    this.ownsLocalAttempt = ownsLocalAttempt;
  }

  enabled() {
    return !!this.db.prepare('SELECT 1 FROM transfer_history_setting WHERE enabled=1').get();
  }

  change(action) {
    if (action === 'clear') this.db.exec('DELETE FROM transfer_history');
    else if (action === false) this.db.exec('DELETE FROM transfer_history_setting');
    else if (action === true) this.db.exec('INSERT OR IGNORE INTO transfer_history_setting VALUES (1)');
  }

  remember(op, receipt, updatedAtMs, result) {
    if (!this.enabled()) return;
    const { id, kind, state, createdAtMs } = op;
    let market = null;
    if (op.privateProgress) {
      // A paired session's private installation must not even displace a
      // local receipt. Do not store any session identifier in the index.
      const attempt = this.db.prepare('SELECT session_id FROM marketplace_install_attempt WHERE operation_id=?').get(id);
      if (!attempt || !this.ownsLocalAttempt?.(attempt.session_id, op.instanceId)) return;
      market = attempt.session_id;
    }
    // A successful pack import creates its instance only at commit. Bind
    // visibility to that target too, so deleting it hides the receipt.
    const instanceId = kind === 'import.commit' && state === 'succeeded' ? result?.instanceId : op.instanceId;
    if (instanceId !== null && (!isUuid(instanceId) ||
        !this.db.prepare('SELECT 1 FROM instance WHERE id=? AND deleted_at_ms IS NULL').get(instanceId))) return;
    const { receivedBytes = null, elapsedMs, resumedBytes = null } = receipt;
    const library = receipt.library ? JSON.stringify(receipt.library) : null;
    const digest = checksum({ id, kind, state, instanceId, createdAtMs, updatedAtMs, elapsedMs,
      receivedBytes, resumedBytes, library, market });
    this.db.prepare(`INSERT INTO transfer_history
      (operation_id, ended_at_ms, elapsed_ms, received_bytes, resumed_bytes, library_json, checksum)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, updatedAtMs, elapsedMs, receivedBytes, resumedBytes, library, digest);
  }

  read(sessionId) {
    if (!this.enabled()) return { enabled: false, items: [] };
    const rows = this.db.prepare(`SELECT o.id, o.kind, o.state, o.created_at_ms AS createdAtMs,
      CASE WHEN o.kind='import.commit' AND o.state='succeeded' THEN
        CASE WHEN length(o.result_json)<=128 AND json_valid(o.result_json)
          THEN json_extract(o.result_json, '$.instanceId') END
        ELSE o.instance_id END AS instanceId,
      h.ended_at_ms AS updatedAtMs, h.elapsed_ms AS elapsedMs,
      h.received_bytes AS receivedBytes, h.resumed_bytes AS resumedBytes,
      h.library_json AS library, h.checksum, a.session_id AS market
      FROM transfer_history h JOIN operation o ON o.id=h.operation_id
      LEFT JOIN marketplace_install_attempt a ON a.operation_id=o.id
      WHERE h.enabled=1 AND (a.operation_id IS NULL OR (a.session_id=? AND a.instance_id IS o.instance_id))
      ORDER BY h.seq DESC LIMIT 50`).all(sessionId);
    return { enabled: true, items: rows.map(project).filter(Boolean) };
  }
}
