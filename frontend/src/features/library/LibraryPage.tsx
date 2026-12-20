import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { importTaskHint } from "../transfers/importTaskHint";
import { ApiClient } from "../../api/client";
import type { ImportInboxResponse, ImportInspectResponse, ImportSetupEnvelope, InstanceListResponse, Meta, RuntimeDeletePreview, RuntimeListResponse } from "../../api/types";
import { ApiError } from "../../api/errors";
import type { AsyncState } from "../../app/hooks";
import { useAsync } from "../../app/hooks";
import { LIBRARY_SECTIONS, navigate, routeToHash, type LibrarySection } from "../../app/router";
import { Banner, EmptyState, ErrorState, Spinner } from "../../components/primitives";
import { Button } from "../../components/primitives";
import { IconArchive, IconCoffee, IconCube, IconImport, IconRefresh, IconShield } from "../../components/icons";
import { useInstallTask } from "../useInstallTask";
import { installFailure, installProgress } from "../marketplace/installProgress";
import { javaRebindMessage } from "./javaRebind";
import { JavaRuntimeSetup } from "./JavaRuntimeSetup";
import { JavaLibraryDownload, type JavaSelection } from "./JavaLibraryDownload";
import { JavaReferences } from "./JavaReferences";
import { CoreLibraryPanel } from "./CoreLibraryPanel";
import { DownloadSourcesPanel } from "./DownloadSourcesPanel";
import { ResourceFileActions } from "./ResourceFileActions";
import { ProjectNoticesPanel } from "./ProjectNoticesPanel";
import { LIBRARY_TITLES } from "./library-sections";
import "./library.css";

const SECTION_ICONS = {
  runtimes: IconCoffee,
  cores: IconCube,
  sources: IconArchive,
  imports: IconImport,
  licenses: IconShield,
};

const SECTION_DETAIL: Record<LibrarySection, string> = {
  runtimes: "下载、登记和管理供实例绑定的 Java 运行时。",
  cores: "下载到共享缓存，或前往匹配的实例安装核心。",
  sources: "按实例查看已下载的文件、发布来源与校验信息。",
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
      <ImportInspectPanel api={api} reloadInstances={reloadInstances} onNotify={onNotify} manageFiles={meta?.canInspectDownloadResources} />
    ) : <ProjectNoticesPanel />}
  </LibraryFrame>;
}

function LibraryFrame({ section, actions, children }: { section: LibrarySection; actions?: ReactNode; children: ReactNode }) {
  const TitleIcon = SECTION_ICONS[section];
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    title.current?.focus();
  }, [section]);

  return (
    <section className="page library-page" aria-labelledby="library-title">
      <header className="page__header">
        <div>
          <h1 id="library-title" className="page__title" ref={title} tabIndex={-1}>
            <TitleIcon size={22} />{LIBRARY_TITLES[section]}
          </h1>
          <p className="page__subtitle">{SECTION_DETAIL[section]}</p>
        </div>
        <div className="page__actions">
          <label className="library-subnav">
            资源库
            <select className="field__input" aria-label="切换资源库页面" value={section}
              onChange={event => navigate({ kind: "library", section: event.target.value as LibrarySection })}>
              {LIBRARY_SECTIONS.map(item => <option key={item} value={item}>{LIBRARY_TITLES[item]}</option>)}
            </select>
          </label>
          {actions}
        </div>
      </header>
      {children}
    </section>
  );
}

