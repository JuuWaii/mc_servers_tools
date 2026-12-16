import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { AsyncState } from "../../app/hooks";
import { useVisibleRead } from "../../app/useVisibleRead";
import { Button, EmptyState, ErrorState, Spinner } from "../../components/primitives";
import { resumedAt, size, transferContext, transferHint, transferTitle } from "./transferSummary";
import { TransferHistory, TransferReceipt } from "./TransferHistory";
import { PackCacheSettings } from "./PackCacheSettings";
import { SavedTransfers } from "./SavedTransfers";
import { SourceChecks } from "./SourceChecks";
import { SavedPartials } from "./SavedPartials";
import { IconChevronRight, IconRefresh, IconSliders } from "../../components/icons";
import { rate } from "./transferLimit";
import { parallelCount, ParallelFiles, progressRows } from "./ParallelFiles";
import { BandwidthShare } from "./BandwidthShare";
import { LiveConnections } from "./LiveConnections";
import { diskVerification, FileProgress } from "./FileProgress";
import { speedSummary } from "./speedSamples";
import { SpeedTrend } from "./SpeedTrend";
import { QueueControls, TransferSettings } from "./TransferControls";
import type { PackProgress, Transfer, TransferList, TransferState } from "./types";
import "./transfers.css";

const states: Record<TransferState, string> = {
  preparing: "正在准备", waiting: "排队中", queued: "排队中", downloading: "正在下载", retrying: "等待重连",
  paused: "已暂停", verifying: "正在校验", processing: "正在处理", failed: "未完成", cancelled: "已取消", succeeded: "已完成",
};
const phases: Record<string, string> = {
  "verifying-installer": "核对安装器", "checking-libraries": "检查依赖", publishing: "写入文件", bind: "绑定 Java",
  installing: "安装中", "pack-inspect": "检查整合包",
};
const fallback = {
  limit: "来源限流或繁忙，已降为单连接", network: "连接不稳定，已降为单连接", range: "来源未接受分段，改为完整下载",
};
const when = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const isFinished = (item: Transfer) => ["succeeded", "failed", "cancelled"].includes(item.state);

function remaining(seconds: number) {
  if (seconds < 60) return seconds + " 秒";
  if (seconds < 600) return Math.floor(seconds / 60) + " 分钟" + (seconds % 60 ? " " + (seconds % 60) + " 秒" : "");
  if (seconds < 3600) return Math.ceil(seconds / 60) + " 分钟";
  return Math.floor(seconds / 3600) + " 小时 " + Math.floor(seconds % 3600 / 60) + " 分钟";
}

function status(item: Transfer, pack?: PackProgress) {
  const count = parallelCount(item, pack);
  if (item.state === "paused" && item.batchPaused) return "随队列暂停";
  if (item.state === "processing" && item.phase === "installing" && item.kind === "core.installer.install") return "安装器正在准备依赖";
  if (item.state === "processing" && item.phase && Object.hasOwn(phases, item.phase)) return phases[item.phase];
  if (item.state === "downloading" && item.kind === "core.installer.install") {
    if (item.phase === "loader-libraries") return count ? "并行下载 " + count + " 个依赖" : "正在下载加载器依赖";
    if (item.phase === "downloading") return "正在下载 Mojang 原版服务端";
    if (item.phase === "download") return "正在下载官方安装器";
  }
  if (item.state === "downloading" && item.phase === "pack-download") return "正在下载整合包";
  if (count) return "并行下载 " + count + " 个文件";
  if (item.state === "downloading" && (pack || item.files)) return "正在下载包内文件";
  return states[item.state];
}

