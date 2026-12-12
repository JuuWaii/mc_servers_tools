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
  imports: "从整合包或服务器目录创建实例。先预检，再确认导入。",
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
    <section className="page library-page" aria-labelledby="library-title">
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
    <div className="library-panels">
      {runtimes.data?.canDownload ? <JavaLibraryDownload api={api} reload={reload} /> : null}
      <section className="library-section" aria-labelledby="registered-java-title">
        <h2 className="section-title" id="registered-java-title">已登记的 Java</h2>
        <RuntimeTable api={api} state={runtimes} meta={meta} reload={reload} onNotify={onNotify} />
      </section>
      {runtimes.data?.canManage ? <section className="library-section" aria-labelledby="java-maintenance-title">
        <h2 className="section-title" id="java-maintenance-title">维护本机 Java</h2>
        <JavaRuntimeSetup api={api} reload={reload} />
      </section> : null}
    </div>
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
    <div className="library-panels import-flow">
      {hasNativePicker ? <section className="library-section" aria-labelledby="native-import-title">
        <h2 className="section-title" id="native-import-title">从本机选择目录</h2>
        <p className="section-hint">选择目录后先检查内容。确认前只生成预检计划。</p>
        <Button variant="primary" onClick={() => void chooseDirectory()} disabled={pickingDirectory || inspecting || committing}>
          {pickingDirectory ? "正在选择或预检…" : "选择目录…"}
        </Button>
      </section> : null}
      <section className="library-section" aria-labelledby="inbox-import-title">
      <div className="library-section__heading">
        <h2 className="section-title" id="inbox-import-title">导入收件箱</h2>
        <Button variant="ghost" onClick={() => void loadInbox()} disabled={inboxLoading}>{inboxLoading ? "读取收件箱…" : "加载收件箱列表"}</Button>
      </div>
      <p className="section-hint">选取管理员放入收件箱的整合包，也可直接输入包名。</p>
      {!hasNativePicker ? <p className="field-hint">本机目录可在 macOS 桌面应用打开此页后选择。</p> : null}
      {inboxLoading ? <Spinner label="读取导入收件箱" /> : null}
      {inboxError instanceof ApiError && inboxError.status === 403 ? (
        <Banner tone="warning">需要实例操作权限才能读取收件箱。</Banner>
      ) : inboxError instanceof ApiError && inboxError.status === 404 ? (
        <Banner tone="warning">收件箱列表不可用。可直接输入收件箱内的包名进行预检。</Banner>
      ) : inboxError ? (
        <ErrorState error={inboxError} compact />
      ) : null}
      {inbox ? (
        <div>
          <p className="field-hint">收件箱 · {inbox.count} 项{inbox.truncated ? "（部分显示）" : ""}{inbox.skippedUnsafe > 0 ? ` · 已跳过不安全项 ${inbox.skippedUnsafe}` : ""}</p>
          {inbox.items.length === 0 ? <p className="section-hint">导入收件箱为空。</p> : (
            <div className="library-file-list" role="list" aria-label="导入收件箱名称">
              {inbox.items.map(name => <span className="library-file-row" role="listitem" key={name}>
                <Button variant="secondary" onClick={() => updatePath(name)} disabled={pickingDirectory}>{name}</Button>
                {manageFiles && /\.(?:mrpack|zip|jar)$/i.test(name) ? <ResourceFileActions api={api} resource={{ kind: "inbox-file", id: name }} /> : null}
              </span>)}
            </div>
          )}
        </div>
      ) : null}
      <label className="field">
        <span className="field__label">导入包名称</span>
        <input className="field__input mono" value={path} disabled={pickingDirectory} onChange={(event) => updatePath(event.target.value)} maxLength={128} placeholder="pack.mrpack" spellCheck={false} aria-invalid={path.trim().length > 0 && !validInboxName(path)} />
      </label>
      {path.trim().length > 0 && !validInboxName(path) ? <p className="form-error" role="alert">请填写收件箱中的单个包名，避免路径和首尾空格。</p> : null}
      <div className="table-actions">
        <Button variant="primary" onClick={() => void inspect()} disabled={!path.trim() || !validInboxName(path) || inspecting || pickingDirectory}>{inspecting ? "预检中…" : "仅预检（不安装）"}</Button>
        {result ? <Button variant="secondary" onClick={() => updatePath(path)} disabled={inspecting}>清除结果</Button> : null}
      </div>
      </section>
      {inspecting ? <Spinner label="正在预检导入包" /> : null}
      {error ? (
        <div>
          <ErrorState error={error} compact />
          {permissionDenied ? <Banner tone="warning">需要实例操作权限才能预检。</Banner> : null}
          {pathDenied ? <Banner tone="warning">路径不在后端允许的导入收件箱内。</Banner> : null}
          {routeUnavailable ? <Banner tone="warning">此版本暂不提供导入预检。</Banner> : null}
        </div>
      ) : null}
      {result ? (
        <section className="library-section" aria-label="导入预检结果">
          <h2 className="section-title">预检结果</h2>
          <p role="status">已完成预检。</p>
          <dl className="facts-grid">
            <div className="fact"><dt>格式</dt><dd>{typeof plan?.format === "string" ? plan.format : "未提供"}</dd></div>
            <div className="fact"><dt>文件记录</dt><dd>{files ?? "未提供"}</dd></div>
            <div className="fact"><dt>阻止导入的问题</dt><dd>{blockers ?? "未提供"}</dd></div>
            <div className="fact"><dt>提醒</dt><dd>{warnings ?? "未提供"}</dd></div>
          </dl>
          {Array.isArray(plan?.blockerCodes) && plan.blockerCodes.length ? (
            <p className="field-hint">阻断原因：{plan.blockerCodes.join("、")}</p>
          ) : null}
          <details className="library-details">
            <summary>计划与校验详情</summary>
            <p className="field-hint">计划 <span className="mono">{result.planId}</span>{result.expiresAt ? ` · 有效期至 ${result.expiresAt}` : ""}</p>
            <ImportSetupSummary setup={result.setup ?? null} />
          </details>
          {canCommitNewInstance && planEligibleForCommit ? (
            <section className="library-section library-import-confirm" aria-label="创建新实例（导入计划提交）">
              <h2 className="section-title">确认导入</h2>
              <Banner tone="warning">
                导入会新建独立实例。创建后仍需安装核心、绑定 Java，并在首次启动前接受 EULA。
              </Banner>
              <label className="field">
                <span className="field__label">新实例名称（1–80 字符）</span>
                <input className="field__input" value={commitName} onChange={(e) => setCommitName(e.target.value)} disabled={commitStarted || committing} maxLength={80} />
              </label>
              {needsExplicitVersion ? (
                <div>
                  <Banner tone="warning">
                    未能识别游戏版本。请填写与整合包匹配的 Minecraft 版本。
                  </Banner>
                  <label className="field">
                    <span className="field__label">Minecraft 版本（必填，按实际来源填写）</span>
                    <input className="field__input mono" value={explicitMcVersion} onChange={(e) => setExplicitMcVersion(e.target.value)} disabled={commitStarted || committing} placeholder="1.21.4" inputMode="numeric" />
                  </label>
                  {!explicitVersionValid && explicitMcVersion.trim() ? <p className="form-error" role="alert">请填写类似 1.21 或 1.21.4 的版本。</p> : null}
                  <label className="field">
                    <span className="field__label">核心（可选）</span>
                    <select className="field__input" value={explicitCore} onChange={(e) => setExplicitCore(e.target.value)} disabled={commitStarted || committing}>
                      {["vanilla", "paper", "purpur", "folia", "fabric", "forge", "neoforge"].map((core) => <option key={core} value={core}>{core}</option>)}
                    </select>
                  </label>
                  <p className="field-hint">所选核心用于实例登记。请根据导入包的内容选择。</p>
                </div>
              ) : null}
              <label className="field">
                <span className="field__label">监听端口（1–65535；默认随机，可改为空）</span>
                <input className="field__input mono" value={commitPort} onChange={(e) => setCommitPort(e.target.value)} disabled={commitStarted || committing} inputMode="numeric" />
              </label>
              <label className="checkline">
                <input type="checkbox" checked={commitConfirmed} onChange={(e) => setCommitConfirmed(e.target.checked)} disabled={commitStarted || committing} />
                <span>我确认用该预检计划创建独立的新实例。</span>
              </label>
              <Button variant="danger" onClick={() => void commitImport()} disabled={pickingDirectory || !commitConfirmed || committing || commitStarted || !isValidName(commitName) || parsedPort === undefined || !versionSatisfied}>
                {committing ? "创建中…" : commitStarted ? "已提交，等待完成" : "确认创建新实例"}
              </Button>
              {parsedPort === undefined ? <p className="form-error">端口必须是 1–65535 的整数，或留空。</p> : null}
              {commitOp ? <p className="inline-note" role="status">{({ queued: "等待创建", running: "正在创建", succeeded: "创建步骤已完成", failed: "创建失败", cancelled: "创建已取消" } as Record<string, string>)[commitOp.state] ?? "正在核对导入状态"}</p> : null}
              {commitStarted && commitOp && !createdInstanceId && commitOp.state !== "failed" && commitOp.state !== "cancelled" ? (
                <Button variant="secondary" onClick={() => void resumeImportOperation()} disabled={committing}>{committing ? "查询中…" : "继续查询导入任务（不重新提交）"}</Button>
              ) : null}
              {commitError ? <ErrorState error={commitError} compact /> : null}
              {commitResultMissing ? <Banner tone="warning">Operation 已 succeeded，但既有 API 任务完成，暂时无法确认新实例；不猜实例，请人工刷新实例列表/核对。没有声明 core/Java/EULA 已安装。</Banner> : null}
              {createdInstanceId ? <Banner tone="success">
                已创建新实例。{" "}
                <a href={routeToHash({ kind: "instance", id: createdInstanceId, tab: "overview" })}>打开实例</a>{" "}
                <a href={routeToHash({ kind: "library", section: "sources", instanceId: createdInstanceId })}>查看导入文件记录</a>
              </Banner> : null}
            </section>
          ) : null}
          {!canCommitNewInstance ? <Banner tone="warning">当前会话仅可预检。请使用具备导入权限的会话创建实例。</Banner> : !planEligibleForCommit ? <Banner tone="warning">当前计划无法提交。请检查预检结果并解决阻止导入的问题。</Banner> : null}
        </section>
      ) : null}
    </div>
  );
}