function LibraryRuntimes({ api, meta, onNotify }: { api: ApiClient; meta: Meta | null; onNotify: (message: string) => void }) {
  // A reload may keep a previous snapshot while fetching. Never render
  // another session's records or carry its management controls across.
  const [snapshot, reload] = useAsync(async () => ({ owner: api, list: await api.listRuntimes() }), [api]);
  const runtimes: AsyncState<RuntimeListResponse> = snapshot.data && snapshot.data.owner !== api
    ? { status: "loading", data: null, error: null, loadedAtMs: null }
    : { ...snapshot, data: snapshot.data?.list ?? null };
  const selection = useRef<JavaSelection>(null);
  return <LibraryFrame section="runtimes" actions={<Button variant="ghost" onClick={reload} title="重新读取运行时列表">
    <IconRefresh size={14} /> 刷新
  </Button>}>
    <div className="library-panels">
      {runtimes.data?.canDownload ? <JavaLibraryDownload api={api} reload={reload} selection={selection} /> : null}
      <section className="library-section" aria-labelledby="registered-java-title">
        <h2 className="section-title" id="registered-java-title">已登记的 Java</h2>
        <RuntimeTable api={api} state={runtimes} meta={meta} reload={reload} onNotify={onNotify}
          chooseNative={major => selection.current?.chooseNative(major)} />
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

export function ImportInspectPanel({ api, onNotify, manageFiles, reloadInstances }: { reloadInstances?: () => void; api: ApiClient; onNotify: (message: string) => void; manageFiles?: boolean }) {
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
  const [commitPort, setCommitPort] = useState("");
  function supportsAutoPort(inspection: ImportInspectResponse | null) {
    return inspection?.meta?.autoPort === true && inspection.plan?.format === "modrinth-mrpack";
  }
  const autoPort = supportsAutoPort(result);
  const [commitConfirmed, setCommitConfirmed] = useState(false);
  const task = useInstallTask(api, "import.commit", null);
  const notified = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!task.created || notified.current === task.created) return;
    notified.current = task.created;
    reloadInstances?.();
    onNotify("新实例已创建，尚未启动。请在实例概览完成开服准备。");
  }, [task.created, reloadInstances, onNotify]);
  const epoch = useRef(0);
  const inboxEpoch = useRef(0);
  useEffect(() => () => { ++epoch.current; ++inboxEpoch.current; }, []);

  function updatePath(next: string) {
    epoch.current += 1; // changing path invalidates any late inspect response
    setPath(next);
    setResult(null);
    setError(null);
    setInspecting(false);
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
      if (epochAtStart === epoch.current) setError(caught instanceof ApiError ? caught : "预检未完成，请检查网络连接和导入包后重试。");
    } finally {
      if (epochAtStart === epoch.current) setInspecting(false);
    }
  }

  function acceptInspection(next: ImportInspectResponse) {
    setResult(next);
    setCommitPort(supportsAutoPort(next) ? "" : String(30000 + Math.floor(Math.random() * 9000)));
    setExplicitMcVersion(""); setExplicitCore("vanilla"); setCommitConfirmed(false);
    onNotify("导入包已预检。确认创建前不会写入实例。");
  }

  async function chooseDirectory() {
    if (!picker || pickingDirectory || inspecting || task.started) return;
    const current = ++epoch.current;
    setPickingDirectory(true);
    try {
      const reply = await picker.postMessage(null);
      if (current !== epoch.current || reply.state === "cancelled") return;
      if (reply.state !== "inspected") {
        const reason = reply.reason;
        setError(reason === "DIRECTORY_UNREADABLE_OR_UNSAFE"
          ? "无法读取或安全暂存所选目录。请检查权限、链接、大小和可用磁盘空间。"
          : "桌面目录预检未完成。请重试，或将整合包放入导入收件箱。");
        return;
      }
      setPath("");
      setError(null);
      acceptInspection(reply.inspection);
    } catch {
      if (current === epoch.current) setError("目录预检未完成，请检查目录访问权限后重试。");
    } finally {
      if (current === epoch.current) setPickingDirectory(false);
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
  function commitImport() {
    if (!result || !canCommitNewInstance || !planEligibleForCommit || task.started || pickingDirectory) return;
    const planIdAtStart = result.planId;
    const name = commitName.trim();
    const port = parsePort(commitPort);
    if (!isValidName(name) || port === undefined || !commitConfirmed) return;
    task.submit(async () => {
      const created = await api.commitImport({
        planId: planIdAtStart,
        confirm: true,
        name,
        port,
        ...(autoPort && port === null ? { autoPort: true as const } : {}),
        ...(planVersion ? {} : { mcVersion: explicitMcVersion.trim(), core: explicitCore }),
      });
      if (created.ok !== true || created.meta !== true || created.planId !== planIdAtStart) {
        throw new Error("无法确认本次导入");
      }
      return created.operation;
    });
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

  if (task.started) {
    const { operation, created } = task;
    const hint = importTaskHint(operation?.id);
    return <section className="library-section import-flow" aria-label="导入进度">
      <h2 className="section-title">导入进度</h2>
      {hint && <p className="field-hint mono">{hint}</p>}
      {task.problem ? <Banner tone="warning">{task.problem === "rejected"
        ? "提交未通过，请检查操作权限和预检结果。"
        : "无法确认提交结果。请先核对实例列表，避免重复导入。"}</Banner>
      : task.unavailable ? <Banner tone="warning">暂时查不到原任务。可以继续查询，切勿重复导入。</Banner>
      : task.missing ? <Banner tone="warning">任务完成，暂时无法确认新实例。请重新查询结果，或到实例列表核对名称和端口。</Banner>
      : created ? <Banner tone="success">已创建新实例。尚未启动。开服前仍需安装核心、绑定 Java 并单独确认 EULA。</Banner>
      : task.done ? <Banner tone="warning">{operation?.state === "cancelled" ? "创建已取消。" :
          "创建失败。" + (operation?.error?.code ? installFailure(operation.error.code) : "")} 请先到实例列表核对结果。</Banner>
      : <p role="status">{operation ? "正在创建 · " + installProgress(operation) : "正在提交创建请求…"}</p>}
      {task.unavailable && operation && !task.done && <p className="field-hint">上次进度 · {installProgress(operation)}</p>}
      <div className="table-actions">
        {(task.unavailable || task.missing) && <Button onClick={task.retry} disabled={task.reading}>
          {task.reading ? "查询中…" : "继续查询导入任务"}
        </Button>}
        {created ? <>
          <a className="btn btn--primary" href={routeToHash({ kind: "instance", id: created, tab: "overview" })}>打开实例</a>
          <a href={routeToHash({ kind: "library", section: "sources", instanceId: created })}>查看导入文件记录</a>
        </> : <a href={routeToHash({ kind: "instances" })}>查看实例列表</a>}
        {(task.done || task.problem) && <Button variant="secondary" onClick={() => {
          task.reset();
          updatePath("");
        }}>{task.problem === "unknown" || task.missing ? "已核对，返回预检" : "返回预检"}</Button>}
      </div>
    </section>;
  }

  return (
    <div className="library-panels import-flow">
      {hasNativePicker ? <section className="library-section" aria-labelledby="native-import-title">
        <h2 className="section-title" id="native-import-title">从本机选择目录</h2>
        <p className="section-hint">选择目录后先检查内容。确认前只生成预检计划。</p>
        <Button variant="primary" onClick={() => void chooseDirectory()} disabled={pickingDirectory || inspecting}>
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
        <Banner tone="warning">暂时无法读取收件箱，请检查连接并重试。</Banner>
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
          {!permissionDenied && !pathDenied && !routeUnavailable && <Banner tone="warning">
            {typeof error === "string" ? error : "预检失败，请核对收件箱中的文件名称、格式和大小。"}
          </Banner>}
          {permissionDenied ? <Banner tone="warning">需要实例操作权限才能预检。</Banner> : null}
          {pathDenied ? <Banner tone="warning">请选择导入收件箱中的文件。</Banner> : null}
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
                <input className="field__input" value={commitName} onChange={(e) => setCommitName(e.target.value)} maxLength={80} />
              </label>
              {needsExplicitVersion ? (
                <div>
                  <Banner tone="warning">
                    未能识别游戏版本。请填写与整合包匹配的 Minecraft 版本。
                  </Banner>
                  <label className="field">
                    <span className="field__label">Minecraft 版本（必填，按实际来源填写）</span>
                    <input className="field__input mono" value={explicitMcVersion} onChange={(e) => setExplicitMcVersion(e.target.value)} placeholder="1.21.4" inputMode="numeric" />
                  </label>
                  {!explicitVersionValid && explicitMcVersion.trim() ? <p className="form-error" role="alert">请填写类似 1.21 或 1.21.4 的版本。</p> : null}
                  <label className="field">
                    <span className="field__label">核心（可选）</span>
                    <select className="field__input" value={explicitCore} onChange={(e) => setExplicitCore(e.target.value)}>
                      {["vanilla", "paper", "purpur", "folia", "fabric", "forge", "neoforge"].map((core) => <option key={core} value={core}>{core}</option>)}
                    </select>
                  </label>
                  <p className="field-hint">所选核心用于实例登记。请根据导入包的内容选择。</p>
                </div>
              ) : null}
              <label className="field">
                <span className="field__label">{autoPort ? "监听端口" : "监听端口（1–65535，默认随机，可改为空）"}</span>
                <input className="field__input mono" value={commitPort} onChange={(e) => setCommitPort(e.target.value)}
                  placeholder={autoPort ? "自动分配" : undefined} inputMode="numeric" />
              </label>
              {autoPort && parsedPort === null && <p className="field-hint">留空时，方屿会检查空闲端口并写入新实例。默认仅本机连接，启用正版验证。</p>}
              <label className="checkline">
                <input type="checkbox" checked={commitConfirmed} onChange={(e) => setCommitConfirmed(e.target.checked)} />
                <span>我确认用该预检计划创建独立的新实例。</span>
              </label>
              <Button variant="danger" onClick={() => void commitImport()} disabled={pickingDirectory || !commitConfirmed || !isValidName(commitName) || parsedPort === undefined || !versionSatisfied}>
                确认创建新实例
              </Button>
              {parsedPort === undefined ? <p className="form-error">端口必须是 1–65535 的整数，或留空。</p> : null}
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
      <p className="field-hint">预检仅检查文件和版本。导入后请在实例概览核对 Java、核心和协议。</p>
      <dl className="facts-grid">
        <div className="fact"><dt>选择核心</dt><dd>{setup.selection.core ?? "未提供"}</dd></div>
        <div className="fact"><dt>Minecraft</dt><dd>{setup.selection.mcVersion ?? "未提供"}</dd></div>
        <div className="fact"><dt>加载器</dt><dd>{[setup.selection.loader, setup.selection.loaderVersion].filter(Boolean).join(" ") || "未提供"}</dd></div>
      </dl>
      {setup.fabricOfflineSetup?.applicable && <p className="field-hint">Fabric 整合包还需准备对应版本的加载器。</p>}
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
  chooseNative,
  api,
  state,
  meta,
  reload,
  onNotify,
}: {
  api: ApiClient;
  state: AsyncState<RuntimeListResponse>;
  chooseNative: JavaSelection["chooseNative"];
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
        description={state.data?.canDownload ? "先在上方下载与服务器 Mac 架构匹配的官方 Java，再到实例中绑定。"
          : state.data?.canManage ? "可登记匹配本机架构的 JDK，或从本地归档安装。" : "请联系管理员准备匹配服务器架构的 Java。"}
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
                {javaRebindMessage(runtime) ? <div className="rebind-notice">
                  <strong>需重新绑定</strong>
                  <p>{javaRebindMessage(runtime)}</p>
                  {state.data?.canDownload && <button className="linkish" type="button"
                    onClick={() => chooseNative(runtime.major)}>选择官方 Java</button>}
                </div> : runtime.recoverable ? runtime.quarantinedAtMs ? "已回收" : "回收中断" :
                  runtime.state ? RUNTIME_STATES[runtime.state] : "未提供"}
                {runtime.pinnedByUser || runtime.pinned ? <span className="cell-sub">已锁定</span> : null}
                {state.data?.canViewReferences && state.status === "success" &&
                  <JavaReferences key={runtime.id} api={api} runtime={runtime}
                    switchOptions={state.data.canRebindMany === true ? items : undefined}
                    reload={reload} onNotify={onNotify} />}
                <span className="cell-sub">累计绑定 {runtime.refCount ?? "—"}{runtime.activeRefCount !== undefined ? ` · 当前 ${runtime.activeRefCount}` : ""}</span>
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
