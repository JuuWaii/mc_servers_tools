import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ApiClient } from "../../api/client";
import type { ImportInboxResponse, ImportInspectResponse, ImportSetupEnvelope, InstanceListResponse, Meta, OperationRecord, RuntimeDeletePreview, RuntimeListResponse } from "../../api/types";
import { ApiError } from "../../api/errors";
import type { AsyncState } from "../../app/hooks";
import { useAsync } from "../../app/hooks";
import { LIBRARY_SECTIONS, routeToHash, type LibrarySection } from "../../app/router";
import { Banner, EmptyState, ErrorState, Spinner } from "../../components/primitives";
import { Button } from "../../components/primitives";
import { IconRefresh } from "../../components/icons";
import { JavaRuntimeSetup } from "./JavaRuntimeSetup";
import { JavaLibraryDownload } from "./JavaLibraryDownload";
import { CoreLibraryPanel } from "./CoreLibraryPanel";
import { DownloadSourcesPanel } from "./DownloadSourcesPanel";
import { ResourceFileActions } from "./ResourceFileActions";
import { ProjectNoticesPanel } from "./ProjectNoticesPanel";
import { LIBRARY_TITLES } from "./library-sections";
import "./library.css";

const SECTION_DETAIL: Record<LibrarySection, string> = {
  runtimes: "下载、登记和管理供实例绑定的 Java 运行时。",
  cores: "选择核心版本和构建，下载到共享缓存，也可前往匹配实例准备核心。",
  sources: "查看程序使用的下载来源，以及当前实例已记录的文件与校验信息。",
  imports: "整合包 ZIP/目录/mrpack 导入向导：预检、暂存安装、校验、原子生效、取消/回滚。未信任脚本不静默执行。",
  licenses: "查看应用附带的声明、第三方许可证和使用条款。",
};

export function LibraryPage({
  section,
  downloadInstanceId,
  api,
  meta,
  instances,
  reloadInstances,
  onNotify,
}: {
  section: LibrarySection;
  downloadInstanceId?: string;
  api: ApiClient;
  meta: Meta | null;
  instances?: AsyncState<InstanceListResponse>;
  reloadInstances?: () => void;
  onNotify: (message: string) => void;
}) {
  if (section === "runtimes") return <LibraryRuntimes api={api} meta={meta} onNotify={onNotify} />;

  return <LibraryFrame section={section}>
    {section === "cores" ? (
      <CoreLibraryPanel api={api} meta={meta} instances={instances} reloadInstances={reloadInstances} />
    ) : section === "sources" ? (
      meta && <DownloadSourcesPanel key={downloadInstanceId} api={api} meta={meta} downloadInstanceId={downloadInstanceId} />
    ) : section === "imports" ? (
      <ImportInspectPanel api={api} onNotify={onNotify} manageFiles={meta?.canInspectDownloadResources} />
    ) : <ProjectNoticesPanel />}
  </LibraryFrame>;
}

function LibraryFrame({ section, actions, children }: { section: LibrarySection; actions?: ReactNode; children: ReactNode }) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    title.current?.focus();
  }, [section]);

  return (
    <section className="page" aria-labelledby="library-title">
      <header className="page__header">
        <div>
          <h1 id="library-title" className="page__title" ref={title} tabIndex={-1}>
            {LIBRARY_TITLES[section]}
          </h1>
          <p className="page__subtitle">{SECTION_DETAIL[section]}</p>
        </div>
        {actions ? <div className="page__actions">{actions}</div> : null}
      </header>

      <nav className="library-subnav" aria-label="资源库页面">
        {LIBRARY_SECTIONS.map(item => <a key={item} href={routeToHash({ kind: "library", section: item })}
          aria-current={section === item ? "page" : undefined} className="btn btn--secondary">{LIBRARY_TITLES[item]}</a>)}
      </nav>

      {children}
    </section>
  );
}