function pauseAdvice(item: Transfer) {
  if (item.kind === "import.commit" && item.pack && !item.resumable) {
    return "继续后，未完成且无法续传的文件会从头下载。";
  }
  // The bar is frozen at the click. Only the writer knows what reached disk.
  const checkpoint = item.pauseCheckpoint;
  if (item.resumable && !item.parallelProgress?.length && item.fallback !== "range") {
    if (checkpoint?.state === "saving") return "正在保存断点，请稍后再退出后台。";
    if (checkpoint?.state === "saved" && Number.isSafeInteger(checkpoint.bytes) && checkpoint.bytes > 0 &&
      item.total !== null && Number.isSafeInteger(item.total) && checkpoint.bytes <= item.total) {
      const saved = checkpoint.bytes;
      const difference = Number.isSafeInteger(item.bytes) && item.bytes >= 0 ? saved - item.bytes : 0;
      return <>
        <strong className="transfer-saved" title={saved + " B"}>当前文件已保存 {size(saved)}</strong>
        {difference > 0 && <span>，比暂停时多写入 {size(difference)}</span>}
        {difference < 0 && <span>，部分数据需重新接收</span>}
        <span>。继续时会先核对断点。</span>
      </>;
    }
    if (checkpoint?.state === "unavailable") return "当前文件没有可用断点，继续时可能需要重新下载。";
  }
  if (!item.bytes) return "继续后将重新排队。";
  return item.resumable ? "继续时会检查断点。来源不支持续传时会重新下载这个文件。" : "继续时将重新下载当前文件。";
}

function advice(item: Transfer) {
  if (item.state === "failed") {
    const code = item.errorCode ?? "";
    if (/HASH|CHECKSUM|SIZE_MISMATCH|INTEGRITY/.test(code)) return "文件校验未通过。请核对来源和版本后重新下载。";
    if (/DISK|SPACE|ENOSPC|EDQUOT/.test(code)) return "服务器所在磁盘空间不足。腾出空间后，可以从保留的断点或原入口重试。";
    if (/TIMEOUT|NETWORK|HTTP_ERROR|DOWNLOAD_FAILED/.test(code)) return "请检查网络和下载来源，稍后从原入口重试。";
    return "请回到原入口查看失败原因，确认后再试。";
  }
  if (item.state === "paused") return pauseAdvice(item);
  if (item.state === "retrying") {
    // Use the same snapshot as the row's status. A local countdown could
    // promise a retry while the tab is hidden or the job has been paused.
    const ms = item.retryInMs;
    const reason = item.retryReason === "rate-limit" ? "来源限制请求频率"
      : item.retryReason === "unavailable" ? "来源暂时不可用" : item.retryReason === "network" ? "网络连接中断" : null;
    if (reason && ms !== undefined && Number.isSafeInteger(ms) && ms > 0 && ms <= 60000) {
      const duration = ms < 1000 ? "即将" : "约 " + remaining(Math.ceil(ms / 1000)) + "后";
      return reason + "，" + duration + "自动重试。";
    }
    return "正在等待下载来源恢复，无需再次提交。";
  }
  if (item.fallback && item.state === "downloading") return fallback[item.fallback];
  return null;
}

function packProgress(item: Transfer) {
  const pack = item.kind === "import.commit" ? item.pack : item.kind === "core.installer.install" ? item.libraries : undefined;
  if (!pack || ![pack.total, pack.completed, pack.verifiedBytes, pack.receivedBytes].every(n => Number.isSafeInteger(n) && n >= 0)
    || pack.completed > pack.total || pack.verifiedBytes > pack.receivedBytes) return;
  return pack;
}

// The same writes drive both meters. Use just one per transfer in the total.
// A server that only reports the current file keeps the original labels.
function timing(item: Transfer, pack = packProgress(item)) {
  if (item.state !== "downloading") return { whole: false, speed: 0, eta: null, meter: null };
  const rate = pack && (item.kind === "core.installer.install" ? item.libraryRate : item.packRate);
  if (!rate || !Number.isFinite(rate.speed) || rate.speed < 0 ||
      !["starting", "active", "stalled"].includes(rate.meter)) {
    // A primary file's sample cannot stand in for the combined network rate.
    if (parallelCount(item, pack)) return { whole: true, speed: 0, eta: null, meter: "starting" };
    return { whole: false, speed: item.speed, eta: item.eta, meter: item.meter };
  }
  const eta = rate.eta != null && Number.isSafeInteger(rate.eta) && rate.eta > 0 &&
    pack.totalBytes != null && Number.isSafeInteger(pack.totalBytes) && pack.totalBytes > pack.receivedBytes &&
    rate.meter === "active" && rate.speed > 0 ? rate.eta : null;
  return { whole: true, speed: rate.meter === "active" ? rate.speed : 0, eta, meter: rate.meter };
}

