import "./archive.css";
import { useEffect, useRef, useState } from "react";
import { BackupDestinationError, exportBackup, type BackupProgress } from "./backup-export";
import type { ApiClient } from "../../api/client";
import type { BackupCategory, BackupDeleteProtectionReason, BackupRecord, InstanceDetail, Meta, OperationRecord, WorldRecord } from "../../api/types";
import { useAsync } from "../../app/hooks";
import { ApiError } from "../../api/errors";
import { Banner, Button, EmptyState, ErrorState, Spinner, formatBytes, formatRelative } from "../../components/primitives";
import { Dialog } from "../../components/dialog";
import { SchedulesPanel } from "../schedules/SchedulesPanel";
import { ScheduledCleanupDialog } from "./ScheduledCleanupDialog";
import { RestoreBackupDialog } from "./RestoreBackupDialog";
import { useBackupHistory } from "./useBackupHistory";
import { BackupRate } from "./BackupRate";

const TERMINAL_OPERATION_STATES = new Set(["succeeded", "failed", "cancelled"]);
const VERIFY_SAMPLE_LIMIT = 20;
type VerifyMode = "sample" | "full";
type VerifySummary = {
  mode: VerifyMode;
  ok: boolean;
  checkedCount: number;
  fileCount: number;
  missingCount: number;
  mismatchCount: number;
  manifestShaMatch: boolean;
  manifestHashMatch: boolean;
  dataOk: boolean;
};
type VerifyRowState = {
  status: "checking" | "ok" | "failed" | "unknown";
  mode: VerifyMode;
  summary?: VerifySummary;
  error?: string;
};

function verifyErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "FORBIDDEN" || error.status === 403) return "需要操作权限才能校验备份。";
    return error.message;
  }
  return (error as Error)?.message ?? "校验请求失败";
}

function verifyModeLabel(mode: VerifyMode | undefined): string {
  return mode === "full" ? "完整" : "抽样";
}

type ParsedVerify =
  | { kind: "ok"; summary: VerifySummary }
  | { kind: "failed"; summary: VerifySummary }
  | { kind: "invalid"; error: string };

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * 严格解析 verify 响应：仅有 ok:true 不足以显示“通过”。
 * 成功必须同时满足布尔字段齐全且为 true、missing/mismatches 数组存在且为空、
 * 计数为非负安全整数、checkedCount<=fileCount，且 full 模式 checkedCount===fileCount。
 * 矛盾/不完整响应统一转 unknown（绝不显示通过）。
 */
function parseVerifyResult(result: unknown, mode: VerifyMode): ParsedVerify {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return { kind: "invalid", error: "校验响应无效：响应必须为对象。" };
  }
  const r = result as Record<string, unknown>;
  if (typeof r.ok !== "boolean") return { kind: "invalid", error: "校验响应无效：ok 必须为布尔值。" };
  if (typeof r.manifestShaMatch !== "boolean") return { kind: "invalid", error: "校验响应无效：manifestShaMatch 必须为布尔值。" };
  if (typeof r.manifestHashMatch !== "boolean") return { kind: "invalid", error: "校验响应无效：manifestHashMatch 必须为布尔值。" };
  if (typeof r.dataOk !== "boolean") return { kind: "invalid", error: "校验响应无效：dataOk 必须为布尔值。" };
  if (!Array.isArray(r.missing)) return { kind: "invalid", error: "校验响应无效：missing 必须为数组。" };
  if (!Array.isArray(r.mismatches)) return { kind: "invalid", error: "校验响应无效：mismatches 必须为数组。" };
  if (!isNonNegativeSafeInt(r.checkedCount)) return { kind: "invalid", error: "校验响应无效：checkedCount 必须为非负安全整数。" };
  if (!isNonNegativeSafeInt(r.fileCount)) return { kind: "invalid", error: "校验响应无效：fileCount 必须为非负安全整数。" };
  if (r.checkedCount > r.fileCount) return { kind: "invalid", error: "校验响应无效：checkedCount 不能大于 fileCount。" };
  const summary: VerifySummary = {
    mode,
    ok: r.ok === true,
    checkedCount: r.checkedCount,
    fileCount: r.fileCount,
    missingCount: r.missing.length,
    mismatchCount: r.mismatches.length,
    manifestShaMatch: r.manifestShaMatch,
    manifestHashMatch: r.manifestHashMatch,
    dataOk: r.dataOk,
  };
  if (r.ok) {
    if (!summary.manifestShaMatch || !summary.manifestHashMatch || !summary.dataOk) {
      return { kind: "invalid", error: "校验响应矛盾：ok=true 但 manifest/data 检查存在 false。" };
    }
    if (summary.missingCount > 0 || summary.mismatchCount > 0) {
      return { kind: "invalid", error: "校验响应矛盾：ok=true 但 missing/mismatches 非空。" };
    }
    if (mode === "full" && summary.checkedCount !== summary.fileCount) {
      return { kind: "invalid", error: "校验响应无效：完整校验的 checkedCount 必须等于 fileCount。" };
    }
    return { kind: "ok", summary };
  }
  if (summary.manifestShaMatch && summary.manifestHashMatch && summary.dataOk && summary.missingCount === 0 && summary.mismatchCount === 0) {
    return { kind: "invalid", error: "校验响应矛盾：ok=false 但 manifest/data 均通过且没有 missing/mismatches。" };
  }
  return { kind: "failed", summary };
}
type ArchiveWorldSnapshot = {
  id?: string | null;
  relPath?: string | null;
  levelName?: string | null;
  dataVersion?: number | null;
  versionName?: string | null;
};
type ArchiveBackup = BackupRecord & {
  world?: ArchiveWorldSnapshot | null;
  worldCapture?: string | null;
  metadataSchema?: string | null;
  manifest?: { totalBytes?: number | null; fileCount?: number | null } | null;
  gameVersion?: string | null;
  completedAtMs?: number | null;
  source?: "imported";
  consistency?: string | null;
  error?: { code?: string | null; message?: string | null } | null;
  core?: { type?: string | null; version?: string | null; loader?: string | null; loaderVersion?: string | null } | null;
};

