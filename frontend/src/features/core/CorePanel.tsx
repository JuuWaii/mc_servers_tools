import { useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { CoreInfo, CorePlan, InstanceDetail, Meta, OperationRecord } from "../../api/types";
import { ResourceFileActions } from "../library/ResourceFileActions";
import { useAsync } from "../../app/hooks";
import { routeToHash } from "../../app/router";
import { ApiError, NetworkError, describeApiError } from "../../api/errors";
import { Banner, Button, ErrorState, Spinner, formatBytes } from "../../components/primitives";

const SOURCES = ["mojang", "paper", "purpur", "fabric", "forge", "neoforge", "folia"] as const;
const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);
const INSTALLER_INSTALL = "core.installer.install";
const INSTALLER_DOWNLOAD = "core.installer.download";

type CorePanelProps = { hasReceipt?: boolean; api: ApiClient; meta: Meta | null; instance: InstanceDetail; onNotify: (m: string) => void; onTask?: (task: OperationRecord) => void };

function isForgeFamily(source: string | undefined): source is "forge" | "neoforge" {
  return source === "forge" || source === "neoforge";
}

export function CorePanel(props: CorePanelProps) {
  return <InstanceCorePanel key={props.instance.id} {...props} />;
}

function InstanceCorePanel({ api, meta, instance, onNotify, onTask, hasReceipt }: CorePanelProps) {
  const cap = meta?.capabilities.core;
  const enabled = cap?.plan === true;
  const canPrepare = meta?.canOperateInstances !== false && meta?.canPrepareCore !== false && cap?.install !== false;
  const foliaInstall = cap?.foliaInstall === true;
  const selectedCore = instance.core?.type;
  const [source, setSource] = useState<string>(() => SOURCES.find(candidate => candidate === selectedCore) ?? "mojang");
  const [gameVersion, setGameVersion] = useState(instance.mcVersion);
  const [requestedBuild, setRequestedBuild] = useState(() => isForgeFamily(selectedCore) ? instance.core.loaderVersion ?? "" : "");
  const [plan, setPlan] = useState<CorePlan | null>(null);
  const [planError, setPlanError] = useState<unknown>(null);
  const [planning, setPlanning] = useState(false);
  const [installerTrusted, setInstallerTrusted] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [op, setOp] = useState<OperationRecord | null>(null);
  const [opUnknown, setOpUnknown] = useState(false);
  const [submissionUnknown, setSubmissionUnknown] = useState(false);
  const [core, reloadCore] = useAsync<{ core: CoreInfo | null }>(() => (enabled ? api.getInstanceCore(instance.id) : Promise.resolve({ core: null })), [instance.id, enabled]);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const stopped = instance.state === "stopped";
  if (!enabled) return null;

  const operationActive = opUnknown || Boolean(op && !TERMINAL.has(op.state));
  const busyOrBlocked = planning || installing || operationActive || submissionUnknown;

  function readOperation(actual: OperationRecord | undefined, expected: OperationRecord): OperationRecord {
    if (!actual || actual.id !== expected.id || actual.kind !== expected.kind || (actual.instanceId && actual.instanceId !== instance.id)) {
      throw new Error("响应与当前实例的安装操作不一致");
    }
    return actual;
  }

  function applyOperationResult(next: OperationRecord) {
    setOp(next);
    onTask?.(next);
    setOpUnknown(false);
    if (next.state === "succeeded") {
      const message = next.kind === INSTALLER_INSTALL ? "官方安装器已完成核心准备，可进行启动检查"
        : next.kind === INSTALLER_DOWNLOAD ? "安装器已下载并校验"
        : "核心已安装";
      onNotify(message);
      reloadCore();
    }
    else if (next.state === "failed" || next.state === "cancelled") {
      const message = `核心安装${next.state === "failed" ? "失败" : "已取消"}：${next.error?.message ?? next.state}`;
      setPlanError(next.error?.code ? new ApiError({ code: next.error.code, status: 409, message }) : new Error(message));
    }
  }

  function resetPlan() {
    setPlan(null);
    setPlanError(null);
    setInstallerTrusted(false);
  }

  async function makePlan() {
    if (busyOrBlocked) return;
    resetPlan();
    setPlanning(true); setOp(null); setOpUnknown(false); setSubmissionUnknown(false);
    try {
      const body = {
        source, gameVersion,
        ...(isForgeFamily(source) && requestedBuild.trim() ? { build: requestedBuild.trim() } : {}),
      };
      const reviewed = await api.planCore(instance.id, body);
      if (mounted.current) setPlan(reviewed.plan);
    } catch (e) {
      if (mounted.current) setPlanError(e);
    } finally {
      if (mounted.current) setPlanning(false);
    }
  }
  const resolvedLoader = typeof plan?.loader === "object" ? plan.loader : null;
  const upstream = plan?.artifact.upstream;
  const resolvedBuild = upstream?.build ?? upstream?.forge ?? upstream?.neoforge;
  const license = plan?.artifact.license;
  const licenseLabel = typeof license === "string" ? license : [license?.spdx ?? license?.name, license?.redistribution].filter(Boolean).join(" · ");
  const installerSource = isForgeFamily(plan?.source) ? plan.source : null;
  const executeInstaller = installerSource !== null && plan?.executable === true;
  const trustRequired = Boolean(plan && (!plan.executable || executeInstaller));
  const installerBuild = installerSource ? upstream?.[installerSource] : undefined;
  const officialSha1 = plan?.artifact.hashes?.sha1;
  const installerProof = executeInstaller && plan.requiresInstallerTrust === true &&
    typeof installerBuild === "string" && /^[0-9][a-z0-9._-]*$/i.test(installerBuild) &&
    typeof officialSha1 === "string" && /^[0-9a-f]{40}$/i.test(officialSha1)
    ? { build: installerBuild, expectedSha1: officialSha1 }
    : null;
  const installerJavaMajor = plan?.javaMajor;
  const compatibleInstallerJava = typeof installerJavaMajor === "number" && Number.isSafeInteger(installerJavaMajor)
    && installerJavaMajor > 0 && plan?.java?.compatible === true;
  const code = planError instanceof ApiError ? planError.code : null;
  const needsNewPlan = executeInstaller && [
    "INSTALLER_PLAN_STALE", "INSTALLER_CONFIRM_REQUIRED", "INSTALLER_JAVA_REQUIRED",
    "INSTALLER_EXECUTION_UNSUPPORTED", "INSTALLER_INSTANCE_MISMATCH",
  ].includes(code ?? "");
  const installerBlocker = !executeInstaller ? null
    : !installerProof ? "计划缺少经过校验的安装器构建或官方 SHA-1，请重新生成计划。"
    : plan.source !== instance.core?.type || plan.gameVersion !== instance.mcVersion
      ? `请在 ${plan.source} ${plan.gameVersion} 实例中准备此构建。`
    : !compatibleInstallerJava ? `请为实例绑定 Java ${installerJavaMajor ?? "所需版本"}，再重新生成计划。`
    : null;
  const installBlocked = busyOrBlocked || !stopped || (trustRequired && !installerTrusted)
    || Boolean(installerBlocker) || needsNewPlan || (executeInstaller && op?.state === "succeeded")
    || (plan?.source === "folia" && !foliaInstall);

  async function install() {
    if (!plan || installBlocked) return;
    setInstalling(true); setPlanError(null); setOpUnknown(false);
    let createdOp: OperationRecord | null = null;
    try {
      // 冻结到当前 plan，而不是可变的 source/gameVersion 选择器。
      const body = {
        source: plan.source,
        gameVersion: plan.gameVersion,
        confirm: true,
        ...(resolvedBuild != null ? { build: String(resolvedBuild) } : {}),
        ...(plan.source === "fabric" && resolvedLoader ? { loaderVersion: resolvedLoader.version } : {}),
        ...(plan.source === "fabric" && plan.artifact.upstream?.installerVersion
          ? { installerVersion: plan.artifact.upstream.installerVersion } : {}),
        ...(installerProof ? { ...installerProof, installerTrusted: true, downloadOnly: false } : {}),
        ...(!plan.executable ? { installerTrusted: true, downloadOnly: true } : {}),
      };
      const created = await api.installCore(instance.id, body);
      if (!mounted.current) return;
      if (!created?.operation?.id || (executeInstaller && created.operation.kind !== INSTALLER_INSTALL)
        || (created.operation.instanceId && created.operation.instanceId !== instance.id)) {
        setSubmissionUnknown(true);
        setPlanError(new Error("提交结果未知，未收到匹配的安装操作。请先核对核心状态。"));
        return;
      }
      createdOp = created.operation;
      setOp(created.operation);
      if (!TERMINAL.has(created.operation.state)) onTask?.(created.operation);
      if (TERMINAL.has(created.operation.state)) { applyOperationResult(created.operation); return; }
      for (let i = 0; i < 120; i += 1) {
        await new Promise((r) => setTimeout(r, 750));
        if (!mounted.current) return;
        let polled: OperationRecord;
        try {
          const result = await api.getOperation(created.operation.id);
          if (!mounted.current) return;
          polled = readOperation(result.operation, created.operation);
        } catch (pollError) {
          if (!mounted.current) return;
          setOpUnknown(true);
          setPlanError(new Error(`无法查询 Operation ${created.operation.id} 状态：${(pollError as Error)?.message ?? "unknown"}。请点击“查询操作状态”，不要重复安装。`));
          return;
        }
        applyOperationResult(polled);
        if (TERMINAL.has(polled.state)) return;
      }
      setOpUnknown(true);
      setPlanError(new Error(`Operation ${created.operation.id} 超过轮询窗口仍未终态。请点击“查询操作状态”，不要重复安装。`));
    } catch (e) {
      if (!mounted.current) return;
      const unconfirmed = !createdOp && (e instanceof NetworkError || (e instanceof ApiError && e.status >= 500) ||
        (e instanceof Error && (e.name === "AbortError" || /abort/i.test(e.message))));
      if (unconfirmed) {
        setSubmissionUnknown(true);
        setPlanError(new Error(`提交结果未知（未获得 opId）：${(e as Error)?.message ?? "network/5xx/abort"}。已禁止重复安装/重新规划；本页不会自动清除该状态。`));
      } else {
        setPlanError(e);
      }
    } finally { if (mounted.current) setInstalling(false); }
  }

  async function refreshOperation() {
    if (!op || installing) return;
    setInstalling(true); setPlanError(null);
    try {
      const polled = await api.getOperation(op.id);
      if (mounted.current) applyOperationResult(readOperation(polled.operation, op));
    } catch (pollError) {
      if (!mounted.current) return;
      setOpUnknown(true);
      setPlanError(new Error(`Operation ${op.id} 仍无法确认：${(pollError as Error)?.message ?? "unknown"}。请稍后重试查询，不要重复安装。`));
    } finally { if (mounted.current) setInstalling(false); }
  }

  const supportedVersions = planError instanceof ApiError && Array.isArray((planError.details as { supportedVersions?: unknown } | null)?.supportedVersions)
    ? ((planError.details as { supportedVersions: unknown[] }).supportedVersions as unknown[]).map(String)
    : null;
  const experimentalWarnings = plan?.warnings?.filter((warning) => {
    const code = typeof warning === "object" ? warning.code : null;
    const message = typeof warning === "string" ? warning : warning.message;
    return code === "EXPERIMENTAL_BUILD" || /\b(ALPHA|BETA|EXPERIMENTAL)\b/i.test(message);
  }) ?? [];
  const hint = code === "USE_RUNTIME_MIGRATION" ? "如需替换现有核心，请先停止服务器，在概览中打开「版本迁移与回退」。" :
    code === "INSTALLER_TRUST_REQUIRED" || code === "INSTALLER_TRUST_NOT_CONFIRMED" ? "请确认信任此安装器。" :
    code === "INSTALLER_CONFIRM_REQUIRED" || code === "INSTALLER_PLAN_STALE" ? "请重新生成计划并确认新的构建和官方 SHA-1。" :
    code === "INSTALLER_JAVA_REQUIRED" ? `请为实例绑定 Java ${installerJavaMajor ?? "所需版本"}，再重新生成计划。` :
    code === "INSTALLER_INSTANCE_MISMATCH" ? "请在核心类型和游戏版本匹配的实例中重新生成计划。" :
    code === "CORE_DOWNLOAD_ONLY_REQUIRED" || code === "INSTALLER_EXECUTION_UNSUPPORTED" ? "请重新生成计划，查看该构建支持的安装方式。" : null;

  return (
    <div className="core">
      <div className="components__toolbar">
        <span className="section-hint">{canPrepare ? "先查看安装计划，再确认准备核心。启动服务器和确认 EULA 请使用实例的启动操作。" : "当前会话可查看核心。准备或安装需要实例操作权限。"}</span>
        <Button variant="ghost" onClick={reloadCore}>刷新</Button>
      </div>
      {meta?.capabilities.marketplace && (selectedCore === "paper" || selectedCore === "folia") ? <p className="field-hint">
        <a href={routeToHash({ kind: "marketplace", custom: { kind: "core", instanceId: instance.id } })}>从自定义来源查找核心</a>
      </p> : null}
      {core.status === "loading" ? <Spinner label="读取当前核心" /> : null}
      {meta?.canInspectDownloadResources ? <p className="field-hint"><a href={routeToHash({
        kind: "library", section: "sources", instanceId: instance.id,
      })}>查看核心与安装器文件记录</a></p> : null}
      {core.status === "error" ? <ErrorState error={core.error} onRetry={reloadCore} compact /> : null}
      {core.data?.core ? (
        <>
        <dl className="facts-grid">
          <div className="fact"><dt>来源</dt><dd>{core.data.core.source ?? "—"}</dd></div>
          <div className="fact"><dt>游戏版本</dt><dd>{core.data.core.gameVersion ?? "—"}</dd></div>
          <div className="fact"><dt>文件 SHA-256</dt><dd className="mono">{core.data.core.artifact?.sha256 ? `${core.data.core.artifact.sha256.slice(0, 16)}…` : "—"}</dd></div>
          <div className="fact"><dt>安装状态</dt><dd>已安装</dd></div>
        </dl>
        {meta?.canInspectDownloadResources ? <ResourceFileActions key={instance.id} api={api} resource={{ kind: "core", id: instance.id }} /> : null}
        {core.data.core.source === "folia" ? (
          <Banner tone="warning">Folia 使用区域线程。插件兼容需逐个验证，TPS/MSPT 暂无可比较的数据来源。</Banner>
        ) : null}
        </>
      ) : (
        <p className="section-hint">{hasReceipt ? "已有核心安装凭证，启动时将核对文件。" : "尚未检测到已安装核心。"}</p>
      )}

      {canPrepare ? <><div className="ai-plan-form">
        <label className="field"><span className="field__label">来源</span>
          <select className="field__input" value={source} disabled={busyOrBlocked} onChange={(e) => { setSource(e.target.value); setRequestedBuild(""); resetPlan(); }}>
            {SOURCES.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </label>
        <label className="field"><span className="field__label">游戏版本</span>
          <input className="field__input" value={gameVersion} disabled={busyOrBlocked} onChange={(e) => { setGameVersion(e.target.value); setRequestedBuild(""); resetPlan(); }} placeholder="1.21.4" />
        </label>
        {isForgeFamily(source) ? (
          <label className="field"><span className="field__label">构建版本（选填）</span>
            <input className="field__input" value={requestedBuild} disabled={busyOrBlocked} onChange={(e) => { setRequestedBuild(e.target.value); resetPlan(); }} placeholder="使用默认构建" />
          </label>
        ) : null}
      </div>
      <Button variant="secondary" onClick={() => void makePlan()} disabled={busyOrBlocked || !gameVersion.trim()}>{planning ? "生成中…" : "生成安装计划（不下载）"}</Button>
      {planError ? <ErrorState error={planError} compact /> : null}
      {supportedVersions && supportedVersions.length > 0 ? (
        <p className="inline-note">
          该来源只支持这些版本（来自后端 detail.supportedVersions）：{supportedVersions.join("、")}；请选有 builds 的版本，仍不显示 ready/TPS/MSPT。
        </p>
      ) : null}
      {hint ? <p className="inline-note">{hint}</p> : null}
      {submissionUnknown ? (
        <Banner tone="danger">
          提交结果未知。请先核对核心状态，确认没有正在进行的安装后再重新进入本页。
        </Banner>
      ) : null}

      {plan ? (
        <div className="plan">
          <p className="section-title">{plan.source} {plan.gameVersion} 安装计划</p>
          <dl className="facts-grid">
            <div className="fact"><dt>文件名</dt><dd>{plan.artifact.fileName ?? "—"}</dd></div>
            <div className="fact"><dt>大小</dt><dd>{formatBytes(plan.artifact.size)}</dd></div>
            <div className="fact"><dt>许可/分发</dt><dd>{licenseLabel || "未提供"}</dd></div>
            <div className="fact"><dt>上游校验值</dt><dd className="mono">{Object.entries(plan.artifact.hashes ?? (plan.artifact.sha256 ? { sha256: plan.artifact.sha256 } : {})).map(([algorithm, digest]) => `${algorithm} ${digest.slice(0, 16)}…`).join(" · ") || "未提供"}</dd></div>
            {installerSource ? <div className="fact"><dt>构建版本</dt><dd>{installerBuild ?? "—"}</dd></div> : null}
            {executeInstaller && installerProof ? <div className="fact"><dt>官方 SHA-1</dt><dd className="mono">{installerProof.expectedSha1}</dd></div> : null}
            <div className="fact"><dt>Java major</dt><dd>{plan.javaMajor ?? "—"}</dd></div>
            <div className="fact"><dt>loader</dt><dd>{resolvedLoader ? `${resolvedLoader.kind} ${resolvedLoader.version}` : typeof plan.loader === "string" ? plan.loader : "—"}</dd></div>
          </dl>
          {plan.capabilities ? (
            <dl className="facts-grid">
              <div className="fact"><dt>regionThreading</dt><dd>{String(plan.capabilities.regionThreading ?? "—")}</dd></div>
              <div className="fact"><dt>插件兼容</dt><dd>{String(plan.capabilities.pluginCompatibility ?? "—")}（不继承 Paper 结论，需逐插件验证）</dd></div>
              <div className="fact"><dt>TPS/MSPT 可比 Paper</dt><dd>{String(plan.capabilities.tpsMsptComparableToPaper ?? false)}（不显示数值/不承诺可比）</dd></div>
            </dl>
          ) : null}
          {plan.source === "folia" ? (
            <Banner tone="warning">
              Folia 使用区域线程。插件兼容需逐个验证，TPS/MSPT 暂无可比较的数据来源。
              {foliaInstall ? "" : " 当前后端未声明 foliaInstall=true，本页不提供 Folia 安装。"}
            </Banner>
          ) : null}
          {experimentalWarnings.length > 0 ? (
            <Banner tone="warning">
              后端真实警告：这是 **ALPHA/EXPERIMENTAL** 构建，**不称为 stable**；生产环境应优先 STABLE 渠道。
              {experimentalWarnings.map((w, i) => <span key={i} className="block-note">{typeof w === "string" ? w : `${w.code ? `[${w.code}] ` : ""}${w.message}`}</span>)}
            </Banner>
          ) : null}
          {plan.warnings.length > 0 ? <ul className="plan__warnings">{plan.warnings.map((w, i) => <li key={i}>{typeof w === "string" ? w : `${w.code ? `[${w.code}] ` : ""}${w.message}`}</li>)}</ul> : null}
          {plan.note ? <p className="field-hint">{plan.note}</p> : null}
          {!stopped ? <Banner tone="warning">实例不是 stopped：安装会被后端拒绝，请先停服（不做热安装）。</Banner> : null}
          {executeInstaller ? (
            <>
              <Banner tone="info">此步骤会运行官方安装器、下载所需库并准备服务端文件。准备完成后可继续进行启动检查。</Banner>
              {installerBlocker ? <Banner tone="warning">{installerBlocker}</Banner> : null}
            </>
          ) : plan.executable ? (
            <Banner tone="info">安装时将校验下载文件。完成后仍需在实例页启动。</Banner>
          ) : (
            <Banner tone="warning">此构建提供安装器下载和校验。</Banner>
          )}
          {trustRequired ? (
            <label className="checkline">
              <input
                type="checkbox"
                checked={installerTrusted}
                disabled={busyOrBlocked || !stopped || Boolean(installerBlocker) || needsNewPlan || (executeInstaller && op?.state === "succeeded")}
                onChange={(e) => setInstallerTrusted(e.target.checked)}
              />
              <span>{executeInstaller ? "我信任此官方安装器，并授权执行。" : "我信任该安装器来源，并确认仅下载和校验。"}</span>
            </label>
          ) : null}
          {executeInstaller && op?.state === "succeeded" ? (
            <Banner tone="success" role="status">核心已准备，可以进行启动检查。</Banner>
          ) : null}
          <Button
            variant="primary"
            onClick={() => void install()}
            disabled={installBlocked}
            disabledReason={
              operationActive
                ? `Operation ${op?.id ?? ""} 尚未终态；请先查询状态，不要重复安装`
                : installerBlocker ?? (plan.source === "folia" && !foliaInstall ? "后端未声明 core.foliaInstall=true" : undefined)
            }
          >
            {installing ? "安装中…" : operationActive ? "操作进行中（不重复提交）"
              : executeInstaller ? "执行官方安装器并准备核心"
                : plan.executable ? "下载并安装核心（确认）" : "仅下载并校验（不执行）"}
          </Button>
          {op ? (
            <p className="inline-note" role="status">
              {op.state === "queued" ? "等待准备核心" : op.state === "succeeded" ? "任务已完成" : op.state === "failed" ? "任务失败" : op.state === "cancelled" ? "任务已取消" : "正在准备核心"}
              {op.progress?.total ? ` ${op.progress.done ?? 0}/${op.progress.total}` : ""}
              {op.cancellable === false ? "（当前阶段不可取消）" : ""}
              {opUnknown ? "（状态未知）" : ""}
            </p>
          ) : null}
          {op && operationActive ? (
            <Button variant="secondary" onClick={() => void refreshOperation()} disabled={installing}>
              查询操作状态（不重复安装）
            </Button>
          ) : null}
          <p className="field-hint">{describeApiError(planError).hint ?? ""}</p>
        </div>
      ) : null}
      </> : null}
    </div>
  );
}
