// R11 迁移操作与只读发布状态。
// publication-status 只读 DB 元数据，不哈希文件/不暴露路径；旧后端 404 时保留原迁移记录并回退。
// 并发安全：每次请求带 generation + expected instance/migration；响应必须身份精确匹配，过期响应丢弃。
import { useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, Meta, MigrationPublicationStatus, MigrationRecord } from "../../api/types";
import { useAsync } from "../../app/hooks";
import { ApiError } from "../../api/errors";
import { Dialog } from "../../components/dialog";
import { MigrationPublishForm } from "./MigrationPublishForm";
import { Banner, Button, EmptyState, ErrorState, Spinner, formatRelative } from "../../components/primitives";

export const PUBLICATION_STATUS_LABELS: Record<string, string> = {
  committed_metadata_only: "已提交（仅元数据）",
  db_checks_passed: "数据库检查通过（未验文件）",
  not_ready: "未就绪",
  stale: "证据过期",
  rolled_back: "已回滚",
  recovery_required: "需要人工恢复",
  unknown: "状态未知",
};

export const PUBLICATION_REASON_LABELS: Record<string, string> = {
  JOURNAL_MISSING: "缺少发布日志",
  BACKUP_MANIFEST_INVALID: "备份清单无效",
  OLD_RECEIPT_INVALID: "旧核心回执无效",
  TRIAL_BINDING_MISSING: "试运行未绑定",
  TRIAL_NOT_READY: "试运行未就绪",
  TRIAL_EVIDENCE_STALE: "试运行证据过期",
  MIGRATION_STATE_NOT_PREPARED: "迁移未准备",
  INSTANCE_NOT_STOPPED: "实例未停服",
  INSTANCE_VERSION_MISMATCH: "实例版本不匹配",
  INSTANCE_PROCESS_PRESENT: "实例进程存在",
  OTHER_ACTIVE_MIGRATION: "存在其它进行中迁移",
  OLD_RECEIPT_MISSING_OR_MISMATCH: "旧回执缺失或不匹配",
  COMMITTED_METADATA_INCOMPLETE: "已提交元数据不完整",
  ROLLED_BACK_METADATA_INCOMPLETE: "回滚元数据不完整",
  PUBLICATION_FAILED: "发布失败",
  ROLLED_BACK_CONFLICT: "回滚状态冲突",
  CRASH_RECONCILIATION_REQUIRED: "需要崩溃恢复",
  POSTPUBLISH_ROLLBACK_PENDING: "回滚换位尚未核验",
  PUBLICATION_NOT_PREPARED: "发布未准备",
  UNKNOWN_PUBLICATION_STATE: "未知发布状态",
  INTEGRITY_CHECK_FAILED: "完整性检查失败",
};

export const PUBLICATION_PHASE_LABELS: Record<string, string> = {
  candidate_ready: "候选已就绪",
  trial_attested: "试运行已确认",
  switch_intent: "切换意向",
  backup_ready: "备份就绪",
  promoted: "已提升",
  receipt_committed: "回执已提交",
  rolled_back: "已回滚",
  failed: "失败",
  recovery_required: "需要恢复",
};