function LibraryRuntimes({ api, meta, onNotify }: { api: ApiClient; meta: Meta | null; onNotify: (message: string) => void }) {
  const [runtimes, reload] = useAsync(() => api.listRuntimes(), [api]);
  return <LibraryFrame section="runtimes" actions={<Button variant="ghost" onClick={reload} title="重新读取运行时列表">
    <IconRefresh size={14} /> 刷新
  </Button>}>
    {runtimes.data?.canDownload ? <JavaLibraryDownload api={api} reload={reload} /> : null}
    {runtimes.data?.canManage ? <JavaRuntimeSetup api={api} reload={reload} /> : null}
    <RuntimeTable api={api} state={runtimes} meta={meta} reload={reload} onNotify={onNotify} />
  </LibraryFrame>;
}

type DirectoryPickerReply =
  | { state: "cancelled" }
  | { state: "inspected"; inspection: ImportInspectResponse }
  | { state: "error"; reason?: string };

type DirectoryPickerWindow = Window & {
  webkit?: { messageHandlers?: { chooseImportDirectory?: { postMessage(choice: null): Promise<DirectoryPickerReply> } } };
};

export function ImportInspectPanel({ api, onNotify, manageFiles }: { api: ApiClient; onNotify: (message: string) => void; manageFiles?: boolean }) {
  const [path, setPath] = useState("");
  const [inspecting, setInspecting] = useState(false);
  const [pickingDirectory, setPickingDirectory] = useState(false);
  const picker = (window as DirectoryPickerWindow).webkit?.messageHandlers?.chooseImportDirectory;
  const hasNativePicker = typeof picker?.postMessage === "function";
  const [result, setResult] = useState<ImportInspectResponse | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [inbox, setInbox] = useState<ImportInboxResponse | null>(null);
  const [inboxLoading, setInboxLoading] = useState(false);
  const [inboxError, setInboxError] = useState<unknown>(null);
  const [commitName, setCommitName] = useState(() => `import-${Math.random().toString(36).slice(2, 9)}`);
  const [explicitMcVersion, setExplicitMcVersion] = useState("");
  const [explicitCore, setExplicitCore] = useState("vanilla");
  const [commitPort, setCommitPort] = useState(() => String(30000 + Math.floor(Math.random() * 9000)));
  const [commitConfirmed, setCommitConfirmed] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [commitStarted, setCommitStarted] = useState(false);
  const [commitOp, setCommitOp] = useState<OperationRecord | null>(null);
  const [commitError, setCommitError] = useState<unknown>(null);
  const [createdInstanceId, setCreatedInstanceId] = useState<string | null>(null);
  const [commitResultMissing, setCommitResultMissing] = useState(false);
  const epoch = useRef(0);
  const inboxEpoch = useRef(0);
  const commitEpoch = useRef(0);

  function updatePath(next: string) {
    epoch.current += 1; // changing path invalidates any late inspect response
    commitEpoch.current += 1;
    setPath(next);
    setResult(null);
    setError(null);
    setInspecting(false);
    setCommitStarted(false); setCommitOp(null); setCommitError(null); setCreatedInstanceId(null); setCommitResultMissing(false);
    setExplicitMcVersion(""); setExplicitCore("vanilla"); setCommitConfirmed(false);
  }

  function validInboxName(name: string): boolean {
    return /^[\p{L}\p{N}_. -]{1,128}$/u.test(name) && !name.startsWith('.') && !/\.(?:tmp|partial|part)$/i.test(name) && name.trim() === name;
  }

  async function loadInbox() {
    if (inboxLoading) return;
    const epochAtStart = ++inboxEpoch.current;
    setInboxLoading(true); setInboxError(null); setInbox(null);
    try {
      const next = await api.listImportInbox();
      if (epochAtStart !== inboxEpoch.current) return;
      setInbox(next);
    } catch (caught) {
      if (epochAtStart === inboxEpoch.current) setInboxError(caught);
    } finally {
      if (epochAtStart === inboxEpoch.current) setInboxLoading(false);
    }
  }

  async function inspect() {
    const target = path;
    if (!validInboxName(target) || inspecting) return;
    const epochAtStart = ++epoch.current;
    const pathAtStart = target;
    setInspecting(true); setError(null); setResult(null);
    try {
      const next = await api.inspectImport(pathAtStart);
      if (epochAtStart !== epoch.current) return;
      acceptInspection(next);
    } catch (caught) {
      if (epochAtStart === epoch.current) setError(caught);
    } finally {
      if (epochAtStart === epoch.current) setInspecting(false);
    }
  }

  function acceptInspection(next: ImportInspectResponse) {
    commitEpoch.current += 1;
    setResult(next);
    setCommitStarted(false); setCommitOp(null); setCommitError(null); setCreatedInstanceId(null); setCommitResultMissing(false);
    setExplicitMcVersion(""); setExplicitCore("vanilla"); setCommitConfirmed(false);
    onNotify("导入包已预检。确认创建前不会写入实例。");
  }

  async function chooseDirectory() {
    if (!picker || pickingDirectory || inspecting || committing) return;
    setPickingDirectory(true);
    try {
      const reply = await picker.postMessage(null);
      if (reply.state === "cancelled") return;
      if (reply.state !== "inspected") {
        const reason = reply.reason;
        throw new Error(reason === "DIRECTORY_UNREADABLE_OR_UNSAFE"
          ? "无法读取或安全暂存所选目录。请检查权限、链接、大小和可用磁盘空间。"
          : "桌面目录预检未完成。请重试，或将整合包放入导入收件箱。");
      }
      setPath("");
      setError(null);
      acceptInspection(reply.inspection);
    } catch (caught) {
      setError(caught);
    } finally {
      setPickingDirectory(false);
    }
  }

  function isValidName(value: string): boolean {
    const n = value.trim();
    return n.length >= 1 && n.length <= 80;
  }
  function parsePort(value: string): number | null | undefined {
    if (!value.trim()) return null;
    if (!/^\d+$/.test(value.trim())) return undefined;
    const n = Number(value);
    return Number.isSafeInteger(n) && n >= 1 && n <= 65535 ? n : undefined;
  }
  async function pollImportOperation(opId: string, epochAtStart: number): Promise<void> {
    for (let i = 0; i < 160; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 750));
      if (epochAtStart !== commitEpoch.current) return;
      let polled;
      try { polled = await api.getOperation(opId); }
      catch (caught) {
        if (epochAtStart !== commitEpoch.current) return;
        setCommitError(caught);
        return;
      }
      if (epochAtStart !== commitEpoch.current) return;
      if (polled.operation.id !== opId) return;
      setCommitOp(polled.operation);
      if (polled.operation.kind !== "import.commit") return;
      if (polled.operation.state === "succeeded") {
        const id = polled.operation.result?.instanceId;
        if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
          setCommitResultMissing(true);
          onNotify("导入 Operation 已 succeeded，但没有可用的 sanitized instanceId；不猜测 instance，需人工刷新核对");
          return;
        }
        setCreatedInstanceId(id);
        onNotify(`已创建新实例 ${id}（仅 selection/manifest；未安装 core/Java、未复制 EULA、未启动）`);
        return;
      }
      if (polled.operation.state === "failed" || polled.operation.state === "cancelled") {
        setCommitError(new Error(`导入${polled.operation.state === "failed" ? "失败" : "已取消"}：${polled.operation.error?.message ?? "后端 Operation 终止"}；未自动重试`));
        return;
      }
      // queued/running/committing/nonterminal: keep polling, never claim success.
    }
    setCommitError(new Error("导入 Operation 状态未知（轮询窗口结束）；不会把未知当成功，也不会自动重试。"));
  }

  async function resumeImportOperation() {
    if (!commitOp || committing || createdInstanceId) return;
    const epochAtStart = ++commitEpoch.current;
    setCommitting(true); setCommitError(null);
    try { await pollImportOperation(commitOp.id, epochAtStart); }
    finally { if (epochAtStart === commitEpoch.current) setCommitting(false); }
  }

  async function commitImport() {
    if (!result || !canCommitNewInstance || !planEligibleForCommit || committing || commitStarted) return;
    const planIdAtStart = result.planId;
    const name = commitName.trim();
    const port = parsePort(commitPort);
    if (!isValidName(name) || port === undefined || !commitConfirmed) return;
    const epochAtStart = ++commitEpoch.current;
    setCommitting(true); setCommitError(null); setCommitOp(null); setCreatedInstanceId(null); setCommitResultMissing(false);
    try {
      const created = await api.commitImport({
        planId: planIdAtStart,
        confirm: true,
        name,
        port,
        ...(planVersion ? {} : { mcVersion: explicitMcVersion.trim(), core: explicitCore }),
      });
      if (epochAtStart !== commitEpoch.current) return;
      if (created.ok !== true || created.meta !== true || created.planId !== planIdAtStart || created.operation?.kind !== "import.commit" || created.operation?.instanceId !== null) {
        setCommitError(new Error("导入提交响应身份不匹配，未确认创建。"));
        return;
      }
      setCommitStarted(true);
      const opId = created.operation.id;
      setCommitOp(created.operation);
      await pollImportOperation(opId, epochAtStart);
    } catch (caught) {
      if (epochAtStart === commitEpoch.current) setCommitError(caught);
    } finally {
      if (epochAtStart === commitEpoch.current) setCommitting(false);
    }
  }

  const pathDenied = error instanceof ApiError && error.code === "PATH_FORBIDDEN";
  const permissionDenied = error instanceof ApiError && error.status === 403 && !pathDenied;
  const routeUnavailable = error instanceof ApiError && (error.status === 501 || (error.status === 404 && error.code === "NOT_FOUND"));
  const plan = result?.plan as Record<string, unknown> | undefined;
  const files = Array.isArray(plan?.files) ? plan.files.length : typeof plan?.fileCount === "number" ? plan.fileCount : null;
  const blockers = Array.isArray(plan?.blockers) ? plan.blockers.length : typeof plan?.blockerCount === "number" ? plan.blockerCount : null;
  const warnings = Array.isArray(plan?.warnings) ? plan.warnings.length : typeof plan?.warningCount === "number" ? plan.warningCount : null;
  const commitCapability = result?.meta?.commitNewInstance;
  // Exclusive explicit gate: old plan status/blockers/readOnly are never commit authority.
  const canCommitNewInstance = commitCapability?.contract === "mc001.import-commit-new-instance/v1"
    && commitCapability.version === 1
    && commitCapability.enabled === true
    && commitCapability.target === "new-instance-only"
    && commitCapability.instanceIdAccepted === false;
  // Capability authorizes mutation, but only an eligible pre-inspected plan may be submitted.
  const planEligibleForCommit = plan?.status === "ready-for-confirmation" && blockers === 0;
  const planGame = plan && typeof plan.game === "object" && plan.game !== null ? plan.game as Record<string, unknown> : null;
  const planVersion = typeof planGame?.minecraft === "string" ? planGame.minecraft : null;
  const needsExplicitVersion = !planVersion;
  const explicitVersionValid = /^\d+\.\d+(\.\d+)?$/.test(explicitMcVersion.trim());
  const versionSatisfied = Boolean(planVersion) || explicitVersionValid;
  const parsedPort = parsePort(commitPort);

  return (
    <div className="form">
      <Banner tone="info">
        {hasNativePicker
          ? "选择任意可读的整合包目录可暂存并预检；确认前不会创建实例。也可从导入收件箱选择。"
          : "浏览器可使用服务器导入收件箱。要选择电脑上的任意目录，请在 macOS 桌面应用打开此页，或将整合包交给服务器管理员放入导入收件箱。"}
      </Banner>
      <div className="table-actions">
        {hasNativePicker ? <Button variant="primary" onClick={() => void chooseDirectory()} disabled={pickingDirectory || inspecting || committing}>
          {pickingDirectory ? "等待目录选择或预检…" : "选择目录…"}
        </Button> : null}
        <Button variant="ghost" onClick={() => void loadInbox()} disabled={inboxLoading}>{inboxLoading ? "读取收件箱…" : "加载收件箱列表"}</Button>
      </div>
      {inboxLoading ? <Spinner label="读取导入收件箱" /> : null}
      {inboxError instanceof ApiError && inboxError.status === 403 ? (
        <Banner tone="warning">读取收件箱需要 operate 权限；未显示任何收件箱名称。</Banner>
      ) : inboxError instanceof ApiError && inboxError.status === 404 ? (
        <Banner tone="warning">当前后端没有收件箱列表 API（旧后端 404）；请手动输入收件箱内 literal 名称，不使用任意路径。仅预检仍会由后端校验该名称。</Banner>
      ) : inboxError ? (
        <ErrorState error={inboxError} compact />
      ) : null}
      {inbox ? (
        <div>
          <p className="field-hint">收件箱短名单（literal names，{inbox.count} 项{inbox.truncated ? "，已截断" : ""}{inbox.skippedUnsafe > 0 ? `，跳过不安全项 ${inbox.skippedUnsafe}` : ""}）；点击名称填入下方，仍需点击“仅预检”。</p>
          {inbox.items.length === 0 ? <p className="section-hint">导入收件箱为空。</p> : (
            <div className="table-actions" role="list" aria-label="导入收件箱名称">
              {inbox.items.map(name => <span className="table-actions" key={name}>
                <Button variant="secondary" onClick={() => updatePath(name)} disabled={pickingDirectory}>{name}</Button>
                {manageFiles && /\.(?:mrpack|zip|jar)$/i.test(name) ? <ResourceFileActions api={api} resource={{ kind: "inbox-file", id: name }} /> : null}
              </span>)}
            </div>
          )}
        </div>
      ) : null}
      <label className="field">
        <span className="field__label">导入包名称（请先放到后端导入收件箱）</span>
        <input className="field__input mono" value={path} disabled={pickingDirectory} onChange={(event) => updatePath(event.target.value)} maxLength={128} placeholder="pack.mrpack" spellCheck={false} aria-invalid={path.trim().length > 0 && !validInboxName(path)} />
      </label>
      {path.trim().length > 0 && !validInboxName(path) ? <p className="form-error" role="alert">名称必须是收件箱内单个 literal 名称（不含 /、\\、.、.. 或首尾空格）。</p> : null}
      <div className="table-actions">
        <Button variant="primary" onClick={() => void inspect()} disabled={!path.trim() || !validInboxName(path) || inspecting || pickingDirectory}>{inspecting ? "预检中…" : "仅预检（不安装）"}</Button>
        {result ? <Button variant="secondary" onClick={() => updatePath(path)} disabled={inspecting}>清除结果</Button> : null}
      </div>
      {inspecting ? <Spinner label="正在预检导入包" /> : null}
      {error ? (
        <div>
          <ErrorState error={error} compact />
          {permissionDenied ? <Banner tone="warning">需要 operate 权限；本次没有安装、写入或执行任何文件。</Banner> : null}
          {pathDenied ? <Banner tone="warning">路径不在后端允许的导入收件箱内。</Banner> : null}
          {routeUnavailable ? <Banner tone="warning">当前后端未提供 imports/inspect 路由；未显示假计划。</Banner> : null}
        </div>
      ) : null}
      {result ? (
        <section className="ai-pane" aria-label="导入预检结果">
          <Banner tone="success">
            {typeof plan?.fileCount === "number" ? "已预检 · 尚未创建实例。" : "已预检 · 仅计划，未安装/未写入。"}planId <span className="mono">{result.planId.slice(0, 16)}…</span>
            {result.expiresAt ? ` · expires ${result.expiresAt}` : ""}
          </Banner>
          <dl className="facts-grid">
            <div className="fact"><dt>格式</dt><dd>{typeof plan?.format === "string" ? plan.format : "未提供"}</dd></div>
            <div className="fact"><dt>文件记录</dt><dd>{files ?? "未提供"}</dd></div>
            <div className="fact"><dt>blockers</dt><dd>{blockers ?? "未提供"}</dd></div>
            <div className="fact"><dt>warnings</dt><dd>{warnings ?? "未提供"}</dd></div>
          </dl>
          {Array.isArray(plan?.blockerCodes) && plan.blockerCodes.length ? (
            <p className="field-hint">阻断原因：{plan.blockerCodes.join("、")}</p>
          ) : null}
          <ImportSetupSummary setup={result.setup ?? null} />
          {canCommitNewInstance && planEligibleForCommit ? (
            <section className="ai-pane" aria-label="创建新实例（导入计划提交）">
              <h2 className="section-title">创建新实例（仅 selection/manifest）</h2>
              <Banner tone="warning">
                只会创建新实例并写入导入 selection/manifest；不安装 core/Java、不复制 EULA、不启动，不覆盖任何已有实例。
                name 不唯一，最终身份只用后端 sanitized result.instanceId。listen port 默认随机，可修改；冲突由后端拒绝。
              </Banner>
              <label className="field">
                <span className="field__label">新实例名称（1–80 字符）</span>
                <input className="field__input" value={commitName} onChange={(e) => setCommitName(e.target.value)} disabled={commitStarted || committing} maxLength={80} />
              </label>
              {needsExplicitVersion ? (
                <div>
                  <Banner tone="warning">
                    该导入包没有可识别的 game.minecraft。必须输入你已测试的 Minecraft 版本（形如 1.21 / 1.21.4）；不会自动选择最新版本。
                  </Banner>
                  <label className="field">
                    <span className="field__label">Minecraft 版本（必填，按实际来源填写）</span>
                    <input className="field__input mono" value={explicitMcVersion} onChange={(e) => setExplicitMcVersion(e.target.value)} disabled={commitStarted || committing} placeholder="1.21.4" inputMode="numeric" />
                  </label>
                  {!explicitVersionValid && explicitMcVersion.trim() ? <p className="form-error" role="alert">版本需形如 1.21 或 1.21.4；不会自动补全或选择最新。</p> : null}
                  <label className="field">
                    <span className="field__label">核心（可选；目录无可信 loader 时保守默认 Vanilla）</span>
                    <select className="field__input" value={explicitCore} onChange={(e) => setExplicitCore(e.target.value)} disabled={commitStarted || committing}>
                      {["vanilla", "paper", "purpur", "folia", "fabric", "forge", "neoforge"].map((core) => <option key={core} value={core}>{core}</option>)}
                    </select>
                  </label>
                  <p className="field-hint">可选核心仅写入实例元数据；后端不校验目录内容与 core 的兼容性，不安装/校验 core，也不声明可启动或 ready。未知目录保守默认 Vanilla。</p>
                </div>
              ) : null}
              <label className="field">
                <span className="field__label">监听端口（1–65535；默认随机，可改为空）</span>
                <input className="field__input mono" value={commitPort} onChange={(e) => setCommitPort(e.target.value)} disabled={commitStarted || committing} inputMode="numeric" />
              </label>
              <label className="checkline">
                <input type="checkbox" checked={commitConfirmed} onChange={(e) => setCommitConfirmed(e.target.checked)} disabled={commitStarted || committing} />
                <span>我确认用该预检计划和上述 name/port 创建**新实例**；不覆盖已有实例。</span>
              </label>
              <Button variant="danger" onClick={() => void commitImport()} disabled={pickingDirectory || !commitConfirmed || committing || commitStarted || !isValidName(commitName) || parsedPort === undefined || !versionSatisfied}>
                {committing ? "创建中…" : commitStarted ? "已提交，等待 Operation" : "确认创建新实例"}
              </Button>
              {parsedPort === undefined ? <p className="form-error">端口必须是 1–65535 的整数，或留空。</p> : null}
              {commitOp ? <p className="inline-note" role="status">Operation {commitOp.id.slice(0, 12)}…：{commitOp.state}{commitOp.progress?.phase ? ` · ${commitOp.progress.phase}` : ""}</p> : null}
              {commitStarted && commitOp && !createdInstanceId && commitOp.state !== "failed" && commitOp.state !== "cancelled" ? (
                <Button variant="secondary" onClick={() => void resumeImportOperation()} disabled={committing}>{committing ? "查询中…" : "继续查询现有 Operation（不重新提交）"}</Button>
              ) : null}
              {commitError ? <ErrorState error={commitError} compact /> : null}
              {commitResultMissing ? <Banner tone="warning">Operation 已 succeeded，但既有 API 没有返回 sanitized instanceId；不猜实例，请人工刷新实例列表/核对。没有声明 core/Java/EULA 已安装。</Banner> : null}
              {createdInstanceId ? <Banner tone="success">
                已创建新实例：<span className="mono">{createdInstanceId}</span>（仅 selection/manifest；未安装 core/Java、未复制 EULA、未启动）。{" "}
                <a href={routeToHash({ kind: "library", section: "sources", instanceId: createdInstanceId })}>查看导入文件记录</a>
              </Banner> : null}
            </section>
          ) : null}
          {!canCommitNewInstance ? <Banner tone="warning">后端未声明可提交的新实例契约（meta.commitNewInstance contract/version/enabled/target/instanceIdAccepted 必须精确匹配）；只展示预检，不提供创建/安装按钮。</Banner> : !planEligibleForCommit ? <Banner tone="warning">当前预检计划不可提交（status={String(plan?.status ?? "unknown")}，blockers={blockers ?? "未知"}）；不提供创建按钮。</Banner> : null}
          <p className="field-hint">预检成功不代表 receipt、ready、已安装、Java/core 就绪或可启动；创建成功后也不声明这些状态。</p>
        </section>
      ) : null}
    </div>
  );
}