const backupCategories: Record<BackupCategory, string> = { manual: "手动备份", scheduled: "自动备份", imported: "导入", pre_restore: "恢复前保全", pre_upgrade: "升级前保全", post_stop: "停服备份", unknown: "来源未记录" };

function backupCategory(backup: ArchiveBackup): string {
  return backup.category ?? (backup.source === "imported" ? "imported" : backup.kind ?? "");
}

function backupStatus(backup: ArchiveBackup): string {
  if (backup.state === "failed") return "备份失败";
  if (backup.state === "creating") return "创建中";
  if (backup.state === "deleting") return "删除中";
  if (backup.state !== "ready") return "不可用";
  if (backup.consistency === "quiesced") return "在线备份";
  if (backup.consistency === "stopped") return "停服备份";
  return "一致性未记录";
}

function protectionReason(reason: unknown): BackupDeleteProtectionReason | null {
  return reason === "latest" || reason === "pre-restore" || reason === "referenced-by-restore" ? reason : null;
}

function backupProtection(backup: BackupRecord | null) {
  if (backup?.state !== "ready") return null;
  if (backup.kind === "pre_restore") return "pre-restore";
  return protectionReason(backup?.deleteProtection?.reason);
}

function protectionMessage(reason: BackupDeleteProtectionReason | "unknown", backup: BackupRecord) {
  switch (reason) {
    case "pre-restore":
      return { title: "恢复前保全受保护", next: "请保留这份恢复前的备份。如需另存一份，可下载备份。" };
    case "referenced-by-restore":
      return { title: "已有恢复记录引用这份备份", next: "请保留这份备份以供追溯。如需另存一份，可下载备份。" };
    case "latest":
      return backup.worldId
        ? { title: "该世界最新的可用备份", next: "在上方为同一世界创建一份新备份，完成后再查看此备份能否删除。" }
        : { title: "当前最新的可用备份", next: "此历史备份没有关联到可识别的世界，请保留或下载。" };
    case "unknown":
      return { title: "此备份当前受保护", next: "刷新备份后查看保护原因。" };
  }
}

function backupTotalBytes(backup: ArchiveBackup): number | null {
  // New snapshot view: manifest.totalBytes. Keep sizeBytes compatibility for older fixtures.
  const fromManifest = backup.manifest?.totalBytes;
  if (typeof fromManifest === "number" && Number.isFinite(fromManifest) && fromManifest >= 0) return fromManifest;
  const compat = backup.sizeBytes;
  if (typeof compat === "number" && Number.isFinite(compat) && compat >= 0) return compat;
  return null;
}

const operationStatus: Record<string, string> = {
  queued: "等待开始", running: "正在处理", succeeded: "已完成", failed: "失败", cancelled: "已取消",
};
const operationPhase: Record<string, string> = {
  scan: "读取世界", verify: "校验文件", pre_restore: "备份当前世界", copy: "复制文件", swap: "替换世界",
};
function exactTime(ms: number | null | undefined) {
  return ms != null ? new Date(ms).toLocaleString("zh-CN", { dateStyle: "short", timeStyle: "short" }) : "时间未记录";
}

type ArchiveProps = {
  restoreBlocked?: boolean;
  onRestoreChange?: () => void;
  api: ApiClient;
  meta: Meta | null;
  instance: InstanceDetail;
  onNotify: (message: string) => void | (() => void);
};

