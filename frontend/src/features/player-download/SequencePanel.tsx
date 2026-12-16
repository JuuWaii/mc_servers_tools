import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { IconArchive, IconCheck, IconDownload } from "../../components/icons";
import { busySource } from "./cdn";
import { NetworkOptions, type NetworkControl } from "./NetworkOptions";
import { createMeter, duration, pending, percentage } from "./meter";
import { size } from "./selection";
import { downloadZip } from "./mergeSave";
import type { Sequence } from "./sequence";
import { VersionLink } from "./VersionLink";

interface Props {
  sequence: Sequence;
  network: NetworkControl;
  back: () => void;
  onBatchChange?: (pending: boolean) => void;
}

function useSpeed(sequence: Sequence, active: boolean) {
  const [reading, setReading] = useState(pending);
  useEffect(() => {
    setReading(pending);
    if (!active) return;
    const measure = createMeter(sequence.snapshot().transferred);
    const timer = window.setInterval(() => {
      const { transferred, received, localBytes } = sequence.snapshot();
      setReading(measure(transferred, Math.max(0, sequence.planned - (received - localBytes))));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [active, sequence]);
  return reading;
}

const labels = {
  ready: "准备组包", restoring: "正在重新核对进度文件", checking: "正在重新核对本机模组", choosing: "请选择一个新 ZIP 文件", receiving: "正在下载",
  stopping: "正在暂停", paused: "已暂停", writing: "正在写入本批", closing: "正在完成保存",
  saved: "已保存 ZIP", download: "可以保存 ZIP 了", cancelled: "已取消", failed: "保存未完成",
};

export function SequencePanel({ sequence, network, back, onBatchChange }: Props) {
  const view = useSyncExternalStore(sequence.subscribe, sequence.snapshot);
  const { status, current, index, groups, count, received, verified, total } = view;
  const [confirm, setConfirm] = useState<"quit" | "keep" | "back">();
  const [downloaded, setDownloaded] = useState(false);
  const [problem, setProblem] = useState("");
  const [exporting, setExporting] = useState(false);
  const [checkpoint, setCheckpoint] = useState<typeof current>();
  const { defer, waiting, time } = network.cooldown;
  const receiving = status === "receiving";
  const paused = status === "paused";
  const offline = sequence.networkBytes === 0;
  const again = !!view.recheck;
  const done = status === "saved" || status === "download";
  const ended = done || status === "failed" || status === "cancelled";
  const canSave = status === "download" || !!view.rescue;
  const unsaved = !ended || (canSave && !downloaded);
  const { bytesPerSecond, secondsLeft } = useSpeed(sequence, receiving);
  const errors = current?.items.filter(item => item.status === "failed") ?? [];
  const live = current?.items.filter(item => item.status === "downloading" || item.status === "verifying") ?? [];
  const hasPartial = current?.items.some(item => item.bytes && item.status !== "verified");
  const busy = current?.sourceBusy;
  const retryAt = current?.retryAtMs;

  useLayoutEffect(() => { onBatchChange?.(unsaved); }, [onBatchChange, unsaved]);
  useLayoutEffect(() => { if (retryAt) defer(retryAt); }, [defer, retryAt]);
  useEffect(() => {
    if (!unsaved) return;
    function protect(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener("beforeunload", protect);
    return () => window.removeEventListener("beforeunload", protect);
  }, [unsaved]);

  async function saveProgress() {
    if (exporting) return;
    setExporting(true);
    setProblem("");
    try {
      const file = await sequence.checkpoint();
      if (!file) return;
      downloadZip(file.blob, file.name);
      setCheckpoint(current);
    } catch {
      setProblem("未能保存本批进度。请检查下载权限和可用空间，或留在本页继续。");
    } finally { setExporting(false); }
  }

  function save() {
    try {
      if (!sequence.download()) throw new Error();
      setDownloaded(true);
      setProblem("");
    } catch {
      setProblem("浏览器未能保存 ZIP。请检查下载权限和可用空间后重试。");
    }
  }

  return <section className="pd-sequence" aria-label="保存到一个 ZIP">
    <div className="pd-batch">
      <div className="pd-split">
        <h2 aria-live="polite">{!ended && status !== "choosing" && `第 ${index + 1} / ${groups} 批 · `}
          {paused && (busy || errors.length) ? "等待处理" : downloaded && done ? "已请求保存 ZIP" : labels[status]}</h2>
        {!ended && status !== "choosing" && <b>{percentage(received, total)}</b>}
        {done && <span className="pd-code"><IconCheck size={16} />{verified === count ? "全部通过校验" : "提前结束"}</span>}
      </div>
      {status !== "failed" && status !== "cancelled" && <>
        <div className="pd-split">
          <span>已校验 {verified} / {count} 个模组</span>
          <span>{size(received)}{!done && " / " + size(total)}</span>
        </div>
        {!done && <progress aria-label="全部批次进度" max={total} value={received} />}
      </>}
      {sequence.localPlanned > 0 && status !== "cancelled" && status !== "failed" &&
        <p>本机已复用 {view.localCount} / {sequence.localPlanned} 个 · {size(view.localBytes)}{offline && " · 离线组包"}</p>}
      {receiving && <>
        <div className="pd-split">
          <b>{bytesPerSecond === null ? "速度待测" : !bytesPerSecond ? "等待新数据" : size(bytesPerSecond) + "/s"}</b>
          {secondsLeft !== null && <span>预计还需 {duration(secondsLeft)}</span>}
        </div>
        {live.length > 0 && <ul className="pd-file-list">{live.map(item => <li key={item.mod.project}>
          <span>{item.mod.title}</span><b>{item.status === "verifying" ? "校验中" : percentage(item.bytes, item.mod.size)}</b>
        </li>)}</ul>}
        {current?.items.some(item => item.autoRetry === "waiting") && <p>有文件等待自动续传。</p>}
        <NetworkOptions {...network} live disabled={!!busy}
          change={next => { if (sequence.setConnections(next.connections)) network.change(next); }} />
      </>}
      {busy && <p className="pd-wait">下载源繁忙（{busy}）。
        {waiting ? <>请等待 {time} 后手动继续。</> : "请稍后手动继续。"}</p>}
      {paused && errors.length > 0 && <ul className="pd-failed-files" aria-label="本批未通过的文件">
        {errors.map(({ mod, error }) => <li key={mod.project}>
          <b>{mod.title}</b> <VersionLink mod={mod} />
          {(!busy || error !== busySource) && <p>{error}</p>}
        </li>)}
      </ul>}
      {paused && !hasPartial && !errors.length && !view.problem && <p role="status">
        {again ? "本机核对已暂停。已验证的文件仍在本页。"
          : current && current.verified === current.items.length && index + 1 < groups
            ? "本批已暂存，还没有开始下一批。"
            : "当前进度留在本页。点击继续后，会按原来的选择完成余下批次。"}
      </p>}
      {view.problem && <p role="alert">{view.problem}</p>}
      {status === "failed" && <p>合并文件可能没有保存成功，请检查目标位置。
        {view.rescue ? <>本批还有 {view.rescue} 个已校验的文件可单独保存。之前暂存的批次需要重新获取。</> : "请返回后重试或逐批保存。"}</p>}
      {status === "cancelled" && <p>未保存新内容。如果创建了空文件，可以在本机删除。</p>}
      {done && <p>{verified < count && <>这份 ZIP 只含 {verified} 个已校验的模组，另有 {count - verified} 个未保存。</>}
        {status === "saved" || downloaded ? "先备份游戏实例，检查 mods 文件夹中的重复版本。" : "请在关闭页面前保存。"}</p>}
      {downloaded && <p className="pd-saved" role="status">已请求浏览器保存，请到下载列表确认。</p>}
      {problem && <p role="alert">{problem}</p>}
      {paused && current && hasPartial && <aside className="pd-checkpoint">
        <div>
          <strong>下次再继续</strong>
          <p>本批进度包含第 {index + 1} 批收到的 {size(current.receivedBytes)} 数据。{index > 0 && "前面的批次请另外点「提前保存」并保留 ZIP。"}
            下次用原清单打开进度文件。</p>
          {current === checkpoint && <p className="pd-saved" role="status">已请求保存 .biresume，请在下载列表里确认。</p>}
        </div>
        {!confirm && <button type="button" disabled={exporting} onClick={saveProgress}>
          <IconDownload size={17} />{current === checkpoint ? "重新保存本批进度" : "保存本批进度"}
        </button>}
      </aside>}
      {exporting && <p role="status">正在生成本批进度文件…</p>}
      {!confirm && !exporting && <div className="pd-actions">
        {receiving && <button type="button" onClick={sequence.pause}>暂停连续下载</button>}
        {view.canPauseWrite && <button type="button" onClick={sequence.pause}>写完本批后暂停</button>}
        {status === "restoring" && <button type="button" onClick={sequence.cancel}>取消恢复</button>}
        {status === "checking" && <button type="button" onClick={sequence.pause}>暂停核对</button>}
        {paused && <>
          <button type="button" className="pd-primary" disabled={waiting && !offline} onClick={() => sequence.choose("resume")}>
            {again ? "重新核对本批" : offline ? "继续组包" : "继续下载余下批次"}
          </button>
          {hasPartial && <button type="button" disabled={waiting} onClick={() => sequence.choose("full")}>本批未完成项从头重试</button>}
          {verified > 0 && <button type="button" onClick={() => setConfirm("keep")}>
            <IconArchive size={17} />提前保存 {verified} 个模组
          </button>}
          <button type="button" onClick={() => setConfirm("quit")}>{offline || again ? "放弃本次组包" : "放弃本次下载"}</button>
        </>}
        {canSave && <button type="button" className="pd-primary" onClick={save}>
          <IconDownload size={17} />{downloaded ? "重新保存 ZIP" : view.rescue ? "单独保存本批 ZIP" : "保存合并的 ZIP"}
        </button>}
        {ended && <button type="button" onClick={() => unsaved ? setConfirm("back") : back()}>返回选择</button>}
      </div>}
      {confirm && <div role="alert" className="pd-warning">
        {confirm === "keep" ? <>只保存已校验的 {verified} 个模组并结束本次操作。余下的文件可稍后另行处理。</> :
          "尚未保存的内容将丢失，已创建的空文件可能会保留。"}
        <div className="pd-actions">
          <button type="button" onClick={() => setConfirm(undefined)}>留在本页</button>
          <button type="button" onClick={() => {
            setConfirm(undefined);
            if (confirm === "quit") sequence.cancel();
            else if (confirm === "back") back();
            else sequence.choose("keep");
          }}>{confirm === "keep" ? "确认提前结束" : confirm === "quit" ? (offline || again ? "确认放弃组包" : "确认放弃下载") : "不保存并返回"}</button>
        </div>
      </div>}
    </div>
    {!ended && <small>{receiving && "暂停后可以提前保存已校验的模组。"}刷新或关闭页面会丢失未保存的进度。</small>}
  </section>;
}
