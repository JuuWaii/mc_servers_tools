import { CatalogRecovery } from "../transfers/CatalogRecovery";
import { useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { CoreLibraryEntry, InstanceDetail, InstanceSummary, OperationRecord } from "../../api/types";
import { useAsync } from "../../app/hooks";
import { CreateInstanceDialog, type CreatedInstance } from "../instances/CreateInstanceDialog";
import { useVisibleRead } from "../../app/useVisibleRead";
import { routeToHash } from "../../app/router";
import { Dialog } from "../../components/dialog";
import { Button, ErrorState, Spinner } from "../../components/primitives";
import { downloadSize, uncertainResponse, useDownloadPoll } from "./downloadTracking";
import "./offline-core.css";

const sourceLabels = { mojang: "Vanilla", paper: "Paper", folia: "Folia" };
const digest = /^[a-f0-9]{64}$/;
const stamp = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });

export function offlineStatus(entry: CoreLibraryEntry) {
  if (!Object.hasOwn(sourceLabels, entry.source) || entry.available !== true ||
      !digest.test(entry.key) || !digest.test(entry.sha256) || !Number.isSafeInteger(entry.size) ||
      entry.size <= 0 || typeof entry.gameVersion !== "string" || !/^\d{1,4}\.\d{1,4}(?:\.\d{1,4})?$/.test(entry.gameVersion) ||
      typeof entry.build !== "string" ||
      (entry.source === "mojang" ? entry.build !== entry.gameVersion : !/^[1-9]\d{0,9}$/.test(entry.build))) return "unsupported";
  const at = entry.offlineVerifiedAtMs;
  return at && Number.isSafeInteger(at) && at > 0 && at <= 8_640_000_000_000_000 ? "ready" : "unconfirmed";
}

function matches(entry: CoreLibraryEntry, server: InstanceSummary | InstanceDetail) {
  const detail = typeof server.core === "object" ? server.core : undefined;
  if ("coreVersion" in server && server.coreVersion != null && server.coreVersion !== entry.build) return false;
  if ("loader" in server && (server.loader != null || server.loaderVersion != null)) return false;
  if (detail && (detail.loader != null || detail.loaderVersion != null ||
      (detail.version != null && detail.version !== entry.build))) return false;
  return (detail?.type ?? server.core) === (entry.source === "mojang" ? "vanilla" : entry.source) &&
    server.mcVersion === entry.gameVersion && server.state === "stopped";
}

export function ReviewCachedSource({ api, entry, busy, onConfirm, onClose }: {
  api: ApiClient; entry: CoreLibraryEntry; busy: boolean; onConfirm: () => void; onClose: () => void;
}) {
  const { source, gameVersion, build } = entry;
  const [state, retry] = useVisibleRead(
    signal => api.planCoreLibrary({ source, gameVersion, build }, signal), [api, entry]);
  const plan = state.status === "success" ? state.data?.plan : null;
  const vanilla = source === "mojang";
  const hash = plan?.artifact?.hashes?.[vanilla ? "sha1" : "sha256"];
  const matchesSource = offlineStatus(entry) === "unconfirmed" && plan?.key === entry.key &&
    plan.source === source && plan.gameVersion === gameVersion && plan.build === build &&
    plan.artifact?.fileName === entry.fileName && (plan.artifact.size == null || plan.artifact.size === entry.size) &&
    typeof hash === "string" && (vanilla ? /^[a-f0-9]{40}$/.test(hash) : hash === entry.sha256);
  return <Dialog open title="核对官方来源" onClose={onClose} footer={<>
    <Button variant="ghost" onClick={onClose}>取消</Button>
    {matchesSource && <Button variant="primary" disabled={busy} onClick={onConfirm}>确认核对</Button>}
  </>}>
    <div className="offline-core">
      <section className="offline-core__package">
        <strong>{entry.fileName}</strong>
        <span>Minecraft {gameVersion} · 构建 {build} · {downloadSize(entry.size)}</span>
        {matchesSource && <details><summary>查看官方 {vanilla ? "SHA-1" : "SHA-256"}</summary>
          <code className="mono">{hash}</code></details>}
      </section>
      {state.status === "loading" && <Spinner label="正在联网核对官方构建" />}
      {state.status === "error" && <CatalogRecovery api={api} error={state.error} retry={retry} action="重新核对来源" fallbackRetry />}
      {state.status === "success" && (matchesSource
        ? <p>确认后会联网检查并复用本机文件。缓存缺失或损坏时会重新下载。核验通过后可离线安装，不会改动已有实例。</p>
        : <p role="alert">官方构建与缓存记录不一致。请回到版本列表重新选择构建，当前文件未改动。</p>)}
    </div>
  </Dialog>;
}

