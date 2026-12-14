import { javaRebindMessage } from "../library/javaRebind";
// task43 本地启动面板：只读 startup eligibility + 当前 DB receipt 显式确认；
// fail-closed：无 startupEligibility 能力时不回退到 EULA 布尔，也不允许本面板启动。
// EULA 同意通过桌面原生确认提交，启动仍由原有门禁独立核验。
import { DelayPicker, MaintenanceStatus, useMaintenance, type Delay } from "./MaintenanceCountdown";
import { useImperativeHandle, useState, type ReactNode, type Ref } from "react";
import { ApiError } from "../../api/errors";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, JavaBinding, Meta, StartupEligibility } from "../../api/types";
import { Dialog } from "../../components/dialog";
import { Banner, Button, ErrorState, Spinner } from "../../components/primitives";
import { IconPlay, IconRefresh, IconStop } from "../../components/icons";
import { LocalEulaInstructions } from "./LocalEulaInstructions";

import { FabricServer, type FabricPreparation } from "./FabricServer";
import { useStartupCheck, repairFor, repairLabel, type Repairs, type StartupCheck } from "./useStartupCheck";

const CHECK_LABEL: Record<string, string> = {
  INSTANCE_STOPPED: "实例已停止",
  STORAGE_RESTORE_CLEAR: "世界恢复已完成",
  JAVA_LOADER_COMPATIBLE: "Java 与加载器兼容",
  JAVA_BINDING_READY: "Java 绑定就绪",
  EULA_CONSENT_PRESENT: "本机 Minecraft EULA",
  CORE_RECEIPT_PRESENT: "服务端核心已准备",
  MIGRATION_NOT_ACTIVE: "无进行中的迁移",
  PORT_CONFIGURED: "端口配置有效",
  COMPONENT_JOURNAL_CLEAR: "组件更新记录正常",
  GENERATION_NOT_PENDING: "迁移检查通过",
};

function generationBlockReason(code: unknown): string {
  switch (code) {
    case "GENERATION_GATE_SOURCE_UNAVAILABLE":
    case "GENERATION_GATE_UNAVAILABLE":
    case "JOURNAL_UNREADABLE":
      return "管理器无法读取迁移记录，无法确认服务器文件的状态。";
    case "JOURNAL_ROOT_UNSAFE":
    case "JOURNAL_UNSAFE":
      return "迁移记录异常，无法确认服务器文件的状态。";
    case "JOURNAL_MISSING_UNPROVEN":
      return "有一次迁移尚未确认完成，所需的记录缺失。";
    case "EVIDENCE_WITHOUT_INTENT":
    case "EVIDENCE_INTENT_MISMATCH":
    case "JOURNAL_WITHOUT_INTENT":
      return "迁移记录对不上，无法确认哪些服务器文件已就绪。";
    case "PENDING_NO_DB_MIGRATION":
      return "发现一次未完成的迁移，管理器找不到对应的任务记录。";
    case "AMBIGUOUS_DB_MIGRATION":
      return "多条迁移记录对应同一次变更，无法确认最终结果。";
    case "FINALIZED_UNPROVEN":
      return "迁移已登记完成，但还无法确认服务器文件已就绪。";
    case "PENDING_GENERATION":
      return "迁移仍在进行或尚未完成。";
    default:
      return "无法确认迁移是否完成。";
  }
}

function componentBlockReason(code: unknown): string {
  switch (code) {
    case "COMPONENT_JOURNAL_INCOMPLETE":
      return "上次组件更新未完成。已阻止启动，请联系本机管理员检查更新记录和备份；不要手动删除记录。";
    case "COMPONENT_JOURNAL_UNSAFE":
      return "组件更新记录异常，无法确认文件状态。已阻止启动，请让本机管理员检查。";
    default:
      return "无法读取或确认组件更新记录。已阻止启动，请刷新启动资格；如果仍失败，请联系本机管理员。";
  }
}

function javaSummary(binding: JavaBinding | null | undefined): string {
  if (!binding) return "未绑定";
  return [binding.vendor, binding.version, binding.arch]
    .filter((part) => typeof part === "string" && part.length > 0)
    .join(" · ") || "版本信息不可用";
}