function ImportSetupSummary({ setup }: { setup: ImportSetupEnvelope | null }) {
  if (!setup || setup.schema !== 'mc001.import-setup-envelope/v1' || !setup.installation || !setup.selection || !setup.inventory) return <p className="section-hint">暂无可识别的准备状态。</p>;
  return (
    <div>
      <p className="field-hint">准备状态 {setup.installation.status} · 内容清单 {setup.inventory.status}</p>
      <dl className="facts-grid">
        <div className="fact"><dt>选择核心</dt><dd>{setup.selection.core ?? "未提供"}</dd></div>
        <div className="fact"><dt>Minecraft</dt><dd>{setup.selection.mcVersion ?? "未提供"}</dd></div>
        <div className="fact"><dt>加载器</dt><dd>{[setup.selection.loader, setup.selection.loaderVersion].filter(Boolean).join(" ") || "未提供"}</dd></div>
        <div className="fact"><dt>目标类型</dt><dd>{setup.installation.targetKind}</dd></div>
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
    return <ErrorState error={state.error} onRetry={reload} />;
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
      <table className="table library-runtime-table">
        <caption className="sr-only">已登记的 Java 运行时</caption>
        <thead>
          <tr>
            <th scope="col">发行版</th>
            <th scope="col">状态与引用</th>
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
                <span className="cell-sub">{runtime.arch}{runtime.rosetta ? " · Rosetta" : ""} · {runtime.kind === "managed" ? "托管" :
                  runtime.kind === "user" ? "本机登记" : runtime.kind === "system_detected" ? "系统" : runtime.source ?? runtime.sourceKind ?? "来源未知"}</span>
                <details className="library-details">
                  <summary>文件与校验</summary>
                  <span className="cell-sub mono">{runtime.absPath}</span>
                  <span className="cell-sub">{runtime.verifiedAtMs != null || runtime.verified ? "已校验" : "未校验"}</span>
                  {runtime.build ? <span className="cell-sub">构建 {runtime.build}</span> : null}
                  {runtime.sha256 ? <span className="cell-sub mono">SHA-256 {runtime.sha256}</span> : null}
                  <span className="cell-sub mono">{runtime.id}</span>
                </details>
              </td>
              <td>
                {runtime.needsRebind ? "需重新登记并绑定" : runtime.recoverable ? runtime.quarantinedAtMs ? "已回收" : "回收中断" :
                  runtime.state ? RUNTIME_STATES[runtime.state] : "未提供"}
                {runtime.pinnedByUser || runtime.pinned ? <span className="cell-sub">已锁定</span> : null}
                <span className="cell-sub">引用 {runtime.refCount ?? "—"}{runtime.activeRefCount !== undefined ? ` · 当前 ${runtime.activeRefCount}` : ""}</span>
              </td>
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