function targetUrl(id: string, tasks = false) {
  return routeToHash(tasks ? { kind: "instance", id, tab: "tasks" } :
    { kind: "instance", id, tab: "overview", focus: { kind: "prepare" } });
}

async function checkTarget(api: ApiClient, entry: CoreLibraryEntry, id: string) {
  const [{ instance }, check] = await Promise.all([api.getInstance(id), api.getStartupEligibility(id)]);
  if (instance?.id !== id || check?.instanceId !== id || !matches(entry, instance))
    return { id, issue: "实例状态或版本已变化，请刷新列表再选择。" };
  const core = check.checks.find(c => c.code === "CORE_RECEIPT_PRESENT");
  if (check.receipt || core?.ok === true)
    return { id, issue: "实例已有核心。离线安装不会覆盖已有文件。" };
  if (check.receipt !== null || core?.ok !== false || core.reasonCode !== "CORE_RECEIPT_REQUIRED")
    return { id, issue: "无法确认实例是否已有核心，请先在实例概览核对。" };
  if (check.checks.some(c => !c.ok && ["INSTANCE_STOPPED", "MIGRATION_NOT_ACTIVE", "GENERATION_NOT_PENDING",
    "STORAGE_RESTORE_CLEAR", "COMPONENT_JOURNAL_CLEAR"].includes(c.code)))
    return { id, issue: "实例正在运行或有未完成的变更，请先在实例概览处理。" };
  return { id, instance };
}

type Submission = { state: "sending" | "unknown" | "checking" | "installed" | "notFound" }
  | { state: "running"; id: string } | { state: "failed"; message?: string; error?: unknown };