export function InstanceActions({
  api,
  instance,
  meta,
  onChanged,
  onNotify,
  onOpenBinding,
  onOpenCore,
  onOpenDelete,
  check,
  repairs,
  reviewStart,
  fabric,
  children,
}: {
  api: ApiClient;
  instance: InstanceDetail;
  meta: Meta | null;
  onChanged: () => void;
  onNotify: (message: string) => void;
  onOpenBinding: () => void;
  onOpenCore?: () => void;
  onOpenDelete?: () => void;
  check?: StartupCheck;
  repairs?: Repairs;
  reviewStart?: Ref<() => void>;
  fabric?: FabricPreparation | null;
  children?: ReactNode;
}) {
  const [dialog, setDialog] = useState<"start" | "stop" | "restart" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const fallback = useStartupCheck(api, check ? null : instance, meta);
  const { data: eligibility, loading: eligibilityLoading, error: eligibilityError, refresh: loadEligibility } = check ?? fallback;
  const operate = (meta?.canOperateInstances ?? meta?.canPrepareCore) !== false;
  const [confirmedReceipt, setConfirmedReceipt] = useState<string | null>(null);
  const receiptKey = eligibility?.receipt ? `${eligibility.receipt.id}:${eligibility.receipt.fingerprint}` : null;
  const receiptConfirmed = receiptKey !== null && confirmedReceipt === receiptKey;

  const capabilities = meta?.capabilities.actions;
  const startupCapability = meta?.capabilities.startupEligibility === true;
  const running = instance.state === "running";
  const scheduling = meta?.capabilities.maintenanceCountdown === true;
  const maintenance = useMaintenance(api, instance.id, scheduling, running);
  const [delay, setDelay] = useState<Delay>(0);
  const [reviewedRun, setReviewedRun] = useState<number | null>(null);
  const sameRun = reviewedRun !== null && reviewedRun === instance.isolation?.startedAtMs;
  const canDelay = scheduling && running && operate && sameRun && !!maintenance.snapshot && !maintenance.active;
  const timing = (action: "stop" | "restart") => (scheduling && running && operate) || delay
    ? <>
        <DelayPicker action={action} delay={delay} setDelay={setDelay}
          busy={busy || !scheduling || !running || !operate} active={maintenance.active} />
        {delay > 0 && !canDelay && <p className="section-hint">{sameRun ? "当前不能安排倒计时，请重新核对运行状态和计划。" : "原进程已变化或信息不完整。请关闭此窗口并重新核对运行状态。"}</p>}
      </> : null;

  const stopping = instance.state === "stopping";
  const canStop = running || instance.state === "starting";
  const canOpenStart = instance.state === "stopped" || instance.state === "crashed";
  const restarting = dialog === "restart";
  const restartEnabled = operate && Boolean(capabilities?.restart) && startupCapability;
  const startEnabled = operate && Boolean(capabilities?.start);
  const stopEnabled = operate && Boolean(capabilities?.stop);

  function close() {
    setDelay(0);
    setReviewedRun(null);
    setDialog(null);
    setError(null);
    setBusy(false);
    setConfirmedReceipt(null);
  }

  function dismiss() {
    if (!busy) close();
  }

  function openLaunch(action: "start" | "restart") {
    setConfirmedReceipt(null);
    setError(null);
    setReviewedRun(action === "restart" ? instance.isolation?.startedAtMs ?? null : null);
    setDialog(action);
    void loadEligibility();
  }

  function launchChecks(candidate: StartupEligibility, action: "start" | "restart") {
    return candidate.checks.filter(check => !check.ok && (action !== "restart" || check.code !== "INSTANCE_STOPPED"));
  }

  async function start() {
    if (!canStart || !eligibility?.receipt || (delay && (!restarting || !canDelay))) return;
    const action = restarting ? "restart" : "start";
    setBusy(true);
    setError(null);
    try {
      // 提交前以当前 receipt 为准重新校验：id 与 fingerprint 任一变化都拒绝。
      const fresh = await loadEligibility();
      if (!fresh) { setConfirmedReceipt(null); return; }
      if (fresh.instanceId !== instance.id || (!restarting && fresh.eligibility !== "ready") || !fresh.receipt
        || launchChecks(fresh, action).length > 0) {
        setConfirmedReceipt(null);
        throw new Error("启动条件已变化，请完成剩余步骤后重试。");
      }
      if (fresh.receipt.id !== eligibility.receipt.id || fresh.receipt.fingerprint !== eligibility.receipt.fingerprint) {
        setConfirmedReceipt(null);
        throw new Error("核心凭证已变化，请重新核对。本次没有提交启动。");
      }
      if (delay) {
        if (reviewedRun === null) return;
        const planned = await api.planMaintenance(instance.id, {
          action: "restart", delaySeconds: delay, expectedStartedAtMs: reviewedRun, confirm: true, trustJar: true, coreReceiptId: fresh.receipt.id,
        });
        maintenance.update(planned);
        onNotify("已安排重启，执行前可以取消倒计时。");
        close();
        return;
      }
      await api.performAction(instance.id, {
        action,
        trustJar: true,
        coreReceiptId: fresh.receipt.id,
      });
      onNotify(restarting ? "已保存并重新启动实例进程。" : "已提交启动请求。");
      close();
      onChanged();
    } catch (caught) {
      if (delay) maintenance.reload();
      setError(caught);
      setConfirmedReceipt(null);
      onChanged();
      if (caught instanceof ApiError && ["EULA_REQUIRED", "STORAGE_RESTORE_RECOVERY_REQUIRED"].includes(caught.code)) void loadEligibility();
    } finally {
      setBusy(false);
    }
  }

  async function stop() {
    if (busy || !stopEnabled || !canStop || (delay && !canDelay)) return;
    setBusy(true);
    setError(null);
    try {
      if (delay) {
        if (reviewedRun === null) return;
        const planned = await api.planMaintenance(instance.id, { action: "stop", delaySeconds: delay, expectedStartedAtMs: reviewedRun, confirm: true });
        maintenance.update(planned);
        onNotify("已安排停服，执行前可以取消倒计时。");
        close();
        return;
      }
      // Older managers can escalate on timeout. Never shorten their deadline.
      const { result } = await api.performAction(instance.id,
        capabilities?.stopTracking ? { action: "stop", timeoutMs: 3000 } : { action: "stop" });
      onNotify(result?.stopped
        ? result.graceful && result.save === "confirmed" ? "实例已停止，世界保存已确认。" : "实例已停止，未确认世界保存，请查看日志。"
        : result?.state === "stopping" ? "正在停服，等待进程退出。可在概览查看进度。"
        : "尚未确认进程退出，请核对实例状态。");
      close();
    } catch (caught) {
      if (delay) maintenance.reload();
      setError(caught instanceof ApiError ? caught : new Error("停服结果未确认，请刷新实例状态并检查日志。"));
    } finally {
      onChanged();
      setBusy(false);
    }
  }

  const code = error instanceof ApiError ? error.code : null;
  const detailCode = error instanceof ApiError ? error.details?.code : null;
  const componentError = [detailCode, code].find((value): value is string =>
    typeof value === "string" && value.startsWith("COMPONENT_JOURNAL_"));
  const cause = error instanceof ApiError ? error.details?.reason : null;
  const repair = detailCode === "RESTART_STOP_UNCONFIRMED" ? "logs" : repairFor(detailCode) ?? repairFor(cause) ?? repairFor(code);
  const errorHint = delay && cause === "process-changed" ? "原进程已变化，请关闭窗口后重新核对。"
    : detailCode === "RESTART_STOP_UNCONFIRMED" ? "未启动新进程。请等待旧进程退出，核对保存日志后再手动启动。"
    : code === "FORBIDDEN" ? "当前会话没有操作权限。"
    : code === "EULA_REQUIRED" || code === "EULA_CONSENT_REQUIRED" ? "请在服务器所在 Mac 上确认本实例的协议。"
    : repair === "properties" ? "请停服后核对端口和监听设置，再重新启动。" : null;

  const blockedChecks = eligibility?.instanceId === instance.id ? launchChecks(eligibility, restarting ? "restart" : "start") : [];
  const restoreBlocked = blockedChecks.some(check => check.code === "STORAGE_RESTORE_CLEAR");
  const generationBlock = blockedChecks.find((check) => check.code === "GENERATION_NOT_PENDING") ?? null;
  const canStart = operate && eligibility?.instanceId === instance.id && (restarting ? running && restartEnabled : startEnabled && canOpenStart && eligibility.eligibility === "ready")
    && blockedChecks.length === 0 && Boolean(eligibility.receipt) && receiptConfirmed && !busy
    && !eligibilityLoading && !eligibilityError && !componentError && !(fabric?.blocksLaunch && !restarting);

  const allowStartReview = canOpenStart && startEnabled && startupCapability && !restoreBlocked && !generationBlock && !busy;
  // Both entry points open the same review. Only start() can submit, after
  // explicit trust and a fresh matching receipt.
  useImperativeHandle(reviewStart, () => () => {
    if (allowStartReview && dialog === null && !eligibilityLoading && !eligibilityError &&
        eligibility?.instanceId === instance.id && eligibility.eligibility === "ready" &&
        eligibility.receipt && !blockedChecks.length) openLaunch("start");
  });

  return (
    <>
      <div className="instance-header__actions">
        {children}
        <Button variant={canOpenStart && blockedChecks.length ? "secondary" : "primary"}
          onClick={() => { if (canStop) {
            setReviewedRun(instance.isolation?.startedAtMs ?? null);
            setDialog("stop");
          } else openLaunch("start"); }}
          disabled={busy || stopping || (canStop ? !stopEnabled : !allowStartReview)}
          disabledReason={
            !operate ? "当前会话没有操作权限" : stopping ? "等待实例进程退出" : canStop ? (!stopEnabled ? "后端无法停止实例" : undefined)
              : !canOpenStart ? "当前实例状态无法启动"
                : restoreBlocked ? "请先在概览核对世界恢复结果"
                : generationBlock ? generationBlockReason(generationBlock.reasonCode)
                  : !startEnabled || !startupCapability ? "后端未提供启动能力" : undefined
          }>
          {canStop || stopping ? <IconStop size={14} /> : <IconPlay size={14} />}
          {stopping ? "正在停止…" : canStop ? "停止" : "启动"}
        </Button>
        {running ? <Button variant="secondary" onClick={() => openLaunch("restart")} disabled={!restartEnabled || restoreBlocked || busy}
          disabledReason={!restartEnabled ? "后端未提供重启能力" : undefined}><IconRefresh size={14} /> 重启</Button> : null}
        {onOpenDelete && meta?.canDeleteInstance !== false && operate ? <Button variant="danger" onClick={onOpenDelete} disabled={instance.state !== "stopped" || busy}
          disabledReason="停服后可删除实例">删除实例…</Button> : null}
      </div>

      {generationBlock || !startupCapability ? (
        <div className="instance-header__notice">
          {generationBlock ? <Banner tone="warning" role="status">
            <div className="instance-startup-notice">
              <div className="instance-startup-notice__copy">
                <p><strong>{running ? "暂时无法重启。" : "暂时无法启动。"}</strong>{" "}
                  {generationBlockReason(generationBlock.reasonCode)}
                  {canStop && stopEnabled ? "仍可正常停服。" : ""}</p>
                <p>{generationBlock.reasonCode === "PENDING_GENERATION"
                  ? "请等迁移完成后重新检查启动条件。"
                  : "如果重新检查后仍有此提示，请保留迁移记录和备份，联系管理这台服务器的人。"}</p>
                {generationBlock.reasonCode && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(generationBlock.reasonCode) ? (
                  <details><summary>诊断信息</summary><code>{generationBlock.reasonCode}</code></details>
                ) : null}
              </div>
              <Button disabled={eligibilityLoading} onClick={() => void loadEligibility()}>重新检查启动条件</Button>
            </div>
          </Banner> : null}
          {!startupCapability ? <Banner tone="warning">
            当前版本无法检查启动条件。请升级管理器后再启动或重启。
          </Banner> : null}
        </div>
      ) : null}

      {scheduling && <MaintenanceStatus key={instance.id} api={api} id={instance.id}
        control={maintenance} canOperate={operate} onChanged={onChanged} />}
      <Dialog
        open={dialog === "start" || restarting}
        title={restarting ? "重启实例" : "启动实例"}
        description={restarting ? "当前进程保存并正常退出后，再启动实例。重启会暂时中断连接。"
          : "核对本次启动所用的 Java 和服务端核心。"}
        onClose={dismiss}
        footer={
          <>
            <Button variant="secondary" onClick={close} disabled={busy}>
              取消
            </Button>
            <Button variant="primary" onClick={() => void start()} disabled={!canStart || (!!delay && !canDelay)}>
              {busy ? "正在处理…" : delay ? `安排 ${delay / 60} 分钟后重启` : restarting ? "保存并重启" : "确认启动"}
            </Button>
          </>
        }
      >
        <div className="form">
          {restarting && timing("restart")}
          {eligibilityLoading ? <Spinner label="读取启动资格" /> : null}
          {eligibilityError ? <ErrorState error={eligibilityError} onRetry={() => void loadEligibility()} compact /> : null}

          {eligibility ? (
            <>
              <Banner tone={blockedChecks.length === 0 && eligibility.receipt ? "info" : "warning"}>
                {blockedChecks.length === 0 && eligibility.receipt && (restarting || eligibility.eligibility === "ready")
                  ? restarting ? "重启准备检查已通过。请确认本次使用的核心。" : "启动检查已通过。可以确认核心并提交启动，后台会重新校验文件。"
                  : "请先完成下面列出的准备事项。"}
              </Banner>

              {restoreBlocked && <Banner tone="warning">世界恢复结果尚未确认，请保留原件并核对恢复任务。</Banner>}
              {!restoreBlocked && blockedChecks.some((check) => check.code === "JAVA_BINDING_READY" || check.code === "JAVA_LOADER_COMPATIBLE") ? (
                <Banner tone="warning">
                  {javaRebindMessage(instance.javaBinding, blockedChecks) ?? "配置实例所需的 Java。"}
                  {operate && meta?.capabilities.javaBinding !== false && <Button variant="ghost" onClick={() => { close(); onOpenBinding(); }}>打开 Java 绑定</Button>}
                </Banner>
              ) : null}
              {!restoreBlocked && blockedChecks.some((check) => check.code === "CORE_RECEIPT_PRESENT") ? (
                <Banner tone="warning">
                  准备与 Minecraft 和加载器版本匹配的核心。
                  {onOpenCore && operate && meta?.capabilities.core?.plan ? <Button variant="ghost" onClick={() => { close(); onOpenCore(); }}>打开核心安装</Button> : null}
                </Banner>
              ) : null}
              {!restoreBlocked && blockedChecks.some((check) => check.code === "EULA_CONSENT_PRESENT") ? (
                <LocalEulaInstructions key={instance.id} instanceId={instance.id} allowConfirmation={operate && meta?.localSession !== false} busy={eligibilityLoading} onRefresh={loadEligibility} />
              ) : null}

              {blockedChecks.some(c => c.code === "PORT_CONFIGURED") && repairs?.properties &&
                <Button onClick={() => { close(); repairs.properties?.(); }}>查看服务器属性</Button>}
              <dl className="facts-grid">
                <div className="fact"><dt>Java（下次启动）</dt><dd>{javaSummary(instance.javaBinding)}</dd></div>
                <div className="fact"><dt>Java（当前进程）</dt><dd>{running ? instance.javaBindingRunning ? javaSummary(instance.javaBindingRunning) : "版本信息不可用" : "实例未运行"}</dd></div>
              </dl>
              <p className="field-hint">下次启动的 Java 来自实例当前绑定，不会更改已运行的进程。</p>
              <details open={blockedChecks.length > 0}><summary>启动检查详情</summary>
              <ul className="plan__warnings">
                {eligibility.checks.filter(check => !restarting || check.code !== "INSTANCE_STOPPED").map((check) => (
                  <li key={check.code}>
                    {check.ok ? "✓" : "✗"}{" "}
                    {check.code === "COMPONENT_JOURNAL_CLEAR" && !check.ok
                      ? componentBlockReason(check.reasonCode)
                      : check.code === "GENERATION_NOT_PENDING" && !check.ok
                        ? generationBlockReason(check.reasonCode)
                        : CHECK_LABEL[check.code] ?? "其他启动条件"}
                  </li>
                ))}
              </ul></details>

              {eligibility.receipt ? (
                <details><summary>核心凭证与文件校验信息</summary>
                <dl className="facts-grid">
                  <div className="fact"><dt>凭证 ID</dt><dd className="mono">{eligibility.receipt.id}</dd></div>
                  <div className="fact"><dt>来源</dt><dd>{eligibility.receipt.provider}</dd></div>
                  <div className="fact"><dt>游戏版本</dt><dd>{eligibility.receipt.gameVersion}</dd></div>
                  <div className="fact"><dt>文件 SHA-256</dt><dd className="mono">{eligibility.receipt.artifactSha256}</dd></div>
                  <div className="fact"><dt>文件大小</dt><dd>{eligibility.receipt.artifactSize} bytes</dd></div>
                  <div className="fact"><dt>凭证指纹</dt><dd className="mono">{eligibility.receipt.fingerprint}</dd></div>
                </dl></details>
              ) : (
                <p className="section-hint">没有可用的核心安装凭证。请先准备核心。</p>
              )}

              {!restarting && fabric && !restoreBlocked && eligibility.receipt === fabric.receipt &&
                <FabricServer preparation={fabric} launch disabled={busy || eligibilityLoading} />}

              {blockedChecks.length === 0 && eligibility.receipt ? (
                <label className="checkline">
                  <input
                    type="checkbox"
                    checked={receiptConfirmed}
                    disabled={busy || (!restarting && fabric?.blocksLaunch)}
                    onChange={(event) => setConfirmedReceipt(event.target.checked ? receiptKey : null)}
                  />
                  <span>
                    我确认信任 {eligibility.receipt.provider} · Minecraft {eligibility.receipt.gameVersion} 作为本次启动的核心。
                    {fabric?.ready && !restarting ? "启动时会单独核验 Fabric 启动器，还可能需要下载依赖库。"
                      : "文件字节未验证，检查通过不保证启动成功。核心变化后需重新确认。"}
                  </span>
                </label>
              ) : null}

              {error ? (
                <div>
                  {componentError ? (
                    <Banner tone="warning">
                      {componentBlockReason(componentError)}{" "}
                      <Button variant="ghost" onClick={() => {
                        setError(null); setConfirmedReceipt(null); void loadEligibility();
                      }}>刷新启动资格</Button>
                    </Banner>
                  ) : <ErrorState error={error} compact />}
                  {repair && repairs?.[repair] && <Button onClick={() => { close(); repairs[repair]?.(); }}>{repairLabel[repair]}</Button>}
                  {!repair && repairs?.logs && !errorHint && <Button onClick={() => { close(); repairs.logs?.(); }}>查看启动日志</Button>}
                  {errorHint && !componentError ? <p className="inline-note">{errorHint}</p> : null}
                </div>
              ) : null}

            </>
          ) : null}
        </div>
      </Dialog>

      <Dialog
        open={dialog === "stop"}
        title="停止实例"
        description="停止会中断当前实例的玩家连接。"
        onClose={dismiss}
        destructive
        footer={
          <>
            <Button variant="secondary" onClick={close} disabled={busy} data-cancel="true">
              取消
            </Button>
            <Button variant="danger" onClick={() => void stop()} disabled={busy || !canStop || !stopEnabled || (!!delay && !canDelay)}>
              {busy ? "提交中…" : delay ? `安排 ${delay / 60} 分钟后停服` : "停止实例"}
            </Button>
          </>
        }
      >
        {timing("stop")}
        {error ? (
          <div>
            <ErrorState error={error} compact />
            {repairs?.logs && <Button onClick={() => { close(); repairs.logs?.(); }}>查看日志</Button>}
            {errorHint ? <p className="inline-note">{errorHint}</p> : null}
          </div>
        ) : (
          <p className="section-hint">{capabilities?.stopTracking ? "服务器将保存世界并退出。等待时间较长时会继续跟踪进程，不会自动强制结束。" : "请在实例概览和日志中核对停服结果。"}</p>
        )}
      </Dialog>
    </>
  );
}
