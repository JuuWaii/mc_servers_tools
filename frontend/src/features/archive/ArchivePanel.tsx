import { useEffect, useRef, useState } from "react";
import { exportBackup } from "./backup-export";
import type { ApiClient } from "../../api/client";
import type { BackupCategory, BackupDeleteProtectionReason, BackupRecord, InstanceDetail, Meta, OperationRecord, WorldRecord } from "../../api/types";
import { useAsync } from "../../app/hooks";
import { ApiError } from "../../api/errors";
import { Banner, Button, EmptyState, ErrorState, Spinner, formatBytes, formatRelative } from "../../components/primitives";
import { Dialog } from "../../components/dialog";
import { SchedulesPanel } from "../schedules/SchedulesPanel";
import { RestoreBackupDialog } from "./RestoreBackupDialog";
import { useBackupHistory } from "./useBackupHistory";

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
    if (error.code === "FORBIDDEN" || error.status === 403) return "需要 operate 权限；校验是 POST 请求，不是无副作用的只读 GET。";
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
  if (backup.state === "failed") return `失败${backup.error?.code ? ` · ${backup.error.code}` : ""}`;
  if (backup.state === "creating") return "创建中";
  if (backup.state === "deleting") return "删除中";
  if (backup.state !== "ready") return "不可用";
  if (backup.consistency === "quiesced") return "在线一致性";
  if (backup.consistency === "stopped") return "停服快照";
  return backup.source === "imported" ? "已导入 · 一致性未知" : "一致性未知";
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

function worldCaptureLabel(capture: string | null | undefined): string {
  if (capture === "snapshot-meta") return "快照内历史元数据";
  if (capture === "legacy-missing") return "旧快照：无历史世界元数据";
  return "历史元数据状态未知";
}

type ArchiveProps = {
  restoreBlocked?: boolean;
  onRestoreChange?: () => void;
  api: ApiClient;
  meta: Meta | null;
  instance: InstanceDetail;
  onNotify: (message: string) => void;
};

export function ArchivePanel(props: ArchiveProps) {
  return <ArchiveWorkflow key={props.instance.id} {...props} />;
}