function GroupMeter({ pack, done, rate, libraries }: {
  pack: PackProgress; done: boolean; rate: ReturnType<typeof timing>; libraries: boolean;
}) {
  const group = libraries ? "依赖" : "整包";
  const { receivedBytes, totalBytes, verifiedBytes, reusedFiles, reusedBytes } = pack;
  const reused = reusedFiles != null && Number.isSafeInteger(reusedFiles) && reusedFiles > 0 && reusedFiles <= pack.completed &&
    reusedBytes != null && Number.isSafeInteger(reusedBytes) && reusedBytes > 0 && reusedBytes <= verifiedBytes;
  const total = totalBytes && Number.isSafeInteger(totalBytes) && totalBytes >= receivedBytes ? totalBytes : null;
  return <div className="transfer-pack">
    <div className="transfer-line">
      <span>{libraries ? "依赖进度" : reused ? "整包进度" : "整包已接收"} {size(receivedBytes)}{total ? " / " + size(total) + " · " + Math.floor(receivedBytes * 100 / total) + "%" : " · 总量未知"}</span>
      <span>已校验 {size(verifiedBytes)}</span>
      {rate.whole && rate.speed > 0 && <span>{group} {size(rate.speed)}/s</span>}
      {rate.whole && rate.eta != null && <span>{group}约剩 {remaining(rate.eta)}</span>}
      {rate.whole && rate.meter === "stalled" && <span>等待来源继续传输</span>}
    </div>
    {reused && <p className="transfer-reused" title={reusedBytes + " B"}>
      其中复用 {reusedFiles} 个{libraries ? "依赖" : "小文件"} · {reusedBytes < 0.1 * 1024 ** 2 ? "不足 0.1" : (reusedBytes / 1024 ** 2).toFixed(1)} MiB，不计入实时下载速度
    </p>}
    {!done && total && <progress aria-label={libraries ? "加载器依赖总进度" : "整合包接收进度"} value={receivedBytes} max={total} />}
  </div>;
}

function VerificationMeter({ title, checkedBytes, totalBytes }: { title: string } & NonNullable<Transfer["verification"]>) {
  const complete = checkedBytes === totalBytes;
  const progress = complete ? "已读完，正在比对摘要" : "已读取 " + size(checkedBytes) + " / " + size(totalBytes);
  const percent = Math.min(99, Math.floor(checkedBytes / totalBytes * 100));
  return <>
    <progress aria-label={title + " · 文件校验进度"} aria-valuetext={progress}
      max={totalBytes} value={checkedBytes} />
    <div className="transfer-line">
      <span title={checkedBytes + " / " + totalBytes + " B"}>{progress}</span>
      {!complete && <span>校验 {percent}%</span>}
    </div>
  </>;
}

type RowProps = { item: Transfer; api: ApiClient; reload: () => void; position?: number;
  prioritize?: () => void; moving?: string | null; adjust?: () => void };

