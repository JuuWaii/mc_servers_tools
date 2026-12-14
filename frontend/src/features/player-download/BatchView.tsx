import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { IconCheck, IconDownload } from "../../components/icons";
import { modrinthVersionPage, type DownloadItem } from "./engine";
import type { Run } from "./session";
import { size } from "./selection";

interface Props {
  run: Run;
  version: string;
  onBack: () => void;
  onNext: () => void;
}

const label: Record<DownloadItem["status"], string> = {
  queued: "等待", downloading: "正在下载", verifying: "校验中", verified: "校验通过", failed: "未通过",
};

export function BatchView({ run: { batch, groups, index }, version, onBack, onNext }: Props) {
  const view = useSyncExternalStore(batch.subscribe, batch.get);
  const { phase, items, verified, failed, receivedBytes, totalBytes } = view;
  const [saved, setSaved] = useState(0);
  const [intent, setIntent] = useState<"next" | "back" | null>(null);
  const [problem, setProblem] = useState("");
  const [failuresOnly, setFailuresOnly] = useState(false);
  const anchor = useRef<HTMLAnchorElement>(null);
  const download = useRef("");
  const active = phase === "active", saving = phase === "saving";
  const complete = verified === items.length;
  const nextGroup = groups[index + 1];
  const missing = items.length - verified;
  const state = saving ? "正在打包" : active ? "下载中" : complete ? "全部通过校验"
    : phase === "stopped" ? "已暂停" : verified ? "部分文件未通过" : "下载未通过";
  const visible = failuresOnly && failed ? items.filter(row => row.status === "failed") : items;
  const grouped = groups.length > 1;
  const prefix = "BlockIsle-mods-" + version.slice(0, 12);
  const name = prefix + (grouped ? "-" + String(index + 1).padStart(2, "0") : "") + (complete ? "" : "-partial") + ".zip";

  function release() {
    const url = download.current;
    download.current = "";
    // A browser can still be handling the previous click on navigation.
    if (url) window.setTimeout(() => URL.revokeObjectURL(url), 3000);
  }
  useLayoutEffect(() => release, []);

  async function save() {
    setProblem("");
    setIntent(null);
    const zip = await batch.zip();
    if (!zip || !anchor.current) return;
    try {
      release();
      download.current = URL.createObjectURL(zip);
      anchor.current.href = download.current;
      anchor.current.download = name;
      anchor.current.click();
      setSaved(verified);
    } catch {
      setProblem("浏览器未能保存文件。请检查下载权限，或减少选择后重试。");
    }
  }

  function leave(action: "next" | "back") {
    if (intent !== action && (verified > saved || (action === "next" && !complete))) {
      setIntent(action);
      return;
    }
    if (action === "back") onBack();
    else onNext();
  }

  return <>
    <section className="pd-batch">
      <div className="pd-split">
        <h2 role="status">{grouped && `第 ${index + 1} / ${groups.length} 批 · `}{state}</h2>
        <span className="pd-total">{size(receivedBytes)} / {size(totalBytes)}</span>
      </div>
      <progress aria-label="本批已读取" max={totalBytes} value={receivedBytes} />
      <div className="pd-split">
        <p>已验证 <b>{verified} / {items.length}</b> · 失败 {failed}</p>
        <div className="pd-actions">
          {active && <button type="button" onClick={batch.stop}>暂停下载</button>}
          {!active && !complete && <button type="button" disabled={saving} onClick={() => {
            setIntent(null);
            setProblem("");
            setFailuresOnly(false);
            void batch.resume();
          }}>{phase === "stopped" ? "继续下载" : "重试未通过项"}</button>}
          {!active && verified > 0 && <button type="button" className="pd-primary" disabled={saving} onClick={() => void save()}>
            <IconDownload size={17} />{saved === verified ? "重新保存 ZIP" : `保存 ${verified} 个模组 ZIP`}
          </button>}
          <a hidden ref={anchor} rel="noreferrer" />
        </div>
      </div>
      {(view.issue || problem) && <p role="alert">{view.issue || problem}</p>}
      {active || phase === "stopped" ? <p>暂停会保留已验证的文件。继续时，未完成的文件将从头下载。</p>
        : !complete && <p className="pd-warning">还有 {missing} 个模组未通过校验，ZIP 中只包含已验证的文件。可以重试，或到对应版本页手动下载。</p>}
      {saved > 0 && <p className="pd-saved" role="status">已请求保存 {saved} 个文件。请在浏览器下载列表确认保存成功。将 ZIP 解压到对应游戏实例，检查 <code>mods</code> 中是否有重复版本。</p>}
    </section>
    <div className="pd-split">
      <h2>文件详情</h2>
      {failed > 0 && <button type="button" className="pd-quiet" onClick={() => setFailuresOnly(!failuresOnly)}>
        {failuresOnly ? "显示全部" : "只看失败"}</button>}
    </div>
    <ul className="pd-list" aria-label="下载文件">
      {visible.map(({ mod, status, bytes, error }) => <li key={mod.project} className="pd-file">
        <div>
          <b>{mod.title}</b>
          <small className={status === "verified" ? "pd-good" : ""}>
            {status === "verified" && <IconCheck size={14} />}{label[status]} · {status === "downloading" && size(bytes) + " / "}{size(mod.size)}
          </small>
          {error && <p className="pd-error">{error}</p>}
        </div>
        <a href={modrinthVersionPage(mod)} target="_blank" rel="noopener noreferrer" aria-label={mod.title + " 的 Modrinth 版本页"}>版本页 ↗</a>
      </li>)}
    </ul>
    {!active && <div className="pd-exit">
      {intent && <div className="pd-warning" role="alert">
        {verified > saved && <p>还有 {verified - saved} 个已验证的文件未保存，离开本批后需要重新下载。</p>}
        {intent === "next" && !complete && <p>跳过 {missing} 个未完成的文件后，下一批不会包含它们。</p>}
        <div className="pd-actions">
          <button type="button" onClick={() => setIntent(null)}>留在本批</button>
          <button type="button" onClick={() => leave(intent)}>{intent === "back" ? "放弃并返回" : "跳过并下载下一批"}</button>
        </div>
      </div>}
      <div className="pd-split">
        <button type="button" disabled={saving} onClick={() => leave("back")}>返回选择</button>
        {nextGroup && <button type="button" disabled={saving || (complete && saved !== verified)}
          className="pd-primary" onClick={() => leave("next")}>下载第 {index + 2} 批 · {nextGroup.length} 个</button>}
      </div>
    </div>}
  </>;
}