export function publicationStatusLabel(status: string): string {
  return PUBLICATION_STATUS_LABELS[status] ?? "未识别发布状态（原始值已隐藏）";
}
export function publicationReasonLabel(reason: string | null | undefined): string {
  if (!reason) return "—";
  return PUBLICATION_REASON_LABELS[reason] ?? "未知原因（原始值已隐藏）";
}
export function publicationPhaseLabel(phase: string | null | undefined): string {
  if (!phase) return "—";
  return PUBLICATION_PHASE_LABELS[phase] ?? "未知阶段（原始值已隐藏）";
}
const KNOWN_STATUSES = new Set(Object.keys(PUBLICATION_STATUS_LABELS));
const WARN_STATUS = new Set(["stale", "recovery_required", "not_ready", "unknown"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type RecoveryAction = "abandon" | "rollback";

function safeCode(value: unknown): value is string {
  return typeof value === "string" && /^[A-Z0-9_]{1,64}$/.test(value);
}

function assertPublicationEnvelope(raw: unknown, instanceId: string, migrationId: string): MigrationPublicationStatus {
  if (!raw || typeof raw !== "object") throw new Error("发布状态响应格式不可信（已隐藏原始内容）。");
  const value = raw as Record<string, unknown>;
  if (value.instanceId !== instanceId || value.migrationId !== migrationId) throw new Error("发布状态响应身份不匹配（instanceId/migrationId），已忽略。");
  if (typeof value.status !== "string" || !KNOWN_STATUSES.has(value.status)) throw new Error("未识别发布状态（原始值已隐藏），已拒绝渲染。");
  if (typeof value.metadataOnly !== "boolean" || typeof value.notGuarantee !== "boolean") throw new Error("发布状态响应缺少 metadataOnly/notGuarantee，已拒绝。");
  if (!Array.isArray(value.checks) || value.checks.some((c) => !c || typeof c !== "object" || !safeCode((c as Record<string, unknown>).code) || typeof (c as Record<string, unknown>).ok !== "boolean")) {
    throw new Error("发布状态 checks 格式不可信，已拒绝渲染。");
  }
  if (!value.summary || typeof value.summary !== "object") throw new Error("发布状态 summary 格式不可信，已拒绝渲染。");
  if (value.reasonCode != null && !safeCode(value.reasonCode)) throw new Error("发布状态 reasonCode 格式不可信，已隐藏。");
  if (value.phase != null && (typeof value.phase !== "string" || !/^[a-z0-9_]{1,64}$/.test(value.phase))) throw new Error("发布状态 phase 格式不可信，已隐藏。");
  if (value.migrationState != null && (typeof value.migrationState !== "string" || !/^[a-z0-9_]{1,64}$/.test(value.migrationState))) throw new Error("发布状态 migrationState 格式不可信，已隐藏。");
  return value as unknown as MigrationPublicationStatus;
}

function boolText(value: unknown): string {
  return typeof value === "boolean" ? String(value) : "—";
}

export function MigrationPanel({ api, meta, instance, onPublished, onRolledBack }: {
  api: ApiClient;
  meta: Meta | null;
  instance: InstanceDetail;
  onPublished?: () => void;
  onRolledBack?: () => void;
}) {
  const migrationsCap = meta?.capabilities.migrations;
  const managedPublish = typeof migrationsCap === "object" ? migrationsCap?.managedPublish : undefined;
  const enabled = migrationsCap === true || (typeof migrationsCap === "object" && migrationsCap?.available === true);
  const [state, reload] = useAsync(() => (enabled ? api.listMigrations(instance.id) : Promise.resolve({ items: [] })), [instance.id, enabled]);
  const [selected, setSelected] = useState<MigrationRecord | null>(null);
  const [status, setStatus] = useState<MigrationPublicationStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState<unknown>(null);
  const [legacy404, setLegacy404] = useState(false);
  const [action, setAction] = useState<RecoveryAction | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const generation = useRef(0);

  useEffect(() => {
    // Hide synchronously on instance change (selected.instanceId guard below also prevents one-frame stale view).
    generation.current += 1;
    setSelected(null);
    setStatus(null);
    setStatusError(null);
    setLegacy404(false);
    setStatusLoading(false);
    setAction(null);
    setActionBusy(false);
  }, [instance.id]);

  if (!enabled) return <p className="section-hint">迁移能力未声明（migrations=false）。</p>;

  const visibleSelected = selected && selected.instanceId === instance.id ? selected : null;
  const stopped = Boolean(visibleSelected && !statusLoading && instance.state === "stopped");
  const canAbandon = stopped && status?.managed?.action === "try-rollback-unstarted-candidate";
  const rollback = status?.managed?.postpublishRollback;
  const expectedReceiptId = rollback?.state === "candidate" && typeof rollback.expectedReceiptId === "string" &&
    UUID_RE.test(rollback.expectedReceiptId) ? rollback.expectedReceiptId : null;
  const canRollback = stopped && Boolean(managedPublish?.available && expectedReceiptId);

  async function confirmAction() {
    if (!visibleSelected || !action || actionBusy || (action === "abandon" ? !canAbandon : !canRollback)) return;
    const expected = generation.current;
    setActionBusy(true);
    setStatusError(null);
    try {
      if (action === "abandon") {
        const { migration } = await api.abandonManagedCandidate(instance.id, visibleSelected.id);
        if (migration.id !== visibleSelected.id || migration.instanceId !== instance.id || migration.state !== "rolled_back") {
          throw new Error("未获证实的撤销结果，请重新读取迁移状态。");
        }
      } else {
        if (!expectedReceiptId) return;
        const { operation } = await api.rollbackPublishedMigration(instance.id, visibleSelected.id, expectedReceiptId);
        const id = operation.id;
        let current = operation;
        for (let attempt = 0; ; attempt++) {
          if (expected !== generation.current) return;
          if (!id || current.id !== id || current.instanceId !== instance.id || current.kind !== "migration.rollback-published") {
            throw new Error("回滚操作响应与当前实例不匹配。");
          }
          if (current.state === "succeeded") {
            const result = current.result;
            if (result?.instanceId !== instance.id || result.migrationId !== visibleSelected.id ||
                !result.receiptId || !UUID_RE.test(result.receiptId) || result.receiptId === expectedReceiptId) {
              throw new Error("未获证实的回滚结果，请重新读取迁移状态。");
            }
            break;
          }
          if (current.state === "failed" || current.state === "cancelled") {
            throw new Error(current.error?.message ?? "回滚未完成，请重新读取迁移状态。");
          }
          if (attempt >= 150) throw new Error("回滚仍在处理，请重新读取迁移状态。");
          await new Promise(resolve => window.setTimeout(resolve, 800));
          if (expected !== generation.current) return;
          current = (await api.getOperation(id)).operation;
        }
      }
      if (expected !== generation.current) return;
      setAction(null);
      setActionBusy(false);
      reload();
      if (action === "rollback") onRolledBack?.();
      await loadStatus(visibleSelected);
    } catch (caught) {
      if (expected === generation.current) {
        setAction(null);
        setStatus(null);
        setStatusError(caught);
      }
    } finally {
      if (expected === generation.current) setActionBusy(false);
    }
  }

  async function loadStatus(migration: MigrationRecord) {
    const myGeneration = ++generation.current;
    const expectedInstanceId = instance.id;
    setAction(null);
    setSelected(migration);
    setStatus(null);
    setStatusError(null);
    setLegacy404(false);
    setStatusLoading(true);
    try {
      const raw = await api.getMigrationPublicationStatus(expectedInstanceId, migration.id);
      if (myGeneration !== generation.current) return; // newer card/close/instance switch won
      const validated = assertPublicationEnvelope(raw, expectedInstanceId, migration.id);
      if (myGeneration !== generation.current) return;
      setStatus(validated);
    } catch (caught) {
      if (myGeneration !== generation.current) return;
      if (caught instanceof ApiError && caught.status === 404) setLegacy404(true);
      else setStatusError(caught);
    } finally {
      if (myGeneration === generation.current) setStatusLoading(false);
    }
  }

  function close() {
    if (actionBusy) return;
    generation.current += 1;
    setAction(null);
    setSelected(null);
    setStatus(null);
    setStatusError(null);
    setLegacy404(false);
    setStatusLoading(false);
  }

  return (
    <div>
      {managedPublish?.available ? (
        <MigrationPublishForm key={instance.id} api={api} instance={instance} targetVersions={managedPublish.targetVersions}
          onPublished={() => { reload(); onPublished?.(); }} />
      ) : null}
      <div className="components__toolbar">
        <span className="section-hint">查看迁移记录与发布状态。</span>
        <Button variant="ghost" onClick={reload}>刷新</Button>
      </div>
      {state.status === "loading" ? <Spinner label="读取迁移候选" /> : null}
      {state.status === "error" ? <ErrorState error={state.error} onRetry={reload} compact /> : null}
      {state.status === "success" && (state.data?.items.length ?? 0) === 0 ? (
        <EmptyState title="暂无迁移候选" description="迁移需显式准备（目标 artifact + 兼容检查）；不创建假候选。" />
      ) : null}
      {state.data?.items.length ? (
        <table className="table">
          <thead><tr><th>迁移 ID</th><th>从</th><th>到</th><th>状态</th><th>试运行</th><th>创建</th><th>发布状态</th></tr></thead>
          <tbody>
            {state.data.items.map((m) => (
              <tr key={m.id}><td className="mono">{m.id.slice(0, 12)}…</td><td>{m.fromCore ?? "—"} {m.fromMcVersion ?? ""}</td><td>{m.toCore ?? "—"} {m.toMcVersion ?? ""}</td><td>{m.state ?? "—"}</td><td>{m.trialState ?? "—"}</td><td>{formatRelative(m.createdAtMs)}</td><td><Button variant="ghost" disabled={actionBusy} onClick={() => void loadStatus(m)}>查看发布状态</Button></td></tr>
            ))}
          </tbody>
        </table>
      ) : null}

      {visibleSelected ? (
        <section className="ai-pane" aria-label="迁移发布状态">
          <div className="components__toolbar">
            <h2 className="section-title">发布状态（只读元数据）</h2>
            <Button variant="ghost" disabled={actionBusy} onClick={close}>关闭</Button>
          </div>
          <p className="section-hint">
            迁移 {visibleSelected.id}：仅后端数据库元数据投影；<strong>不哈希/校验 JAR 或文件字节</strong>，不读取/暴露路径，不代表可 trial/publish/已切换。
          </p>
          {statusLoading ? <Spinner label="读取发布状态" /> : null}
          {statusError && !action ? <ErrorState error={statusError} compact onRetry={() => void loadStatus(visibleSelected)} /> : null}
          {legacy404 ? (
            <Banner tone="info">
              当前后端未提供 publication-status（404，legacy 兼容）。原迁移记录继续显示为只读；不隐藏已有记录、不推断发布状态、不自动 trial/publish/recover。
            </Banner>
          ) : null}
          {status ? (
            <>
              <Banner tone={WARN_STATUS.has(status.status) ? "warning" : "info"}>
                状态：{publicationStatusLabel(status.status)}
                {status.reasonCode ? ` · 原因：${publicationReasonLabel(status.reasonCode)}` : ""}
                {status.phase ? ` · 阶段：${publicationPhaseLabel(status.phase)}` : ""}
              </Banner>
              <p className="field-hint">
                metadataOnly={boolText(status.metadataOnly)} · notGuarantee={boolText(status.notGuarantee)} ·
                coreHashed={boolText(status.summary.coreHashed)} · pathsExposed={boolText(status.summary.pathsExposed)} ·
                publishPermission={boolText(status.summary.publishPermission)} · diagnosticOnly={boolText(status.summary.diagnosticOnly)}
              </p>
              <ul className="plan__warnings">
                {status.checks.map((c) => <li key={c.code}>{c.ok ? "✓" : "✗"} {safeCode(c.code) ? c.code : "未知检查项"}{c.ok ? "" : `（${publicationReasonLabel(c.reasonCode)}）`}</li>)}
              </ul>
              <dl className="facts-grid">
                <div className="fact"><dt>activeReceiptMatched</dt><dd>{boolText(status.summary.activeReceiptMatched)}</dd></div>
                <div className="fact"><dt>trialReady</dt><dd>{boolText(status.summary.trialReady)}</dd></div>
                <div className="fact"><dt>trialFresh</dt><dd>{boolText(status.summary.trialFresh)}</dd></div>
                <div className="fact"><dt>localCoreProof</dt><dd>{boolText(status.summary.localCoreProof)}</dd></div>
                <div className="fact"><dt>actionRequired</dt><dd>{typeof status.summary.actionRequired === "string" ? status.summary.actionRequired : "—"}</dd></div>
              </dl>
              {canAbandon ? (
                <Button variant="secondary" onClick={() => setAction("abandon")} disabled={actionBusy}>撤销未启动候选</Button>
              ) : canRollback ? (
                <Button variant="secondary" onClick={() => setAction("rollback")} disabled={actionBusy}>回滚已发布迁移</Button>
              ) : WARN_STATUS.has(status.status) ? (
                <p className="field-hint">
                  此状态仅作诊断提示，不提供自动恢复/发布按钮；请按运行手册人工处理，界面不会自行 trial/publish/recover。
                </p>
              ) : null}
            </>
          ) : null}
        </section>
      ) : null}
      <Dialog open={action === "abandon" ? canAbandon : action === "rollback" && canRollback} destructive
        title={action === "rollback" ? "回滚已发布迁移" : "撤销未启动候选"}
        description={action === "rollback"
          ? "回滚会原位恢复旧核心、旧世界和配置。目标核心目录及它运行期间写入的数据会保留。后端会检查两棵目录及停服记录。"
          : "后端会重新核对源目录及进程状态，再决定能否安全撤销。"}
        onClose={() => { if (!actionBusy) setAction(null); }}
        footer={<>
          <Button variant="secondary" disabled={actionBusy} data-cancel="true" onClick={() => setAction(null)}>取消</Button>
          <Button variant="danger" disabled={actionBusy} onClick={() => void confirmAction()}>
            {actionBusy ? "处理中…" : action === "rollback" ? "确认回滚迁移" : "确认撤销候选"}
          </Button>
        </>}>
        {statusError ? <ErrorState error={statusError} compact /> : null}
      </Dialog>
    </div>
  );
}
