import { memo, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { IconArchive, IconCheck, IconDownload, IconSearch } from "../../components/icons";
import { NetworkOptions, type NetworkControl } from "./NetworkOptions";
import { VersionLink } from "./VersionLink";
import { useFileDrop } from "../client-pack/fileDrop";
import { LocalJars } from "./LocalJars";
import { canPair, extendedSeconds, MAX_LOCAL_ARCHIVES, MIN_DUAL_BYTES, type DownloadItem } from "./engine";
import type { Run } from "./session";
import { ResumeArchive, type ContinueArchive } from "./ResumeArchive";
import { FILES_PER_PAGE as PAGE, size } from "./selection";
import { duration, percentage } from "./meter";

interface Props {
  run: Run;
  network: NetworkControl;
  version: string;
  onBack: () => void;
  onMerge: () => void;
  onNext: (jars?: readonly File[]) => void;
  onContinue: ContinueArchive;
  onBatchChange?: (pending: boolean) => void;
}

const label: Record<DownloadItem["status"], string> = {
  queued: "等待", downloading: "正在下载", verifying: "校验中", verified: "校验通过", failed: "未通过",
};

type FileProps = DownloadItem & {
  first: boolean;
  prioritize?: (project: string) => boolean;
};

function Segment({ name, value, total }: { name: string; value: number; total: number }) {
  return <span>
    {name}
    <progress aria-label={name + "已接收"} max={total} value={value} />
    <span>{Math.floor(value * 100 / total)}%</span>
  </span>;
}

const FileRow = memo(function FileRow({
  mod, status, bytes, error, dual, singleOnly, tailBytes, resumedBytes, restarted, autoRetry, local, fullRestarted, first, prioritize,
}: FileProps) {
  const middle = Math.floor(mod.size / 2);
  const partial = bytes > 0 && (status === "queued" || status === "failed");
  const inFlight = status === "downloading" || partial;
  return <li className="pd-file">
    <div>
      <b>{mod.title}</b>
      <small className={status === "verified" ? "pd-good" : ""}>
        {status === "verified" && <IconCheck size={14} />}
        {local ? "本机补齐 · 校验通过" : partial ? "进度已保留" : label[status]} · {inFlight && size(bytes) + " / "}{size(mod.size)}
        {tailBytes !== undefined && !dual && (partial ? " · 已保留后段" : " · 正在补齐前段")}
        {dual === "parallel" && <> · <span className="pd-mode">
          {status === "verified" ? "已用双路下载" : resumedBytes ? "双路续传" : "双路分段"}
        </span></>}
        {dual === "serial" && " · 已调至单路"}
        {dual === "single" && " · 来源返回完整文件，使用单路"}
        {singleOnly && !local && (status === "verified" ? " · 已用单路重试" :
          status === "downloading" || status === "verifying" ? " · 使用单路" : "")}
        {!!resumedBytes && !partial && <> · <span className="pd-mode">续传复用 {size(resumedBytes)}</span></>}
        {autoRetry === "waiting" && " · 等待自动续传"}
        {autoRetry === "attempted" && " · 已尝试自动续传"}
        {fullRestarted && !partial && !resumedBytes && " · 已按选择从头接收"}
        {restarted && !fullRestarted && !partial && !resumedBytes && " · 下载源返回完整文件，已从头接收"}
      </small>
      {tailBytes !== undefined && <div className="pd-parts" role="group" aria-label={mod.title + " 分段进度"}>
        <Segment name="前段" value={bytes - tailBytes} total={middle} />
        <Segment name="后段" value={tailBytes} total={mod.size - middle} />
      </div>}
      {error && <p className="pd-error">{error}</p>}
    </div>
    {prioritize && <button type="button" className="pd-priority" aria-disabled={first}
      aria-label={first ? mod.title + " 已在队首" : "优先下载 " + mod.title}
      title={first ? "排在待下载文件的第一位" : "移到队首。已开始的下载和自动续传不受影响。"}
      onClick={() => { if (!first) prioritize(mod.project); }}>
      {first ? "已在队首" : "优先下载"}
    </button>}
    <VersionLink mod={mod} />
  </li>;
});

export function BatchView({ network, run: { batch, groups, index, assembly, continuation }, version, onBack, onNext, onContinue, onMerge, onBatchChange }: Props) {
  const view = useSyncExternalStore(batch.subscribe, batch.get);
  const { phase, items, verified, failed, receivedBytes, totalBytes, localResult, retryAtMs } = view;
  const complete = verified === items.length;
  const { sourceBusy, fullRun, extendedRun } = view;
  const { cooldown: { defer, waiting: cooling, time }, options } = network;
  useLayoutEffect(() => {
    if (sourceBusy && retryAtMs) defer(retryAtMs);
  }, [sourceBusy, retryAtMs, defer]);
  const [savedProgress, setSavedProgress] = useState(0);
  const [saved, setSaved] = useState(0);
  const [intent, setIntent] = useState<"next" | "back" | null>(null);
  const [problem, setProblem] = useState("");
  const [failuresOnly, setFailuresOnly] = useState(false);
  const [page, setPage] = useState(0);
  const [search, setSearch] = useState("");
  const anchor = useRef<HTMLAnchorElement>(null);
  const download = useRef("");
  const matching = phase === "matching";
  const active = phase === "active", saving = matching || phase === "saving" || phase === "exporting";
  const nextGroup = groups[index + 1];
  const zipCount = !assembly && nextGroup ? batch.archives.length : 0;
  const waitForNext = !assembly && cooling;
  const missing = items.length - verified;
  const rejected = items.filter(item => item.status === "failed" && item.dual === "rejected").length;
  const singleRetry = failed > 0 && items.every(item => item.status === "verified" ||
    (item.singleOnly && item.status === "failed" && !item.bytes));
  const { bytesPerSecond, secondsLeft } = view.reading;
  const kept = items.reduce((sum, row) => sum + (row.status === "queued" || row.status === "failed" ? row.bytes : 0), 0);
  const fullSize = items.reduce((sum, row) => sum + (row.status === "verified" ? 0 : row.mod.size), 0);
  const fromDisk = items.filter(row => row.local).length;
  const justRestored = batch.restored > 0 && !view.transferredBytes && !fromDisk && phase === "stopped";
  const pending = active || saving || verified > saved || kept > 0;
  useLayoutEffect(() => { onBatchChange?.(pending); }, [onBatchChange, pending]);
  const receivingCount = active ? items.filter(row => row.status === "downloading").length : 0;
  const occupied = receivingCount + (active ? items.filter(row => row.status === "verifying").length : 0);
  const draining = !sourceBusy && occupied > options.connections;
  const timedOut = !active && !sourceBusy && !cooling && !complete
    ? items.filter(row => row.status === "failed" && row.timeout).length : 0;
  const deferred = sourceBusy ? items.filter(row => row.status === "queued").length : 0;
  const transferring = receivingCount > 0;
  // Search and pagination affect only visibility. A file outside the current
  // page can still be ahead of the search result in the download queue.
  const canPrioritize = active && !sourceBusy && !!view.nextProject &&
    items.some(row => row.status === "queued" && !row.autoRetry && row.mod.project !== view.nextProject);
  const waiting = active && items.some(row => row.autoRetry === "waiting");
  const attempts = items.filter(row => row.autoRetry === "attempted").length;
  const matchingText = view.archiveCheck
    ? "正在核对模组 ZIP · " + view.archiveCheck.index + " / " + view.archiveCheck.total
    : "正在核对本机 JAR";
  const state = matching ? matchingText : phase === "ready" ? "还差 " + missing + " 个模组" : phase === "exporting" ? "正在保存进度" : saving ? "正在打包" : active ? sourceBusy ? "正在完成已开始的文件" : "下载中"
    : sourceBusy ? "下载源繁忙" : complete ? "全部通过校验"
    : phase === "stopped" ? "已暂停" : rejected > 0 && rejected === missing ? "分段不可用" : verified ? "部分文件未通过" : "下载未通过";
  const query = search.trim().toLowerCase();
  const filtered = failuresOnly && failed ? items.filter(row => row.status === "failed") : items;
  const visible = query ? filtered.filter(({ mod }) =>
    mod.title.toLowerCase().includes(query) || mod.project.toLowerCase().includes(query)) : filtered;
  const pages = Math.ceil(visible.length / PAGE);
  const current = Math.min(page, Math.max(0, pages - 1));
  const receiving = items.findIndex(row => row.status === "downloading" || row.status === "verifying");
  const target = Math.floor(receiving / PAGE);
  function showPage(next: number) {
    setPage(next);
    setSearch("");
    setFailuresOnly(false);
  }
  const grouped = groups.length > 1;
  const prefix = "BlockIsle-mods-" + version.slice(0, 12);
  const stem = prefix + (grouped ? "-" + String(index + 1).padStart(2, "0") : "");
  const name = stem + (complete ? "" : "-partial") + ".zip";

  async function addLocal(files: File[]) {
    if (active || saving || complete || !files.length) return;
    setProblem("");
    setIntent(null);
    const result = await batch.addLocal(files);
    if (result?.added) {
      setSavedProgress(0);
      showPage(0);
    }
  }
  const drop = useFileDrop(!active && !saving && !complete, transfer => void addLocal(Array.from(transfer.files)));

  function release() {
    const url = download.current;
    download.current = "";
    // A browser can still be handling the previous click on navigation.
    if (url) window.setTimeout(() => URL.revokeObjectURL(url), 3000);
  }
  useLayoutEffect(() => release, []);

  async function save(progress = false) {
    setProblem("");
    setIntent(null);
    const file = progress ? await batch.checkpoint(version, groups, index) : await batch.zip();
    if (!file || !anchor.current) return;
    try {
      release();
      download.current = URL.createObjectURL(file);
      anchor.current.href = download.current;
      anchor.current.download = progress ? stem + ".biresume" : name;
      anchor.current.click();
      if (progress) setSavedProgress(receivedBytes);
      else setSaved(verified);
    } catch {
      setProblem("浏览器未能保存文件。请检查下载权限，或减少选择后重试。");
    }
  }

  function downloadMissing(mode: "resume" | "full" | "extended") {
    if (mode === "extended" && !timedOut) return;
    if (active || saving || cooling || complete || (mode === "full" && !kept)) return;
    setIntent(null);
    setProblem("");
    showPage(0);
    setSavedProgress(0);
    if (mode === "extended") void batch.resume({ ...network.options, extendedWait: true });
    else void batch.resume(network.options, mode);
  }

  function leave(action: "next" | "back") {
    if (action === "next" && waitForNext) return;
    if (intent !== action && (verified > saved || kept > 0 || (action === "next" && !complete))) {
      setIntent(action);
      return;
    }
    if (action === "back") onBack();
    else onNext();
  }

  return <>
    <section className="pd-batch">
      <div className="pd-split">
        <h2 aria-live="polite" aria-atomic="true">{grouped && `第 ${index + 1} / ${groups.length} 批 · `}{state}</h2>
        <span className="pd-total"><b>{percentage(receivedBytes, totalBytes)}</b> · {size(receivedBytes)} / {size(totalBytes)}</span>
      </div>
      <progress aria-label="本批已读取" max={totalBytes} value={receivedBytes} />
      {phase === "finished" && !sourceBusy && rejected > 0 && <p className="pd-warning" role="status">
        有 {rejected} 个文件的分段信息无法核对。重试时会用单路从头下载{rejected === 1 ? "这个文件" : "这些文件"}。{verified > 0 && "已通过的文件会保留。"}
      </p>}
      {active && <div className="pd-rate">
        <b>{!transferring ? waiting ? "等待自动续传" : "等待校验" : bytesPerSecond === null ? "速度待测" : size(bytesPerSecond) + "/s"}</b>
        {transferring && <span>{receivingCount} 个文件下载中{!sourceBusy &&
          (draining ? " · 正在调至 " + options.connections + " 个" : " · 最多 " + options.connections + " 个")}</span>}
        {waiting && transferring && <span>有文件等待自动续传</span>}
        {transferring && bytesPerSecond === 0 && <span>近 5 秒没有收到新数据</span>}
        {transferring && secondsLeft !== null && <span>本批还需约 {duration(secondsLeft)}</span>}
      </div>}
      {transferring && items.some(item => item.status === "downloading" && item.dual === "parallel") &&
        <p className="pd-kept" role="status">正在用空闲连接分段下载。暂停后两段都能保留，继续时只请求缺少的部分。</p>}
      {extendedRun && !sourceBusy && <p className="pd-kept" role="status">本次已延长等待。最多等 {extendedSeconds.response} 秒响应，连续 {extendedSeconds.body} 秒没收到数据才中断。</p>}
      {timedOut > 0 && <div className="pd-warning pd-split pd-timeout">
        <div>
          <strong>{timedOut} 个文件下载超时</strong>
          <p id="pd-wait-help">只重试剩余 {missing} 个文件。本次可等 {extendedSeconds.response} 秒响应，连续 {extendedSeconds.body} 秒没收到数据才中断。</p>
        </div>
        <button type="button" disabled={saving} aria-describedby="pd-wait-help"
          onClick={() => downloadMissing("extended")}>延长等待并重试</button>
      </div>}
      {fullRun && <p className="pd-kept" role="status">本次从头下载未完成项，不自动续传。收到新数据后，原有的进度可能下降。</p>}
      {active && items.length > 1 && !sourceBusy && <NetworkOptions {...network} live reordered={view.reordered}
        options={fullRun ? { ...options, retryInterrupted: false } : options} disabled={false} change={next => {
          if (batch.setConnections(next.connections)) network.change({ ...options, connections: next.connections });
        }} />}
      {draining && <p className="pd-kept" role="status">已开始的 {occupied} 个文件会继续下载或校验。空出位置后按新上限继续。</p>}
      {!active && (!complete || nextGroup) && <NetworkOptions {...network} disabled={saving}
        dualEligible={complete ? nextGroup?.some(mod => mod.size >= MIN_DUAL_BYTES)
          : items.some(item => item.status !== "verified" && !item.singleOnly && canPair(item.mod.size, item.bytes, item.tailBytes))}
        batchSize={complete ? nextGroup?.length : missing} />}
      {!active && !sourceBusy && cooling && (!complete || nextGroup) && <p className="pd-warning">请等待 {time} 后再联网下载。仍可使用本地 JAR 或模组 ZIP。</p>}
      {sourceBusy && <div className="pd-warning pd-source-busy">
        <strong>{sourceBusy === 429 ? "下载源限制了请求频率" : "下载源暂时无法服务"}（HTTP {sourceBusy}）</strong>
        <p>不会自动重试。{deferred > 0 && <>还有 {deferred} 个文件在等待。</>}已验证的文件会保留。</p>
        {cooling ? <p>等待 <b>{time}</b> 后，请手动继续。</p>
          : !active && <p>请稍后手动继续，只下载未完成的文件。</p>}
      </div>}
      <div className="pd-split">
        <p>已验证 <b>{verified} / {items.length}</b>{(failed > 0 || !fromDisk) && <> · 失败 {failed}</>}
          {fromDisk > 0 && <> · 本机补齐 {fromDisk} 个</>}
          {attempts > 0 && <> · 已尝试自动续传 {attempts} 个</>}
        </p>
        <div className="pd-actions">
          {active && <button type="button" onClick={batch.stop}>暂停下载</button>}
          {!active && !complete && <button type="button" className="pd-primary" disabled={saving || cooling}
            onClick={() => downloadMissing("resume")}>{phase === "ready" ? "下载剩余 " + missing + " 个" : sourceBusy ? "继续下载 " + missing + " 个文件" : phase === "stopped" ? "继续下载" : singleRetry ? "单路重试" : "重试未通过项"}</button>}
          {!active && !complete && receivedBytes > 0 &&
            <button type="button" disabled={saving} onClick={() => void save(true)}>保存下载进度</button>}
          {!active && verified > 0 && <button type="button" className={complete ? "pd-primary" : undefined} disabled={saving} onClick={() => void save()}>
            <IconDownload size={17} />{saved === verified ? "重新保存 ZIP" : `保存 ${verified} 个模组 ZIP`}
          </button>}
          <a hidden ref={anchor} rel="noreferrer" />
        </div>
      </div>
      {!active && !complete && kept > 0 && <details className="pd-progress-help pd-full-help">
        <summary>续传一直失败？</summary>
        <p id="pd-full-note">可改为完整下载剩余 {missing} 个文件（{size(fullSize)}），其中约 {size(kept)} 需要重新接收。已通过校验的文件不会重下。
          收到新数据后才会替换对应断点。本次不自动续传。</p>
        <button type="button" disabled={saving || cooling} aria-describedby="pd-full-note"
          onClick={() => downloadMissing("full")}>从头下载未完成项</button>
      </details>}
      {!active && !complete && <div className="pd-split pd-local" {...drop}>
        <p id="pd-local-help">拖入 JAR 或最多 8 份方屿模组 ZIP，请分开选择两种格式。合并包也能用，只在本机核对本批需要的文件。</p>
        {matching ? <button type="button" onClick={batch.stop}>取消核对</button> :
          <LocalJars label="从本机补齐" description="pd-local-help" disabled={saving} onChoose={files => void addLocal(files)} />}
      </div>}
      {localResult && <p className={localResult.added ? "pd-saved" : "pd-warning"} role="status">
        {localResult.archive && (localResult.archives
          ? <>已核对 {localResult.archives} 份模组 ZIP。</>
          : <>已核对模组 ZIP。</>)}
        {localResult.added ? <>本次补齐 {localResult.added} 个（{size(localResult.bytes)}）。</> : "没有找到本批可补齐的文件。"}
        {localResult.skipped > 0 && <>已跳过 {localResult.skipped} 个{grouped && localResult.archive
          ? "本批未使用的文件。其他批次可以另行核对。" : "重复或不匹配的文件。"}</>}
      </p>}
      {(view.issue || problem) && <p role="alert">{view.issue || problem}</p>}
      {active && <p>暂停后可更改自动续传设置或保存进度。刷新或关闭页面会清除未保存的进度。</p>}
      {justRestored && !savedProgress && <p className="pd-saved" role="status">
        已从本机读取 {size(batch.restored)}。{!complete && "请核对本批文件，再点「继续下载」。"}
      </p>}
      {continuation?.initial === view && !intent && <ResumeArchive groups={groups} index={index}
        current={view} waiting={cooling} begin={onContinue} />}
      {!active && !justRestored && !savedProgress && kept > 0 && <p className="pd-kept">已保留 {size(kept)} 未完成数据。下载源不支持续传时将重新下载。</p>}
      {!active && items.some(item => item.tailBytes) && <p className="pd-kept">已保留后段数据。继续下载时会跳过已有部分。保存进度后，请用支持双段进度的新版工具打开。</p>}
      {phase === "stopped" && !justRestored && !savedProgress && !kept && !complete && <p>没有可续传的片段。继续时会跳过已验证的文件，其余从头下载。</p>}
      {phase === "finished" && !sourceBusy && !complete && rejected !== missing && timedOut === 0 && <p className="pd-warning">还有 {missing} 个模组未通过校验。{verified > 0 && "ZIP 中只包含已验证的文件。"}可以重试，或到对应版本页手动下载。</p>}
      {timedOut > 0 && verified > 0 && <p>当前 ZIP 只包含已验证的 {verified} 个文件。</p>}
      {!active && !complete && receivedBytes > 0 && (savedProgress > 0 ?
        <p className="pd-saved" role="status">已请求保存 {size(savedProgress)} 进度，请在浏览器中确认。下次先选择原客户端包，再点「打开下载进度」。</p>
        : <details className="pd-progress-help">
          <summary>下次如何继续？</summary>
          <p>点「保存下载进度」，同时保留原客户端包。下次先打开原清单，再点「打开下载进度」。进度文件含本批已收到的数据，仅供自己续传，请勿分享或放进游戏目录。</p>
        </details>)}
      {saved > 0 && <p className="pd-saved" role="status">
        已请求保存 {saved} 个文件。请在浏览器下载列表确认保存成功。
        {saved < verified ? "本批又有文件通过校验，请重新保存 ZIP。" :
          !complete ? "这份 ZIP 只包含已验证的文件，补齐后请重新保存。" :
          <>将 ZIP 解压到对应游戏实例，检查 <code>mods</code> 中是否有重复版本。</>}
      </p>}
      {grouped && groups.length <= MAX_LOCAL_ARCHIVES && !nextGroup && complete && saved === verified && !pending &&
        <div className="pd-merge-link">
          <p>已保存各批文件？在本机合并后，只用解压一次。</p>
          <button type="button" onClick={onMerge}><IconArchive size={17} />合并各批 ZIP</button>
        </div>}
    </section>
    <div className="pd-split">
      <h2>文件详情</h2>
      {items.length > PAGE && <label className="pd-search"><IconSearch size={16} />
        <input type="search" value={search} aria-label="搜索下载文件" placeholder="名称或项目编号" maxLength={200}
          onChange={e => { setSearch(e.currentTarget.value); setPage(0); }} />
      </label>}
      {failed > 0 && <button type="button" className="pd-quiet" onClick={() => {
        setFailuresOnly(!failuresOnly);
        setPage(0);
      }}>
        {failuresOnly ? "显示全部" : "只看失败"}</button>}
    </div>
    {items.length > PAGE && <div className="pd-split pd-pages">
      <div className="pd-actions">
        {pages > 1 && <button disabled={!current} onClick={() => setPage(current - 1)}>上一页</button>}
        <span>{pages > 1 ? `${current + 1} / ${pages} 页` : `${visible.length} 项`}</span>
        {pages > 1 && <button disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}>下一页</button>}
      </div>
      {active && target >= 0 && (current !== target || !!query || failuresOnly) &&
        <button className="pd-quiet" onClick={() => showPage(target)}>定位下载中</button>}
    </div>}
    {!visible.length && <p role="status">未找到匹配项。搜索只影响列表，不改变本批下载或保存的文件。</p>}
    <ul className="pd-list" aria-label="下载文件" hidden={!visible.length}>
      {visible.slice(current * PAGE, (current + 1) * PAGE).map(row => <FileRow key={row.mod.project} {...row}
        first={canPrioritize && row.mod.project === view.nextProject}
        prioritize={canPrioritize && row.status === "queued" && !row.autoRetry ? batch.prioritize : undefined} />)}
    </ul>
    {!active && <div className="pd-exit">
      {intent && <div className="pd-warning" role="alert">
        {kept > 0 && <p>离开本批会清除 {size(kept)} 未完成数据。</p>}
        {verified > saved && <p>还有 {verified - saved} 个已验证的文件未保存，离开本批后需要{fromDisk ? "重新选择文件或下载" : "重新下载"}。</p>}
        {intent === "next" && !complete && <p>跳过 {missing} 个未完成的文件后，下一批不会包含它们。</p>}
        <div className="pd-actions">
          <button type="button" onClick={() => setIntent(null)}>留在本批</button>
          <button type="button" disabled={intent === "next" && waitForNext} onClick={() => leave(intent)}>{intent === "back" ? "放弃并返回" : assembly ? "跳过并准备下一批" : "跳过并下载下一批"}</button>
        </div>
      </div>}
      {nextGroup && complete && saved === verified && <small id="pd-next-local">
        {assembly ? "下一批先校验本机已有的模组。需要下载时会请你确认。" : zipCount
          ? "上次选的 ZIP 只在这次操作中保留。复用时会重新核对，缺少的文件由你确认后再下载。"
          : "下一批也可以先选本地 JAR 或最多 8 份方屿模组 ZIP。"}
      </small>}
      <div className="pd-split">
        <button type="button" disabled={saving} onClick={() => leave("back")}>返回选择</button>
        {!assembly && nextGroup && complete && saved === verified && <div className="pd-actions">
          {zipCount > 0 && <button type="button" aria-describedby="pd-next-local" disabled={saving}
            onClick={() => {
              const files = batch.archives;
              if (files.length) onNext(files);
            }}><IconArchive size={17} />用上次的 {zipCount} 份 ZIP 核对第 {index + 2} 批</button>}
          <LocalJars label={`本机补齐第 ${index + 2} 批`} description="pd-next-local" disabled={saving} onChoose={onNext} />
        </div>}
        {nextGroup && <button type="button" disabled={saving || waitForNext || (complete && saved !== verified)}
          className="pd-primary" onClick={() => leave("next")}>{assembly ? "准备" : "下载"}第 {index + 2} 批 · {nextGroup.length} 个</button>}
      </div>
    </div>}
  </>;
}