function ImportSetupSummary({ setup }: { setup: ImportSetupEnvelope | null }) {
  if (!setup || setup.schema !== 'mc001.import-setup-envelope/v1' || !setup.installation || !setup.selection || !setup.inventory) return <p className="section-hint">后端未返回可识别的准备状态；receipt、inventory、ready 状态未知，不推断为未安装。</p>;
  return (
    <div>
      <h2 className="section-title">安装前置状态（只读）</h2>
      <p className="field-hint" role="note">
        setup 只是预检元数据：phase={setup.phase} · installation={setup.installation.status} · receiptPresent=null · receiptStateObserved=false ·
        inventory={setup.inventory.status} · persisted=false · claims.ready=false · claims.started=false。
        receiptPresent=null 不等于 false/未安装；不提供 advanced setup/commit 按钮。
      </p>
      <dl className="facts-grid">
        <div className="fact"><dt>选择核心</dt><dd>{setup.selection.core ?? "未提供"}</dd></div>
        <div className="fact"><dt>Minecraft</dt><dd>{setup.selection.mcVersion ?? "未提供"}</dd></div>
        <div className="fact"><dt>loader</dt><dd>{[setup.selection.loader, setup.selection.loaderVersion].filter(Boolean).join(" ") || "未提供"}</dd></div>
        <div className="fact"><dt>targetKind</dt><dd>{setup.installation.targetKind}</dd></div>
      </dl>
      {setup.confirmations?.length ? (
        <ul className="plan__warnings">
          {setup.confirmations.map((c) => <li key={c.code}>{c.code}：{c.status}{c.requiredBeforeStart ? "（启动前要求）" : ""}</li>)}
        </ul>
      ) : null}
    </div>
  );
}