function ArchiveWorkflow({ api, meta, instance, onNotify, restoreBlocked = false, onRestoreChange }: ArchiveProps) {
  const backupsEnabled = meta?.capabilities.backups === true;
  const [worlds, reloadWorlds] = useAsync<{ items: WorldRecord[] }>(() => backupsEnabled ? api.listWorlds(instance.id) : Promise.resolve({ items: [] }), [api, instance.id, backupsEnabled]);
  const [targetId, setTargetId] = useState("");
  const [op, setOp] = useState<OperationRecord | null>(null);
  const [busy, setBusy] = useState(false);
  const [savingBackup, setSavingBackup] = useState<string | null>(null);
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
  const backups = useBackupHistory(api, instance.id, backupsEnabled, historyWorld, category);
  const importInput = useRef<HTMLInputElement>(null);
  const protectionNotice = useRef<HTMLElement>(null);
  useEffect(() => {
    if (deleteConflict) protectionNotice.current?.focus();
  }, [deleteConflict]);
  const stopped = instance.state === "stopped";
  const running = instance.state === "running";
  const canSave = meta?.capabilities.actions?.save === true && running;
  const canQueryHot = backupsEnabled && running;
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
  const verifyTokens = useRef(new Map<string, number>());
  const verifyTokenSeq = useRef(0);

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const notify = (message: string) => { if (active.current) onNotify(message); };
  const verifyKey = (backupId: string) => `${instance.id}:${backupId}`;

  if (!backupsEnabled) return (
    <div className="archive">
      <p className="section-hint">当前环境未启用备份。</p>
      {meta?.capabilities.actions?.save ? <Button disabled={!canSave || busy} onClick={() => void saveNow()}>立即保存</Button> : null}
      {error ? <ErrorState error={error} compact /> : null}
      <SchedulesPanel api={api} meta={meta} instance={instance} onNotify={onNotify} />
    </div>
  );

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
        reportError(new Error(`${label}状态未知：查询 Operation ${id} 失败（${(caught as Error)?.message ?? "unknown"}）；不会把超时当成功。`));
        return "unknown";
      }
      if (!active.current) return "unknown";
      setOp(p.operation);
      if (TERMINAL_OPERATION_STATES.has(p.operation.state)) {
        if (p.operation.state === "succeeded") notify(`${label}完成（后端 Operation 成功）`);
        else if (p.operation.state === "failed") reportError(new Error(`${label}失败：${p.operation.error?.message ?? "unknown"}`));
        else notify(`${label}已取消（后端 Operation 终态 cancelled）`);
        return p.operation.state as "succeeded" | "failed" | "cancelled";
      }
      // queued / running / 其它非终态：继续轮询，绝不提前展示成功。
    }
    reportError(new Error(`${label}仍在进行或状态未知（Operation ${id}）；不会把轮询窗口结束当成成功。`));
    return "unknown";
  }
  async function create() {
    if (!selectedWorld || !canCreate || busy) return;
    setBusy(true); setError(null); setOp(null);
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
    setBusy(true); setRestoreError(null);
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

  async function download(backup: ArchiveBackup) {
    await runAction(async () => {
      setSavingBackup(backup.id);
      try {
        const result = await exportBackup(api, instance.id, backup.id);
        notify(result === "saved" ? "备份已保存" : result === "cancelled" ? "已取消保存备份" : "已开始浏览器下载");
      } finally {
        setSavingBackup(null);
      }
    });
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

  return (
    <div className="archive">
      {running && hot ? <Banner tone="info">本实例支持在线一致性备份。恢复前需要停服。</Banner> : null}
      {running && !hot ? <Banner tone="warning">当前实例需停服后才能备份或恢复。运行中仍可保存游戏。</Banner> : null}
      {restoreBlocked ? <Banner tone="warning">世界恢复尚未确认，请保留原世界与暂存目录，在概览核对结果。</Banner>
        : stopped ? <Banner tone="info">当前可创建一致性停服快照。启动游戏后即可手动保存。</Banner> : null}
        <section className="ai-pane">
          <h2 className="section-title">世界</h2>
          {worlds.status === "loading" ? <Spinner label="读取世界" /> : null}
          {worlds.status === "error" ? <ErrorState error={worlds.error} onRetry={reloadWorlds} compact /> : null}
          {worlds.status === "success" && currentWorlds.length === 0 ? <p className="section-hint">当前未找到可以备份的世界。</p> : null}
          {currentWorlds.length ? (
            <table className="table"><thead><tr><th>世界</th><th>levelName</th><th>版本</th><th>指纹</th><th>选择</th></tr></thead>
              <tbody>{currentWorlds.map((w) => <tr key={w.id}><td className="mono">{w.relPath}</td><td>{w.levelName ?? "—"}</td><td>{w.versionName ?? w.dataVersion ?? "—"}</td><td className="mono">{w.levelFingerprint ? `${w.levelFingerprint.slice(0, 10)}…` : "—"}</td><td><input type="radio" name="world" aria-label={`选择世界 ${w.relPath}`} checked={selectedWorld?.id === w.id} disabled={busy} onChange={() => setTargetId(w.id)} /></td></tr>)}</tbody>
            </table>
          ) : null}
          <div className="table-actions">
            {meta?.capabilities.actions?.save ? <Button onClick={() => void saveNow()} disabled={!canSave || busy}>立即保存</Button> : null}
            <Button variant="primary" onClick={() => void create()} disabled={!canCreate || busy}>{hot ? "创建在线备份" : "创建停服备份"}</Button>
          </div>
          <p className="field-hint">保存会请求游戏写盘。备份会额外创建可恢复的世界快照。</p>
          <div className="components__toolbar">
            <label className="field"><span className="field__label">选择备份文件</span>
              <input ref={importInput} type="file" accept=".tar.gz,application/gzip" onChange={event => setImportFile(event.target.files?.[0] ?? null)} disabled={busy} />
            </label>
            <Button onClick={() => void upload()} disabled={!selectedWorld || !importFile || busy}>导入备份</Button>
          </div>
          <p className="field-hint">为导入选择目标世界。经校验的备份会加入历史，覆盖世界需要另行确认。</p>
        </section>
        <section className="ai-pane">
          <h2 className="section-title">备份</h2>
          <div className="components__toolbar">
            <label className="field"><span className="field__label">历史世界</span>
              <select className="field__input" value={historyWorld} onChange={event => setHistoryWorld(event.target.value)}>
                <option value="">全部世界</option>
                {(worlds.data?.items ?? []).map(item => <option key={item.id} value={item.id}>
                  {item.levelName ?? item.relPath}{item.present === false ? "（当前缺失）" : ""}
                </option>)}
              </select>
            </label>
            <label className="field"><span className="field__label">备份分类</span>
              <select className="field__input" value={category} onChange={event => setCategory(event.target.value as BackupCategory | "all")}>
                <option value="all">全部备份</option>
                {Object.entries(backupCategories).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
            <Button variant="ghost" disabled={busy} onClick={refreshBackups}>刷新备份</Button>
          </div>
          <div className="components__toolbar" role="group" aria-label="校验范围">
            <span className="field-hint">校验范围</span>
            <label className="checkline"><input type="radio" name="verify-scope" value="sample" checked={verifyMode === "sample"} onChange={() => setVerifyMode("sample")} />抽样</label>
            <label className="checkline"><input type="radio" name="verify-scope" value="full" checked={verifyMode === "full"} onChange={() => setVerifyMode("full")} />完整</label>
            <span className="field-hint">抽样最多 {VERIFY_SAMPLE_LIMIT} 个文件；校验为 POST（需 operate 权限），后端可能确保存储目录存在，但不修改快照/世界内容；UI 只显示计数，不展示文件路径。</span>
          </div>
          {backups.status === "loading" ? <Spinner label="读取备份" /> : null}
          {backups.status === "error" ? <ErrorState error={backups.error} onRetry={backups.refresh} compact /> : null}
          {backups.status === "success" && backupRows.length === 0 ? <EmptyState title="暂无备份" description={category === "all" && !historyWorld ? "创建或导入备份后，文件会显示在这里。" : "没有符合当前筛选条件的备份。"} /> : null}
          {backupRows.length ? (
            <div className="table-wrap" role="region" aria-label="备份列表" tabIndex={0}>
              <table className="table"><thead><tr><th>时间</th><th>类型/捕获</th><th>历史世界</th><th>核心/版本</th><th>大小</th><th>ID</th><th>操作</th></tr></thead>
              <tbody>{backupRows.map((b) => {
                const world = b.world;
                const core = b.core;
                const ready = b.state === "ready";
                const reason = backupProtection(b);
                const protection = reason ? protectionMessage(reason, b) : null;
                return (
                  <tr key={b.id}>
                    <td>{formatRelative(b.createdAtMs)}</td>
                    <td>{backupCategories[backupCategory(b) as BackupCategory] ?? "—"}<br /><span className="field-hint">{backupStatus(b)}</span><br /><span className="field-hint">{worldCaptureLabel(b.worldCapture)}</span></td>
                    <td>
                      {world ? (
                        <span title={world.id ?? undefined}>
                          {world.levelName ?? "（无名称）"}<br />
                          <span className="mono">{world.relPath ?? "—"}</span><br />
                          <span className="field-hint">id {world.id ? `${world.id.slice(0, 10)}…` : "—"} · {world.versionName ?? (world.dataVersion != null ? `dataVersion ${world.dataVersion}` : "版本未知")}</span>
                        </span>
                      ) : (
                        <span title={b.worldId ?? undefined}>
                          <span className="mono">{b.worldId ? `${b.worldId.slice(0, 10)}…` : "—"}</span><br />
                          <span className="field-hint">历史元数据缺失；不回填当前世界名称</span>
                        </span>
                      )}
                    </td>
                    <td>{core?.type ?? "—"} {core?.version?.trim() || (core?.type ? "（核心版本未记录）" : "")}{core?.loader ? ` / ${core.loader}${core.loaderVersion ? ` ${core.loaderVersion}` : ""}` : ""}<br /><span className="field-hint">游戏 {b.gameVersion ?? "未知"}</span></td>
                    <td>{formatBytes(backupTotalBytes(b))}</td>
                    <td className="mono" title={b.id}>{b.id.slice(0, 10)}…</td>
                    <td>
                      <div className="table-actions">
                        <Button variant="ghost" disabled={!ready || busy || verifyStates[verifyKey(b.id)]?.status === "checking"} onClick={() => void verifyBackup(b)}>
                          {verifyStates[verifyKey(b.id)]?.status === "checking" ? "校验中…" : "校验"}
                        </Button>
                        <Button variant="ghost" disabled={!ready || busy} onClick={() => void download(b)}>
                          {savingBackup === b.id ? "正在保存备份…" : "下载备份"}
                        </Button>
                        <Button variant="ghost" disabled={!ready || busy} onClick={() => { setRestoreError(null); setRestore(b); }}>恢复…</Button>
                        <Button variant="ghost" disabled={!ready || busy} onClick={() => openDelete(b)}>
                          {protection ? "查看保护原因" : "删除…"}
                        </Button>
                      </div>
                      {protection ? <span className="field-hint">{protection.title}</span> : null}
                      {(() => {
                        const state = verifyStates[verifyKey(b.id)];
                        if (!state) return null;
                        const modeLabel = verifyModeLabel(state.mode);
                        if (state.status === "checking") return <span className="field-hint" role="status">校验中…</span>;
                        if (state.status === "ok" && state.summary) return <span className="field-hint" role="status">通过（{modeLabel}）· {state.summary.checkedCount}/{state.summary.fileCount} 个文件</span>;
                        if (state.status === "failed" && state.summary) return <span className="field-hint" role="status">未通过（{modeLabel}）· 缺失 {state.summary.missingCount} / 不匹配 {state.summary.mismatchCount}</span>;
                        return <span className="field-hint" role="alert">{state.error ?? "校验结果未知，未确认通过。"}</span>;
                      })()}
                    </td>
                  </tr>
                );
              })}</tbody>
              </table>
            </div>
          ) : null}
          {backups.moreError ? <ErrorState error={backups.moreError} onRetry={() => void backups.loadMore()} compact /> : null}
          {backups.nextCursor ? <Button variant="ghost" disabled={busy || backups.loadingMore} onClick={() => void backups.loadMore()}>
            {backups.loadingMore ? "正在加载…" : "加载更多备份"}
          </Button> : null}
          {op ? <p className="inline-note" role="status">Operation {op.id}：{op.state}{op.progress?.phase ? ` · ${op.progress.phase}` : ""}{op.progress?.total ? ` ${op.progress.done ?? 0}/${op.progress.total}` : ""}</p> : null}
        </section>
      {error ? <ErrorState error={error} compact /> : null}
      <SchedulesPanel api={api} meta={meta} instance={instance} onNotify={notify} worlds={currentWorlds} />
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