function TransferRow({ item, api, reload, position, prioritize, moving, adjust }: RowProps) {
  const row = useRef<HTMLElement>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [requested, setRequested] = useState(false);
  const pending = useRef(false);
  const done = isFinished(item);
  const paused = item.state === "paused";
  const active = item.state === "downloading";
  const total = item.total && item.total > 0 ? item.total : null;
  const percent = total ? Math.min(100, Math.floor(item.bytes * 100 / total)) : null;
  const pack = packProgress(item);
  const libraries = item.kind === "core.installer.install" && !!pack;
  const files = pack ?? item.files;
  const parallel = parallelCount(item, pack) > 0;
  const liveFiles = progressRows(item, pack);
  const attempt = item.attempt > 1 && !done && <span>{item.state === "retrying" && "准备"}第 {item.attempt} 次连接</span>;
  const rate = timing(item, pack);
  const title = transferTitle(item);
  const timestamp = done ? item.updatedAtMs : item.createdAtMs;
  // A missing or out-of-range timestamp must not break every transfer row.
  const instant = Number.isSafeInteger(timestamp) ? new Date(timestamp) : null;
  const resumed = done && resumedAt(item);
  const reading = diskVerification(item);
  const awaitingResult = !reading && item.state === "verifying" && !files && !item.pack && !item.libraries &&
    !item.parallelProgress?.length && !!total && item.bytes === total && Number.isSafeInteger(total);
  const fileMeter = !done && (active || paused || item.state === "retrying" || item.state === "verifying") && total &&
    <FileProgress item={item} label={files ? "当前文件进度" : title + "文件进度"} total={total} size={size} />;
  const message = advice(item);
  const prioritizing = moving === item.id;
  useEffect(() => {
    if (position === 1 && row.current === document.activeElement) row.current?.scrollIntoView?.({ block: "nearest" });
  }, [position]);
  const hint = transferHint(item);
  const context = transferContext(item);

  const reconnect = active && !files && !item.fallback && item.connections === 1 &&
    item.pausable && !item.manualRestarts && !requested && Number.isSafeInteger(item.reconnectRevision) &&
    (item.reconnectRevision ?? 0) > 0 ? item.reconnectRevision : undefined;

  async function act(action: "pause" | "resume" | "cancel" | "reconnect") {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      if (action === "cancel") await api.cancelOperation(item.id);
      else if (action === "reconnect") {
        if (reconnect == null) return;
        row.current?.focus({ preventScroll: true });
        await api.reconnectTransfer(item.id, reconnect);
        setRequested(true);
      } else await api.controlTransfer(item.id, action);
    } catch (reason) {
      const failure = action === "reconnect" && reason instanceof ApiError ? reason.status : null;
      setError(failure === 409 ? "连接已变化或正在写入，请核对当前进度。" :
        failure === 403 || failure === 401 ? "当前会话无法重新连接，请检查权限。" :
        failure === 404 ? "没有找到可重连的任务，请核对最新列表。" :
        "操作结果待核对，正在重新读取进度。");
    }
    finally {
      pending.current = false;
      setBusy(false);
      setConfirm(false);
      reload();
    }
  }

  return <article ref={row} tabIndex={-1} className="transfer-row" data-state={item.state} aria-label={[context, title, hint].filter(Boolean).join(" · ")}>
    <div className="transfer-name">
      <h3>{libraries && liveFiles ? "加载器依赖" : item.label || title}</h3>
      {hint && <span className="mono">{hint}</span>}
      <span>{context}{item.label ? " · " + title : ""}</span>
      {instant && Number.isFinite(instant.getTime()) &&
        <time dateTime={instant.toISOString()}>{done ? "结束于 " : ""}{when.format(instant)}</time>}
    </div>
    <div className="transfer-meter">
      <div className="transfer-line">
        <strong>{position ? "排队第 " + position : status(item, pack)}</strong>
        {files && <span>{libraries ? "已核对依赖 " : pack ? "已完成文件 " : "文件 "}{files.completed} / {files.total}</span>}
        {reading ? <span>已下载 {size(reading.totalBytes)}</span> : awaitingResult ? <span>文件大小 {size(item.bytes)}</span> : <>
          {!pack && attempt}
          <LiveConnections item={item} adjust={adjust} />
        </>}
      </div>
      {reading ? <VerificationMeter title={item.label || title || "下载任务"} {...reading} /> :
        awaitingResult ? <progress aria-label="等待校验结果" /> :
        pack ? <GroupMeter pack={pack} done={done} rate={rate} libraries={libraries} /> : fileMeter}
      {reading || awaitingResult ? null : liveFiles ? <ParallelFiles rows={liveFiles} libraries={libraries} size={size} /> : <>
        <div className="transfer-line">
          {(total || item.bytes > 0) && <span>
            {files && (done || (libraries && !active && !paused) ? "最近文件 " : parallel ? "其中一个文件 " : "当前文件 ")}{size(item.bytes)}{total && " / " + size(total)}{percent !== null && " · " + percent + "%"}
          </span>}
          {pack && attempt}
          {!rate.whole && rate.meter === "stalled" && <span>等待来源继续传输</span>}
          {!rate.whole && rate.speed > 0 && <span>{size(rate.speed)}/s</span>}
          {!rate.whole && rate.eta != null && <span>{(files || item.kind === "import.commit") && "当前文件"}约剩 {remaining(rate.eta)}</span>}
          {item.manualRestarts === 1 && <span>手动重连 1 次</span>}
          {Number.isSafeInteger(item.slowRestarts) && (item.slowRestarts ?? 0) > 0 &&
            <span>慢速分段已重连 {item.slowRestarts} 次</span>}
          {active && item.resumedBytes > 0 && <span>断点续传 {size(item.resumedBytes)}</span>}
          {resumed && <span title={resumed + " B"}>最近一次续传时已有 {size(resumed)}</span>}
        </div>
        {pack && (!libraries || active || paused || item.state === "retrying") && fileMeter}
      </>}
      {message && <p role={paused ? "status" : undefined}>{message}</p>}
      {reconnect != null && !confirm && <div className="transfer-reconnect">
        <Button disabled={busy || prioritizing} onClick={() => void act("reconnect")}>
          <IconRefresh size={14} />重新连接
        </Button>
        <span>从已写入处继续，限速不变。每项任务限一次。</span>
      </div>}
      {requested && !done && !item.manualRestarts && <p role="status">已请求重连，正在核对进度。</p>}
      {error && !done && <p role="alert">{error}</p>}
    </div>
    {done && <TransferReceipt item={item} />}
    {!done && (prioritize || item.pausable || item.cancellable) && <div className="transfer-actions">
      {confirm && item.cancellable ? <>
        <span>取消整个任务并清除断点？</span>
        <Button disabled={busy} onClick={() => setConfirm(false)}>返回</Button>
        <Button variant="danger" disabled={busy} onClick={() => void act("cancel")}>确认取消</Button>
      </> : <>
        {prioritize && <Button disabled={busy || Boolean(moving)} onClick={() => {
          row.current?.focus({ preventScroll: true });
          prioritize();
        }}>{prioritizing ? "调整中…" : "优先下载"}</Button>}
        {item.pausable && <Button disabled={busy || prioritizing} variant={paused ? "primary" : "secondary"}
          onClick={() => void act(paused ? "resume" : "pause")}>{paused ? "继续" : "暂停"}</Button>}
        {item.cancellable && <Button disabled={busy || prioritizing} variant="ghost" onClick={() => setConfirm(true)}>取消</Button>}
      </>}
    </div>}
  </article>;
}