export function ArchivePanel(props: ArchiveProps) {
  return <ArchiveWorkflow key={props.instance.id} {...props} />;
}

function ArchiveWorkflow({ api, meta, instance, onNotify, restoreBlocked = false, onRestoreChange }: ArchiveProps) {
  const backupsEnabled = meta?.capabilities.backups === true;
  const schedulesEnabled = meta?.capabilities.schedules?.save === true || (backupsEnabled && meta?.capabilities.schedules?.snapshot === true);
  const [view, setView] = useState<"archives" | "schedules">("archives");
  const [worlds, reloadWorlds] = useAsync<{ items: WorldRecord[] }>(() => backupsEnabled ? api.listWorlds(instance.id) : Promise.resolve({ items: [] }), [api, instance.id, backupsEnabled]);
  const [targetId, setTargetId] = useState("");
  const [op, setOp] = useState<OperationRecord | null>(null);
  const [opLabel, setOpLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [savingBackup, setSavingBackup] = useState<string | null>(null);
  const exporting = useRef<{ controller: AbortController; finishing: boolean } | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<(BackupProgress & { cancelling?: boolean }) | null>(null);
  const [downloadError, setDownloadError] = useState<{ id: string; error: unknown } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [restore, setRestore] = useState<BackupRecord | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<ArchiveBackup | null>(null);
  const [deleteConflict, setDeleteConflict] = useState<BackupDeleteProtectionReason | "unknown" | null>(null);
  const [deleteError, setDeleteError] = useState<unknown>(null);
  const [deleteReview, reloadDeleteReview] = useAsync(async () => {
    if (!deleting) return null;
    const { snapshot } = await api.getBackup(instance.id, deleting.id);
    if (snapshot.id !== deleting.id || snapshot.instanceId !== instance.id) throw new Error("找不到当前实例的这份备份");
    return { selected: deleting, snapshot };
  }, [api, instance.id, deleting]);
  const reviewedBackup = deleteReview.status === "success" && deleteReview.data?.selected === deleting
    && deleteReview.data.snapshot.instanceId === instance.id ? deleteReview.data.snapshot : null;
  const blockedBy = deleteConflict ?? backupProtection(reviewedBackup ?? deleting);
  const canRemove = reviewedBackup?.state === "ready" && !blockedBy;
  const [importFile, setImportFile] = useState<File | null>(null);
  const [category, setCategory] = useState<BackupCategory | "all">("all");
  const [historyWorld, setHistoryWorld] = useState("");
  const [cleaning, setCleaning] = useState(false);
  const canClean = backupsEnabled && meta?.capabilities.scheduledCleanup === true && meta.canOperateInstances !== false && !restoreBlocked;
  const backups = useBackupHistory(api, instance.id, backupsEnabled, historyWorld, category);
  const importInput = useRef<HTMLInputElement>(null);
  const protectionNotice = useRef<HTMLElement>(null);
  useEffect(() => {
    if (deleteConflict) protectionNotice.current?.focus();
  }, [deleteConflict]);
  const stopped = instance.state === "stopped";
  const running = instance.state === "running";
  const shutdownOnly = instance.saveRestriction === "folia-shutdown-only";
  const saveHint = "Folia 1.21.4 #6 不支持手动或定时保存。请正常停服，确认世界保存后再备份。";
  const canSave = meta?.capabilities.actions?.save === true && running && !shutdownOnly;
  const canQueryHot = backupsEnabled && running && !shutdownOnly;
  const [hotCapability] = useAsync(async () => {
    const instanceId = instance.id;
    if (!canQueryHot) return { instanceId, hotBackup: false };
    try {
      const { hotBackup } = await api.getInstanceStorageCapabilities(instanceId);
      return { instanceId, hotBackup: hotBackup === true };
    } catch {
      return { instanceId, hotBackup: false };
    }
  }, [api, instance.id, canQueryHot]);
  const hot = canQueryHot && hotCapability.data?.instanceId === instance.id && hotCapability.data.hotBackup;
  const deletionMessage = deleting && blockedBy ? protectionMessage(blockedBy, deleting) : null;
  let deletionNextStep = deletionMessage?.next;
  if (blockedBy === "latest" && deleting?.worldId && worlds.status === "success") {
    if (!worlds.data?.items.some(item => item.id === deleting.worldId && item.present !== false)) {
      deletionNextStep = "当前未识别到对应世界。请保留这份历史备份，或下载另存。";
    } else if (!stopped && !hot) {
      deletionNextStep = "先停服，再为同一世界创建一份新备份。完成后可重新检查这份备份。";
    }
  }
  const currentWorlds = worlds.status === "success" ? (worlds.data?.items ?? []).filter(item => item.present !== false) : [];
  const selectedWorld = currentWorlds.length === 1 ? currentWorlds[0] : currentWorlds.find(item => item.id === targetId);
  const canCreate = Boolean(selectedWorld && (stopped || hot));
  const backupRows = backups.items as ArchiveBackup[];
  const [verifyMode, setVerifyMode] = useState<VerifyMode>("sample");
  const [verifyStates, setVerifyStates] = useState<Record<string, VerifyRowState>>({});
  const active = useRef(false);
  const dismissPreviousExport = useRef<(() => void) | null>(null);
  const verifyTokens = useRef(new Map<string, number>());
  const verifyTokenSeq = useRef(0);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      if (!exporting.current?.finishing) exporting.current?.controller.abort();
    };
  }, []);
  const notify = (message: string) => active.current ? onNotify(message) : undefined;
  const verifyKey = (backupId: string) => `${instance.id}:${backupId}`;

  function refreshBackups() {
    backups.refresh();
  }

  async function poll(id: string, label: string, reportError: (error: unknown) => void = setError): Promise<"succeeded" | "failed" | "cancelled" | "unknown"> {
    for (let i = 0; i < 60; i += 1) {
      await new Promise((r) => setTimeout(r, 750));
      if (!active.current) return "unknown";
      let p: { operation: OperationRecord };
      try {
        p = await api.getOperation(id);
      } catch (caught) {
        reportError(new Error(`暂时无法确认${label}进度。请在任务中查看结果。`));
        return "unknown";
      }
      if (!active.current) return "unknown";
      setOp(p.operation);
      if (TERMINAL_OPERATION_STATES.has(p.operation.state)) {
        if (p.operation.state === "succeeded") notify(`${label}完成`);
        else if (p.operation.state === "failed") reportError(new Error(`${label}失败。请在任务中查看原因。`));
        else notify(`${label}已取消`);
        return p.operation.state as "succeeded" | "failed" | "cancelled";
      }
      // queued / running / 其它非终态：继续轮询，绝不提前展示成功。
    }
    reportError(new Error(`${label}仍未确认完成。请在任务中查看结果。`));
    return "unknown";
  }
  async function create() {
    if (!selectedWorld || !canCreate || busy) return;
    setBusy(true); setError(null); setOp(null); setOpLabel("备份");
    try {
      const r = await api.createBackup(instance.id, hot
        ? { worldId: selectedWorld.id, kind: "manual", mode: "hot" }
        : { worldId: selectedWorld.id, worldRelPath: selectedWorld.relPath, mode: "auto" });
      setOp(r.operation);
      const result = await poll(r.operation.id, "备份");
      if (result === "succeeded") refreshBackups();
    } catch (e) {
      if (e instanceof ApiError && e.code === "STORAGE_QUIESCE_UNSUPPORTED") {
        setError(new Error("当前实例无法在线备份，请停服后创建快照。"));
      } else setError(e);
    }
    finally { setBusy(false); }
  }
  async function doRestore(revision: string) {
    if (!restore || busy || restoreBlocked || !stopped) return;
    setBusy(true); setRestoreError(null); setOpLabel("恢复");
    try {
      const r = await api.restoreBackup(instance.id, restore.id, revision);
      if (active.current) onRestoreChange?.();
      setOp(r.operation);
      const result = await poll(r.operation.id, "恢复", () => {
        setRestoreError("恢复未完成。请在任务中核对结果，再重新检查恢复方案。");
      });
      if (result === "succeeded") { setRestore(null); refreshBackups(); reloadWorlds(); }
    } catch (failure) {
      const code = failure instanceof ApiError ? failure.code : null;
      const message = code === "STORAGE_RESTORE_REVIEW_CHANGED" || code === "STORAGE_RESTORE_VERSION_INCOMPATIBLE"
        ? "世界或版本已变化，请重新检查恢复方案。"
        : code === "STORAGE_RESTORE_RECOVERY_REQUIRED" ? "上次恢复尚未确认，请到实例概览检查。"
        : code === "INSTANCE_RUNNING" ? "请确认实例已停止，再重新检查。"
        : "无法开始恢复。请检查实例状态，再重新检查恢复方案。";
      setRestoreError(message);
    } finally {
      setBusy(false);
      if (active.current) onRestoreChange?.();
    }
  }

  async function runAction(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try { await action(); }
    catch (caught) { setError(caught); }
    finally { setBusy(false); }
  }

  async function saveNow() {
    if (!canSave) return;
    await runAction(async () => {
      const response = await api.saveWorld(instance.id);
      if (response.result?.saved !== true) throw new Error("游戏保存状态未知");
      notify("游戏已确认保存");
    });
  }

  async function upload() {
    if (!selectedWorld || !importFile) return;
    await runAction(async () => {
      await api.importBackup(instance.id, selectedWorld.id, importFile);
      if (importInput.current) importInput.current.value = "";
      setImportFile(null);
      setCategory("imported");
      setHistoryWorld(selectedWorld.id);
      refreshBackups();
      notify("备份已导入历史。需要时可手动恢复。");
    });
  }

  function transferLabel(transfer: BackupProgress & { cancelling?: boolean }) {
    if (transfer.cancelling) return "正在取消…";
    if (transfer.finishing) return "正在完成保存…";
    if (transfer.control?.state === "pausing") return "正在暂停…";
    if (transfer.control?.state === "paused") return "已暂停 · 保留在当前页面";
    if (transfer.control?.state === "checking") return "正在核对已接收的部分";
    if (transfer.reconnect) {
      const { attempt, delay } = transfer.reconnect;
      return delay ? `连接中断，${delay} 秒后重连（${attempt}/2）` : `正在核对已接收的部分（${attempt}/2）`;
    }
    if (transfer.resumedFrom) return "续传中 · 已接收";
    return transfer.received ? "已接收" : "正在准备备份…";
  }

  async function download(backup: ArchiveBackup, browser = false) {
    if (exporting.current) return;
    await runAction(async () => {
      const operation = { controller: new AbortController(), finishing: false };
      exporting.current = operation;
      dismissPreviousExport.current?.();
      dismissPreviousExport.current = null;
      setSavingBackup(backup.id);
      setDownloadError(null);
      setDownloadProgress(null);
      let resumed = 0;
      try {
        const result = await exportBackup(api, instance.id, backup.id, {
          signal: operation.controller.signal, browser,
          update(progress) {
            if (!active.current || operation.controller.signal.aborted || exporting.current !== operation) return;
            operation.finishing = progress.finishing;
            resumed = progress.resumedFrom ?? 0;
            setDownloadProgress(progress);
          },
        });
        const message = result === "saved" ? "备份已保存" : result === "cancelled" ? "已取消保存备份" : "已开始浏览器下载";
        const dismiss = notify(result !== "cancelled" && resumed ? `${message}，续传复用了 ${formatBytes(resumed)}` : message);
        if (typeof dismiss === "function") dismissPreviousExport.current = dismiss;
      } catch (failure) {
        if (active.current) setDownloadError({ id: backup.id, error: failure });
      } finally {
        exporting.current = null;
        if (active.current) {
          setSavingBackup(null);
          setDownloadProgress(null);
        }
      }
    });
  }

  function cancelDownload() {
    const op = exporting.current;
    if (op && !op.finishing && !op.controller.signal.aborted) {
      op.controller.abort();
      setDownloadProgress(progress => progress ? { ...progress, cancelling: true } : null);
    }
  }

  function openDelete(backup: ArchiveBackup) {
    setDeleteConflict(null);
    setDeleteError(null);
    setDeleting({ ...backup });
  }

  async function remove() {
    if (!deleting || !canRemove || busy) return;
    setBusy(true);
    setDeleteError(null);
    try {
      const result = await api.deleteBackup(instance.id, deleting.id);
      if (result.deleted !== true) throw new Error("备份删除状态未知");
      setDeleting(null);
      refreshBackups();
      notify("备份已删除");
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "STORAGE_SNAPSHOT_PROTECTED") {
        setDeleteConflict(protectionReason(caught.details?.reason) ?? "unknown");
        refreshBackups();
      } else {
        setDeleteError(caught);
        reloadDeleteReview();
      }
    } finally {
      setBusy(false);
    }
  }

  async function verifyBackup(backup: ArchiveBackup) {
    const backupId = backup.id;
    const instanceAtStart = instance.id;
    const key = `${instanceAtStart}:${backupId}`;
    const mode = verifyMode;
    const token = ++verifyTokenSeq.current;
    verifyTokens.current.set(`${instanceAtStart}:${backupId}`, token);
    setVerifyStates((prev) => ({ ...prev, [key]: { status: "checking", mode } }));
    const sample = mode === "full" ? null : VERIFY_SAMPLE_LIMIT;
    try {
      const result = await api.verifyBackup(instanceAtStart, backupId, { sample });
      // 实例已切换或同一 backup 已有更新请求：丢弃旧结果，不落到新实例/新请求上。
      if (!active.current) return;
      if ((verifyTokens.current.get(`${instanceAtStart}:${backupId}`) ?? 0) !== token) return;
      const parsed = parseVerifyResult(result, mode);
      if (parsed.kind === "invalid") {
        setVerifyStates((prev) => ({ ...prev, [key]: { status: "unknown", mode, error: parsed.error } }));
        return;
      }
      setVerifyStates((prev) => ({ ...prev, [key]: { status: parsed.kind === "ok" ? "ok" : "failed", mode, summary: parsed.summary } }));
    } catch (caught) {
      if (!active.current) return;
      if ((verifyTokens.current.get(`${instanceAtStart}:${backupId}`) ?? 0) !== token) return;
      setVerifyStates((prev) => ({ ...prev, [key]: { status: "unknown", mode, error: verifyErrorMessage(caught) } }));
    }
  }

  const navigation = schedulesEnabled ? <nav className="archive-navigation" aria-label="存档功能">
    <button type="button" aria-pressed={view === "archives"} disabled={busy} onClick={() => setView("archives")}>备份与恢复</button>
    <button type="button" aria-pressed={view === "schedules"} disabled={busy} onClick={() => { setImportFile(null); setView("schedules"); }}>定时计划</button>
  </nav> : null;

  if (view === "schedules" && schedulesEnabled) return <div className="archive">
    {navigation}
    <SchedulesPanel api={api} meta={meta} instance={instance} onNotify={notify} worlds={currentWorlds} onCleanup={canClean ? refreshBackups : undefined} />
  </div>;

  if (!backupsEnabled) return <div className="archive">
    {navigation}
    <section className="archive-section">
      <h2>存档操作</h2>
      <p className="field-hint">当前环境未启用备份。</p>
      {shutdownOnly ? <p className="field-hint">{saveHint}</p> : null}
      {meta?.capabilities.actions?.save ? <Button disabled={!canSave || busy} onClick={() => void saveNow()}>立即保存</Button> : null}
      {error ? <ErrorState error={error} compact /> : null}
    </section>
  </div>;

  return (
    <div className="archive">
      {navigation}
      {restoreBlocked ? <Banner tone="warning">上次世界恢复尚未确认。请保留现场文件，并到实例概览核对结果。</Banner> : null}
      <section className="archive-section" aria-labelledby="archive-actions">
        <header className="archive-section__header">
          <div>
            <h2 id="archive-actions">存档操作</h2>
            <p className="field-hint">{shutdownOnly ? saveHint : stopped ? "服务器已停止，可以备份当前世界。" : hot
              ? "服务器运行中，可以创建在线备份。" : "可在游戏运行时保存。请停服后再创建备份。"}</p>
          </div>
        </header>
        {worlds.status === "loading" ? <Spinner label="读取世界" /> : null}
        {worlds.status === "error" ? <ErrorState error={worlds.error} onRetry={reloadWorlds} compact /> : null}
        {worlds.status === "success" && !currentWorlds.length ? <p className="field-hint">当前未找到可以备份的世界。</p> : null}
        {currentWorlds.length === 1 && selectedWorld ? <p className="archive-target">
          <span>目标世界</span><strong>{selectedWorld.levelName ?? selectedWorld.relPath}</strong>
        </p> : null}
        {currentWorlds.length > 1 ? <fieldset className="archive-worlds">
          <legend>选择目标世界</legend>
          <div className="archive-worlds__choices">{currentWorlds.map(world => <label key={world.id} className="archive-worlds__choice">
            <input type="radio" name="world" aria-label={`选择世界 ${world.relPath}`} checked={selectedWorld?.id === world.id} disabled={busy} onChange={() => setTargetId(world.id)} />
            <span>{world.levelName ?? world.relPath}{world.levelName && world.relPath !== world.levelName ? <small>{world.relPath}</small> : null}</span>
          </label>)}</div>
        </fieldset> : null}
        <div className="archive-actions">
          <Button variant="primary" onClick={() => void create()} disabled={!canCreate || busy}>{hot ? "创建在线备份" : "创建停服备份"}</Button>
          {meta?.capabilities.actions?.save ? <Button onClick={() => void saveNow()} disabled={!canSave || busy} title={shutdownOnly ? saveHint : "请求服务器把当前游戏进度写入世界"}>立即保存</Button> : null}
        </div>
        <details className="archive-details">
          <summary>导入备份文件</summary>
          <p className="field-hint">选择曾导出的 .tar.gz 备份。导入后可在历史中预检并恢复。</p>
          <div className="archive-actions archive-import">
            <label className="field"><span className="field__label">选择备份文件</span>
              <input ref={importInput} type="file" accept=".tar.gz,application/gzip" onChange={event => setImportFile(event.target.files?.[0] ?? null)} disabled={busy} />
            </label>
            <Button onClick={() => void upload()} disabled={!selectedWorld || !importFile || busy}>导入备份</Button>
          </div>
        </details>
        {op ? <p className="archive-operation" role="status">{opLabel} · {operationStatus[op.state] ?? "等待确认"}
          {op.progress?.phase && operationPhase[op.progress.phase] ? ` · ${operationPhase[op.progress.phase]}` : ""}
        </p> : null}
        {error ? <ErrorState error={error} compact /> : null}
      </section>
      <section className="archive-section" aria-labelledby="archive-history">
        <header className="archive-section__header">
          <h2 id="archive-history">备份历史</h2>
          <div className="archive-actions">
            {canClean ? <Button disabled={busy || !!savingBackup || !worlds.data?.items.length}
              onClick={() => setCleaning(true)}>清理自动备份…</Button> : null}
            <Button variant="ghost" disabled={busy} onClick={refreshBackups}>刷新备份</Button>
          </div>
        </header>
        {cleaning && canClean ? <ScheduledCleanupDialog api={api} instanceId={instance.id}
          worlds={worlds.data?.items ?? []} initialWorldId={historyWorld}
          onRefresh={refreshBackups} onClose={() => setCleaning(false)} /> : null}
        <div className="archive-filters">
          <label className="field"><span className="field__label">历史世界</span>
            <select className="field__input" value={historyWorld} disabled={!!savingBackup} onChange={event => setHistoryWorld(event.target.value)}>
              <option value="">全部世界</option>
              {(worlds.data?.items ?? []).map(item => <option key={item.id} value={item.id}>
                {item.levelName && item.levelName !== item.relPath ? `${item.levelName}（${item.relPath}）` : item.relPath}{item.present === false ? "（当前缺失）" : ""}
              </option>)}
            </select>
          </label>
          <label className="field"><span className="field__label">备份分类</span>
            <select className="field__input" value={category} disabled={!!savingBackup} onChange={event => setCategory(event.target.value as BackupCategory | "all")}>
              <option value="all">全部备份</option>
              {Object.entries(backupCategories).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
        </div>
        <fieldset className="archive-verify">
          <legend>校验范围</legend>
          <label className="checkline"><input type="radio" name="verify-scope" value="sample" checked={verifyMode === "sample"} onChange={() => setVerifyMode("sample")} />抽样</label>
          <label className="checkline"><input type="radio" name="verify-scope" value="full" checked={verifyMode === "full"} onChange={() => setVerifyMode("full")} />完整</label>
          <span className="field-hint">抽样最多 {VERIFY_SAMPLE_LIMIT} 个文件。</span>
        </fieldset>
          {backups.status === "loading" ? <Spinner label="读取备份" /> : null}
          {backups.status === "error" ? <ErrorState error={backups.error} onRetry={backups.refresh} compact /> : null}
          {backups.status === "success" && backupRows.length === 0 ? <EmptyState title="暂无备份" description={category === "all" && !historyWorld ? "创建或导入备份后，文件会显示在这里。" : "没有符合当前筛选条件的备份。"} /> : null}
        {backupRows.length ? <div className="archive-history-list" role="region" aria-label="备份列表">
          {backupRows.map(backup => {
            const world = backup.world;
            const core = backup.core;
            const ready = backup.state === "ready";
            const reason = backupProtection(backup);
            const protection = reason ? protectionMessage(reason, backup) : null;
            const verify = verifyStates[verifyKey(backup.id)];
            const verification = verify?.summary;
            const transfer = savingBackup === backup.id ? downloadProgress : null;
            return <article className="archive-record" key={backup.id}>
              <div className="archive-record__description">
                <h3>{world?.levelName ?? world?.relPath ?? "历史世界名称未记录"}</h3>
                {world?.relPath && world.levelName && world.levelName !== world.relPath ? <p className="field-hint">{world.relPath}</p> : null}
                <p className="archive-record__data">
                  <span>{exactTime(backup.createdAtMs)}</span>
                  <span>{formatBytes(backupTotalBytes(backup))}</span>
                  <span>{backupCategories[backupCategory(backup) as BackupCategory] ?? "来源未记录"}</span>
                </p>
                <p className="field-hint">{[
                  core?.type && [core.type, core.version?.trim() || "（核心版本未记录）", core.loader, core.loaderVersion].filter(Boolean).join(" "),
                  backup.gameVersion && `游戏 ${backup.gameVersion}`,
                  backupStatus(backup),
                ].filter(Boolean).join(" · ")}</p>
                {protection ? <p className="archive-record__protection">{protection.title}</p> : null}
                {transfer ? <div className="archive-export" role="status" aria-label="备份下载进度">
                  <span>{transferLabel(transfer)}</span>
                  {transfer.received > 0 ? <strong>{formatBytes(transfer.received)}{transfer.total != null ? " / " + formatBytes(transfer.total) : ""}</strong> : null}
                  <BackupRate progress={transfer} />
                  {transfer.total != null ? <progress max={transfer.total} value={transfer.received} aria-label="接收归档" /> : null}
                  {transfer.control?.state === "paused" && !transfer.cancelling &&
                    <small>离开此页、刷新或取消下载会清除进度。原备份会保留。</small>}
                </div> : null}
                {downloadError?.id === backup.id ? <>
                  <ErrorState error={downloadError.error} compact />
                  {downloadError.error instanceof BackupDestinationError ? <Button disabled={busy} onClick={() => void download(backup, true)}>改用浏览器下载</Button> : null}
                </> : null}
                {verify?.status === "ok" && verification ? <p className="field-hint" role="status">通过（{verifyModeLabel(verify.mode)}）· {verification.checkedCount}/{verification.fileCount} 个文件</p> : null}
                {verify?.status === "failed" && verification ? <p className="field-hint" role="status">未通过（{verifyModeLabel(verify.mode)}）· 缺失 {verification.missingCount} / 不匹配 {verification.mismatchCount}</p> : null}
                {verify?.status === "unknown" ? <p className="field-hint" role="alert">{verify.error ?? "校验结果未确认。"}</p> : null}
              </div>
              <div className="archive-record__actions">
                {transfer?.control?.state === "ready" && !transfer.cancelling &&
                  <Button onClick={transfer.control.pause}>暂停下载</Button>}
                {transfer?.control?.state === "paused" && !transfer.cancelling &&
                  <Button variant="primary" onClick={transfer.control.resume}>继续下载</Button>}
                {transfer && !transfer.finishing ?
                  <Button disabled={transfer.cancelling} onClick={cancelDownload}>{transfer.cancelling ? "正在取消…" : "取消下载"}</Button> :
                  <Button disabled={!ready || busy} onClick={() => void download(backup)}>
                    {savingBackup === backup.id ? "正在保存备份…" : "下载备份"}
                  </Button>}
                <Button disabled={!ready || busy} onClick={() => { setRestoreError(null); setRestore(backup); }}>恢复…</Button>
                <Button variant="ghost" disabled={!ready || busy || verify?.status === "checking"} onClick={() => void verifyBackup(backup)}>
                  {verify?.status === "checking" ? "校验中…" : "校验"}
                </Button>
                <Button variant="ghost" disabled={!ready || busy} onClick={() => openDelete(backup)}>
                  {protection ? "查看保护原因" : "删除…"}
                </Button>
              </div>
            </article>;
          })}
        </div> : null}
          {backups.moreError ? <ErrorState error={backups.moreError} onRetry={() => void backups.loadMore()} compact /> : null}
          {backups.nextCursor && !backups.moreError ? <Button variant="ghost" disabled={busy || backups.loadingMore} onClick={() => void backups.loadMore()}>
            {backups.loadingMore ? "正在加载…" : "加载更多备份"}
          </Button> : null}
      </section>
      {restore ? <RestoreBackupDialog key={restore.id} api={api} instance={instance} backupId={restore.id}
        blocked={restoreBlocked} busy={busy} error={restoreError} onResetError={() => setRestoreError(null)}
        onClose={() => setRestore(null)} onConfirm={doRestore} /> : null}
      <Dialog open={deleting !== null} title={blockedBy ? "备份删除保护" : "删除备份"} destructive
        description={blockedBy ? undefined : "删除后将无法从这份备份恢复。"}
        onClose={() => { if (!busy) setDeleting(null); }}
        footer={<>
          <Button onClick={() => setDeleting(null)} data-cancel="true" disabled={busy}>{blockedBy ? "关闭" : "取消"}</Button>
          {blockedBy ? null : <Button variant="danger" onClick={() => void remove()} disabled={!canRemove || busy}>确认删除</Button>}
        </>}>
        <p className="section-hint">{deleting?.world?.levelName ?? instance.name} · {formatRelative(deleting?.createdAtMs)}</p>
        {deletionMessage ? (
          <Banner tone="warning" role={deleteConflict ? "alert" : "status"}>
            <strong ref={protectionNotice} tabIndex={-1}>{deletionMessage.title}</strong>
            <p>{deletionNextStep}</p>
          </Banner>
        ) : null}
        {deleteReview.status === "loading" && !blockedBy ? <Spinner label="正在检查删除保护" /> : null}
        {deleteReview.status === "error" && !deleteConflict ? <ErrorState error={deleteReview.error} onRetry={reloadDeleteReview} compact /> : null}
        {reviewedBackup && reviewedBackup.state !== "ready" ? <Banner tone="warning">此备份当前不可删除。请刷新备份查看状态。</Banner> : null}
        {deleteError ? <ErrorState error={deleteError} compact /> : null}
      </Dialog>
    </div>
  );
}