const RUNTIME_DELETE_REASONS: Record<string, string> = {
  pinned_by_user: "该运行时已锁定",
  system_java: "该运行时由系统管理",
  instance_binding: "有实例当前绑定到该运行时",
  historical_binding: "实例的历史绑定仍引用该运行时",
  running_instance: "服务端进程仍使用该运行时",
  user_owned: "该运行时由用户管理",
  runtime_unavailable: "该运行时当前不可用",
  runtime_files_unavailable: "无法核对托管运行时目录",
};

const RUNTIME_STATES = { active: "可用", deprecated: "旧版本", staged: "暂存", missing: "文件缺失" };

function RuntimeTable({
  api,
  state,
  meta,
  reload,
  onNotify,
}: {
  api: ApiClient;
  state: AsyncState<RuntimeListResponse>;
  meta: Meta | null;
  reload: () => void;
  onNotify: (message: string) => void;
}) {
  const [preview, setPreview] = useState<RuntimeDeletePreview | null>(null);
  const [changing, setChanging] = useState(false);
  const [changeError, setChangeError] = useState<unknown>(null);

  async function run(runtimeId: string, action: "preview" | "remove" | "restore") {
    setChanging(true);
    setChangeError(null);
    try {
      if (action === "preview") {
        setPreview(null);
        setPreview(await api.previewRuntimeDelete(runtimeId));
        return;
      }
      if (action === "remove") await api.deleteRuntime(runtimeId);
      else await api.restoreRuntime(runtimeId);
      setPreview(null);
      onNotify(action === "remove" ? "Java 已回收，可从运行时列表恢复" : "Java 已恢复");
      reload();
    } catch (error) {
      setChangeError(error);
      if (action !== "preview") reload();
    } finally {
      setChanging(false);
    }
  }

  if (state.status === "loading" && !state.data) {
    return (
      <div className="center-block">
        <Spinner label="正在读取 Java 运行时" />
      </div>
    );
  }
  if (state.status === "error") {
    const declared = meta?.capabilities.runtimes ?? false;
    return (
      <div>
        <ErrorState error={state.error} onRetry={reload} />
        {declared ? (
          <p className="inline-note" role="status">
            注意：后端 meta.capabilities.runtimes=true，但该接口当前返回错误。已按真实错误显示，未伪造列表。
          </p>
        ) : null}
      </div>
    );
  }
  const items = state.data?.items ?? [];
  if (items.length === 0) {
    return (
      <EmptyState
        title="尚未登记 Java 运行时"
        description="可登记本机 Java 或从本地归档安装托管运行时。"
      />
    );
  }
  return (
    <div className="table-wrap">
      {changeError ? <ErrorState error={changeError} compact /> : null}
      <table className="table">
        <caption className="sr-only">已登记的 Java 运行时</caption>
        <thead>
          <tr>
            <th scope="col">厂商 / 版本</th>
            <th scope="col">架构</th>
            <th scope="col">来源</th>
            <th scope="col">校验</th>
            <th scope="col">状态</th>
            <th scope="col">引用</th>
            <th scope="col">操作</th>
          </tr>
        </thead>
        <tbody>
          {items.map((runtime) => (
            <tr key={runtime.id}>
              <td>
                <span className="cell-strong">
                  {runtime.vendor} {runtime.version}
                </span>
                {runtime.build ? <span className="cell-sub">build {runtime.build}</span> : null}
                <span className="cell-sub mono">{runtime.id}</span>
              </td>
              <td>{runtime.arch}{runtime.rosetta ? <span className="cell-sub">Rosetta</span> : null}</td>
              <td>{runtime.kind === "managed" ? "托管" : runtime.kind === "user" ? "用户所有" :
                runtime.kind === "system_detected" ? "系统" : runtime.source ?? runtime.sourceKind ?? "未提供"}</td>
              <td title={runtime.sha256 ?? undefined}>{runtime.verifiedAtMs != null || runtime.verified ? "已校验" : "未校验"}</td>
              <td>
                {runtime.needsRebind ? "需重新登记并绑定" : runtime.recoverable ? runtime.quarantinedAtMs ? "已回收" : "回收中断" :
                  runtime.state ? RUNTIME_STATES[runtime.state] : "未提供"}
                {runtime.pinnedByUser || runtime.pinned ? <span className="cell-sub">已锁定</span> : null}
              </td>
              <td>{runtime.refCount ?? "未提供"}{runtime.activeRefCount !== undefined ? <span className="cell-sub">当前 {runtime.activeRefCount}</span> : null}</td>
              <td>
                {meta?.canInspectDownloadResources && state.data?.canDownload ? (
                  <ResourceFileActions api={api} resource={{ kind: "runtime", id: runtime.id }} />
                ) : null}
                {state.data?.canManage && (!runtime.recoverable || !runtime.quarantinedAtMs) ? (
                  <Button variant="ghost" disabled={changing} onClick={() => void run(runtime.id, "preview")}>回收预检</Button>
                ) : null}
                {state.data?.canManage && runtime.recoverable ? (
                  <Button variant="secondary" disabled={changing} onClick={() => void run(runtime.id, "restore")}>恢复 Java</Button>
                ) : null}
                {preview?.runtimeId === runtime.id ? (
                  <div>
                    <p role="status">{preview.allowed ? "该运行时可回收，回收后可恢复。" :
                      RUNTIME_DELETE_REASONS[preview.reason ?? ""] ?? "该运行时当前无法回收"}</p>
                    {preview.allowed ? (
                      <Button variant="danger" disabled={changing} onClick={() => void run(runtime.id, "remove")}>确认回收</Button>
                    ) : null}
                    <Button variant="ghost" disabled={changing} onClick={() => setPreview(null)}>关闭预检</Button>
                  </div>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