const waiting = (item: Transfer) => item.state === "waiting" || item.state === "queued";
function byCreation(a: Transfer, b: Transfer) {
  return a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id);
}

function priorityError(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 409) return "任务位置已变化，请核对最新队列。";
    if (error.status === 403) return "当前会话没有调整队列的权限。";
    if (error.status === 404) return "该任务已不可用，请核对最新队列。";
  }
  return "未能确认调整结果，请核对最新队列后再试。";
}

function ActiveJobs({ active, data, api, reload, snapshot, adjust }: {
  active: Transfer[]; data: TransferList; api: ApiClient; reload: () => void;
  snapshot: AsyncState<TransferList>; adjust?: () => void;
}) {
  const [moving, setMoving] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    if (!notice) return;
    const timeout = window.setTimeout(() => setNotice(""), 8000);
    return () => window.clearTimeout(timeout);
  }, [notice]);
  const writing = useRef(false);
  const allowed = data.canConfigure === true && data.canPrioritize === true && data.canControlQueue !== false;
  function position(item: Transfer) {
    const rank = item.queuePosition;
    return allowed && waiting(item) && rank !== undefined && Number.isSafeInteger(rank) && rank > 0 ? rank : undefined;
  }
  const queue = active.filter(waiting).sort((a, b) =>
    (position(a) ?? Number.MAX_SAFE_INTEGER) - (position(b) ?? Number.MAX_SAFE_INTEGER) || byCreation(a, b));
  const inFlight = active.filter(item => !waiting(item) && item.state !== "paused")
    .sort((a, b) => Number(b.state === "downloading") - Number(a.state === "downloading") || byCreation(a, b));
  const paused = active.filter(item => item.state === "paused").sort(byCreation);

  // A completed write invalidates the displayed order. Wait for a new read
  // before another move, even when the acknowledgement was lost.
  useEffect(() => {
    if (!writing.current && snapshot.status === "success") setMoving(null);
    if (!allowed) setNotice("");
  }, [snapshot, allowed]);

  async function prioritize(item: Transfer) {
    if (writing.current || moving || (position(item) ?? 0) < 2) return;
    writing.current = true;
    setMoving(item.id);
    setNotice("");
    try {
      const result = await api.prioritizeTransfer(item.id);
      if (result?.ok !== true) throw new Error();
      setNotice("已调整优先顺序。");
    } catch (error) {
      setNotice(priorityError(error));
    } finally {
      writing.current = false;
      reload();
    }
  }

  function group(title: string, jobs: Transfer[]) {
    if (!jobs.length) return null;
    return <section aria-label={title}>
      <h2>{title} <span>{jobs.length}</span></h2>
      {jobs === inFlight && <BandwidthShare items={inFlight} api={api} reload={reload} snapshot={snapshot} />}
      {jobs === queue && queue.some(item => position(item)) &&
        <p className="transfer-order">排队序号只计算当前可见、可调度的任务。优先下载会将任务移至队首，不会中断当前下载。</p>}
      {jobs.map(item => {
        const rank = position(item);
        return <TransferRow key={item.id} item={item} api={api} reload={reload} position={rank} moving={moving} adjust={adjust}
          prioritize={rank && rank > 1 ? () => void prioritize(item) : undefined} />;
      })}
    </section>;
  }
  return <section aria-label="当前任务" className="transfer-groups">
    {!active.length && <EmptyState title="没有进行中的下载" description="从资源库、资源市场或实例中下载核心、Java 和组件后，可以在这里查看进度。" />}
    {group("进行中", inFlight)}
    {allowed && notice && <p className="transfer-order" role="status">{notice}</p>}
    {group("等待下载", queue)}
    {group("暂停的任务", paused)}
  </section>;
}