export function OfflineCoreDialog({ api, entry, onClose, reloadInstances }: {
  api: ApiClient; entry: CoreLibraryEntry; onClose: () => void; reloadInstances?: () => void;
}) {
  const [chosen, choose] = useState("");
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<CreatedInstance>();
  const [creationUnknown, setCreationUnknown] = useState(false);
  const [submission, setSubmission] = useState<Submission>();
  const [extra, setExtra] = useState<{ nextCursor: string | null; items: InstanceSummary[] }>();
  const [moreError, setMoreError] = useState<unknown>();
  const [loading, setLoading] = useState(false);
  const locked = useRef(false);
  const [first, refresh] = useAsync(() => api.listInstances({ state: "stopped" }), [api]);
  const servers = new Map<string, Pick<InstanceSummary, "id" | "name" | "port">>();
  for (const s of [...(first.data?.items ?? []), ...(extra?.items ?? [])]) {
    if (s.id && matches(entry, s)) servers.set(s.id, s);
  }
  const cursor = extra ? extra.nextCursor : first.data?.nextCursor;
  const [status, retry] = useAsync(() => chosen ? checkTarget(api, entry, chosen) : Promise.resolve(null), [api, entry, chosen]);
  const checked = status.status === "success" && status.data?.id === chosen ? status.data : null;
  const target = checked?.instance;
  // A newly created target might not be on the first page. Only add it after
  // an independent detail + eligibility read, and never infer its ID by name.
  if (created && target?.id === created.id) servers.set(created.id, target);
  const canInstall = target && first.status === "success" && servers.has(chosen) && offlineStatus(entry) === "ready";
  const core = entry.source === "mojang" ? "vanilla" : entry.source;
  const createCore = (core === "vanilla" || core === "paper" || core === "folia") &&
    offlineStatus(entry) === "ready" ? core : null;
  const label = sourceLabels[entry.source as keyof typeof sourceLabels];
  const job = submission?.state === "running" ? submission.id : undefined;

  async function more() {
    if (!cursor || loading) return;
    setMoreError(null);
    setLoading(true);
    try {
      const page = await api.listInstances({ state: "stopped", cursor });
      if (page.nextCursor === cursor) throw new Error("无法继续读取实例列表");
      setExtra({ items: [...(extra?.items ?? []), ...page.items], nextCursor: page.nextCursor });
    } catch (cause) { setMoreError(cause); }
    finally { setLoading(false); }
  }

  async function verifyReceipt() {
    setSubmission({ state: "checking" });
    try {
      const current = await api.getStartupEligibility(chosen);
      const r = current.receipt;
      const registered = current.instanceId === chosen && current.checks.some(c => c.code === "CORE_RECEIPT_PRESENT" && c.ok) &&
        r?.provider === entry.source &&
        r.gameVersion === entry.gameVersion && r.artifactSize === entry.size && r.artifactSha256 === entry.sha256;
      setSubmission({ state: registered ? "installed" : "notFound" });
    } catch { setSubmission({ state: "unknown" }); }
  }

  function accept(op: OperationRecord, expected?: string) {
    if (!op?.id || op.kind !== "core.install" || op.instanceId !== chosen || (expected && expected !== op.id)) {
      setSubmission({ state: "unknown" });
    } else if (op.state === "succeeded") void verifyReceipt();
    else if (["queued", "running", "committing"].includes(op.state)) setSubmission({ state: "running", id: op.id });
    else if (op.state === "failed" || op.state === "cancelled")
      setSubmission({ state: "failed", message: op.error?.message || "安装未完成，请到实例任务查看原因。" });
    else setSubmission({ state: "unknown" });
  }

  const poll = useDownloadPoll(api, job, op => accept(op, job));
  async function install() {
    if (locked.current || !canInstall || !entry.offlineVerifiedAtMs || submission) return;
    locked.current = true;
    setSubmission({ state: "sending" });
    try {
      const result = await api.installOfflineCore(entry.key, {
        instanceId: chosen, expectedSha256: entry.sha256, verifiedAtMs: entry.offlineVerifiedAtMs,
      });
      accept(result.operation);
    } catch (error) {
      setSubmission(uncertainResponse(error) ? { state: "unknown" } : { state: "failed", error });
    }
  }

  const installed = submission?.state === "installed";
  const waiting = submission?.state === "sending" || submission?.state === "running";
  const uncertain = submission?.state === "unknown" || submission?.state === "notFound";
  function createdTarget(instance?: CreatedInstance) {
    setCreating(false);
    setCreationUnknown(!instance);
    setCreated(instance);
    choose(instance?.id ?? "");
    setExtra(undefined);
    setMoreError(null);
    refresh();
    reloadInstances?.();
  }

  if (creating && createCore) return <CreateInstanceDialog open api={api}
    fixedTarget={{ core: createCore, gameVersion: entry.gameVersion, build: entry.build,
      onUncertain: () => createdTarget() }}
    onCreated={createdTarget} onClose={() => setCreating(false)} />;

  return <Dialog open title="离线安装核心" onClose={onClose} footer={<>
    <Button variant="ghost" onClick={onClose}>{submission?.state === "running" ? "在后台继续" : "关闭"}</Button>
    {!submission && <Button variant="primary" disabled={!canInstall} onClick={() => void install()}>确认安装</Button>}
    {uncertain && <Button onClick={() => void verifyReceipt()}>重新核对结果</Button>}
    {installed && <a className="btn btn--primary" href={targetUrl(chosen)}>打开实例</a>}
  </>}>
    <div className="offline-core">
      <section className="offline-core__package">
        <strong>{label} · Minecraft {entry.gameVersion} · 构建 {entry.build}</strong>
        <span>{entry.fileName} · {downloadSize(entry.size)}</span>
        {offlineStatus(entry) === "ready" &&
          <span>上次核对官方来源 · {stamp.format(entry.offlineVerifiedAtMs)}</span>}
        <details><summary>查看 SHA-256</summary><code className="mono">{entry.sha256}</code></details>
      </section>
      {!submission ? <>
        {creationUnknown && <p className="offline-core__notice" role="alert">未能确认创建结果。请先核对实例列表及端口，避免重复创建。没有提交安装。</p>}
        {first.status === "loading" && <Spinner label="正在读取已停服的实例" />}
        {first.status === "error" && <ErrorState error={first.error} compact onRetry={refresh} />}
        {first.status === "success" && <>
          <div className="offline-core__target">
            <div className="offline-core__heading">
              <span className="field__label" id="offline-core-target">目标实例</span>
              <div className="offline-core__actions">
                {createCore && !creationUnknown && <Button disabled={loading}
                  onClick={() => setCreating(true)}>新建匹配实例</Button>}
                <Button variant="ghost" disabled={loading} onClick={() => {
                  choose(""); setExtra(undefined); setMoreError(null); refresh();
                }}>刷新列表</Button>
              </div>
            </div>
            {servers.size ? <select className="field__input" aria-labelledby="offline-core-target" value={chosen}
              onChange={e => choose(e.target.value)}>
              <option value="">选择同版本、已停止的实例</option>
              {[...servers.values()].map(s => <option key={s.id} value={s.id}>{s.name} · 端口 {s.port}</option>)}
            </select> : created && chosen === created.id ? null : <p>{cursor ? "当前列表里还没有匹配的实例。" :
              "没有已停服的同版本实例。请新建相同核心和游戏版本的实例，或先正常停止目标实例。"}</p>}
            {cursor && <Button disabled={loading} onClick={() => void more()}>{loading ? "读取中…" : "加载更多实例"}</Button>}
          </div>
          {Boolean(moreError) && <ErrorState compact error={moreError} />}
        </>}
        {created && chosen === created.id && !target && <p className="offline-core__notice">
          空实例「{created.name}」已创建。关闭窗口会保留实例。
        </p>}
        {chosen && status.status === "loading" && <Spinner label="正在检查目标实例" />}
        {chosen && status.status === "error" && <ErrorState error={status.error} compact onRetry={retry} />}
        {checked?.issue && <p role="status">{checked.issue} <a href={targetUrl(chosen)}>查看实例</a></p>}
        {target && <p role="status" className="offline-core__notice">
          将安装到 <strong>{target.name}</strong> · 端口 {target.port}。
          {created?.id === chosen ? "空实例已创建，关闭窗口会保留实例。" : "已有文件将保留。"}
        </p>}
        <p className="field-hint">只在本机校验并复制核心，遇到文件冲突会停止。安装后请核对 Java、许可和启动信任。首次开服可能仍需联网。</p>
      </> : <>
        <strong>{target?.name} · 端口 {target?.port}</strong>
        {waiting && !poll.message && <Spinner label="正在校验并安装本机文件" />}
        {submission.state === "checking" && <Spinner label="正在核对安装结果" />}
        {poll.message && <p role="status">{poll.message} {Boolean(poll.error) && <Button onClick={poll.retry}>重试查询</Button>}</p>}
        {installed && <p role="status">实例已登记所选核心。安装不会自动开服，请继续核对 Java 和许可。</p>}
        {uncertain && <p role="alert">{submission.state === "notFound"
          ? "尚未查到与所选文件一致的安装记录。" : "暂时无法确认安装结果。"}请核对原任务，避免重复提交。</p>}
        {submission.state === "failed" && (submission.error ?
          <ErrorState compact error={submission.error} /> : <p role="alert">{submission.message}</p>)}
        {!installed && <a href={targetUrl(chosen, true)}>查看实例任务</a>}
      </>}
    </div>
  </Dialog>;
}