// Browsers receive the authenticated app client. The native shell can inject
// request credentials itself, so embedding this page there needs no props.
export function TransfersPage({ api, packReuse }: { api?: ApiClient; packReuse?: boolean } = {}) {
  const preferencesId = useId();
  const connectionsRef = useRef<HTMLSelectElement>(null);
  const [expanded, setExpanded] = useState(false);
  const client = useMemo(() => api ?? new ApiClient(), [api]);
  const [state, reload] = useVisibleRead(signal => client.getTransfers(signal), [client], {
    interval: snapshot => snapshot.error instanceof ApiError && [401, 403, 404].includes(snapshot.error.status)
      ? undefined : snapshot.data?.items.some(item => !isFinished(item)) ? 1000 : 5000,
  });
  const data = state.data;
  const canAdjust = data?.canConfigure === true && data.resumable === true && data.canAdjustParallelism === true;
  const laneHint = canAdjust
    ? "连接数对全部任务生效。分段下载会按新上限分配剩余分段，已有连接会传完手上的分段。整文件下载不会中断。"
    : "连接数从下个文件生效。";
  function adjust() {
    setExpanded(true);
    // The narrow layout reveals its controls on the next render.
    requestAnimationFrame(() => connectionsRef.current?.focus());
  }
  const canManagePartials = data?.canManagePartials === true && data.canConfigure === true && data.resumable === true;
  const [partialsClient, setPartialsClient] = useState<ApiClient>();
  useEffect(() => {
    if (canManagePartials) setPartialsClient(client);
    else if (!data) setPartialsClient(undefined);
  }, [client, canManagePartials, !!data]);
  const active = data?.items.filter(item => !isFinished(item)) ?? [];
  const history = data?.items.filter(isFinished).sort((a, b) => b.updatedAtMs - a.updatedAtMs || byCreation(a, b)) ?? [];
  const { speed, downloading, waitingForData, breakdown } = useMemo(
    () => speedSummary(data?.items ?? [], timing), [data?.items]);
  const queued = active.filter(waiting).length;
  const retrying = active.filter(item => item.state === "retrying").length;
  const paused = active.filter(item => item.state === "paused").length;

  const renderRow = (item: Transfer) => <TransferRow key={item.id} item={item} api={client} reload={reload} />;
  const recent = history.length > 0 && <TransferHistory history={history} renderRow={renderRow} />;
  const canArchive = data?.canManageHistory === true && data.canConfigure === true;
  const shownLimit = data?.canConfigure === true ? data.effectiveLimitKiBps : undefined;
  return <section className="page transfers" aria-labelledby="transfers-title">
    <header className="page__header">
      <div>
        <h1 id="transfers-title" className="page__title" tabIndex={-1}>下载中心</h1>
        <p className="page__subtitle">已提交的下载会在离开后继续。{canArchive ? "想在重启后查看下载结果，可在下方打开「保存的记录」。" : "任务列表只显示本次后台启动后的记录。"}</p>
      </div>
      <div className="transfer-tools">
        {data?.canCheckSources === true && data.canConfigure === true && <SourceChecks client={client} />}
        <Button onClick={reload}>刷新</Button>
      </div>
    </header>
    {!data && state.status === "loading" && <Spinner label="正在读取下载队列" />}
    {state.status === "error" && (state.error instanceof ApiError && state.error.status === 404
      ? <p role="alert">当前后台不支持下载中心，请先更新并重启后台。</p>
      : <ErrorState error={state.error} onRetry={reload} />)}
    {data && <>
      <div className="transfer-toolbar">
        <div className="transfer-summary">
          <strong aria-label="可见任务合计速度">{speed > 0 ? size(speed) + "/s" : waitingForData ? "等待数据" : downloading ? "测速中" : active.length ? "等待传输" : "空闲"}</strong>
          <span>下载 {downloading} 项</span><span>排队 {queued} 项</span>
          {retrying > 0 && <span>重连 {retrying} 项</span>}
          <span>暂停 {paused} 项</span>
        </div>
        {state.loadedAtMs !== null && <SpeedTrend key={data.canConfigure ? "admin" : "visible"}
          at={state.loadedAtMs} speed={speed > 0 || waitingForData ? speed : null} format={size}
          running={downloading > 0} files={downloading} breakdown={breakdown}
          limitReason={data.canConfigure === true ? data.limitReason : undefined}
          capKiBps={shownLimit != null && Number.isSafeInteger(shownLimit) &&
            shownLimit >= 0 && shownLimit <= 1048576 ? shownLimit : undefined} />}
        <QueueControls data={data} client={client} reload={reload} />
        {data.canConfigure && data.resumable && <button type="button" className="transfer-preferences-toggle"
          aria-expanded={expanded} aria-controls={preferencesId} onClick={() => setExpanded(value => !value)}>
          <IconSliders />下载设置
          <span>{!expanded && data.effectiveLimitKiBps !== undefined && "总上限 · " + rate(data.effectiveLimitKiBps)}</span>
          <IconChevronRight />
        </button>}
        <div id={preferencesId} className="transfer-preferences" onFocusCapture={() => setExpanded(true)}>
          <TransferSettings data={data} client={client} reload={reload} connectionsRef={connectionsRef} />
          {data.limitKiBps !== undefined && (!data.canConfigure || data.dailyLimit === undefined) && <p className="transfer-scope">
            {data.canConfigure && data.gameLimitKiBps !== undefined
              ? "本机开服时取两个上限中较低的值，最后一台服务器退出后恢复普通限速。"
              : "限速适用于所有受管文件和分段，速度只汇总可见任务。"}{laneHint}
          </p>}
          {packReuse === true && data.canConfigure === true && <PackCacheSettings client={client} />}
        </div>
      </div>
      {!data.resumable && <p role="alert">断点目录不可用，当前使用单连接下载。请检查数据目录权限。</p>}
      <ActiveJobs active={active} data={data} api={client} reload={reload} snapshot={state} adjust={canAdjust ? adjust : undefined} />
      {canManagePartials
        ? <SavedPartials client={client} reloadQueue={reload} activeJobs={active.map(item => item.id + (item.resumedBytes > 0 ? ":resumed" : "")).sort().join(",")} />
        : data.resumable && partialsClient === client && <p role="alert">断点管理权限或服务已变化，请检查当前会话。已提交的任务请在下载队列中核对。</p>}
      <details className="transfer-help">
        <summary>并行下载与断点保留规则</summary>
        {data.canControlQueue && <p>全部暂停只影响你当前可控制的下载和排队任务。恢复队列只继续本会话批量暂停的任务。单独暂停的任务请在对应行继续。新加入的任务不受影响。</p>}
        {data.canConfigure && data.dailyLimit !== undefined && <p>时段按后台所在电脑的时钟生效。普通、开服和时段限速同时生效时，取其中最低的上限。</p>}
        {data.canConfigure && data.gameLimitKiBps !== undefined && <p>只有当前后台启动并管理的服务器会触发开服限速。启动游戏进程时立即切换，停服保存期间仍然有效。后台重启后，失去管理的旧进程不计入。</p>}
        {data.limitKiBps !== undefined && <p>总限速不含版本查询、浏览器下载或第三方安装器自行联网。网络缓冲会带来短时波动。后台重启后会保留下载设置。</p>}
        {data.items.some(item => item.libraries) && <p>安装 Forge 或 NeoForge 时，依赖总进度包括已核对的缓存和当前传输中的文件。单个文件的编号表示它在清单中的位置。依赖就绪后还需要运行安装器。</p>}
        {data.items.some(item => item.pack || item.libraries) && <p>总进度包含已校验的内容和正在接收的部分。下方按清单编号显示当前文件。重试或让出连接时进度可能回退，剩余时间不含安装。</p>}
        <p id="transfer-parallelism-hint">{laneHint}单连接时，同一批次的文件逐个下载。双连接或四连接时，大文件可分段，符合条件的整合包文件和加载器依赖可并行下载。新版后台在空闲时最多同时下载 4 个小文件。有其他下载排队时会让出连接。</p>
        {canAdjust && <p>点任务行里的连接数可以跳到全局下载设置。没有待分配的分段时，调高上限可能不会增开连接。来源限流或不支持分段时，方屿会继续使用单连接。</p>}
        <p>大小和校验值明确、达到 8 MiB 的大文件可分段下载。不限速时，如果最后一段持续变慢，下载器会尝试重连一次。遇到限流或来源不支持分段时，会降为单连接。</p>
        <p>暂停会让出下载位置。小文件继续时从头下载。后台重启后可在保留的断点或原入口重新确认。符合条件的断点默认保留 24 小时，超出缓存限额时会提前清理。取消任务会清除当前断点。</p>
      </details>
      {canArchive ? <SavedTransfers client={client} activeKinds={active.map(item => item.kind)} reload={reload}>{recent}</SavedTransfers> : recent}
    </>}
  </section>;
}
