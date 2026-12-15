import { useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ConsoleMark, WorldArt } from "../../components/WorldArt";
import { IconCheck, IconDownload, IconShield } from "../../components/icons";
import { CheckError, checkPlayerMods, readPlayerManifest, type PlayerCheck, type PlayerManifest } from "../client-pack/verify";
import { droppedPack, useFileDrop } from "../client-pack/fileDrop";
import { droppedMods, pickedFolder } from "./folder";
import { CheckResult } from "./CheckResult";
import "./player-check.css";

type Stage = "pack" | "mods" | "previous";
type Selection = File[] | ((signal: AbortSignal) => File[] | Promise<File[]>);
type Job = { stage: Stage | "folder"; checked: number; total: number };
const loaderNames: Record<string, string> = { "fabric-loader": "Fabric", forge: "Forge", neoforge: "NeoForge" };

function Versions({ plan }: { plan: PlayerManifest }) {
  const required = plan.mods.filter(item => item.client === "required").length;
  const loader = Object.keys(plan.dependencies).find(key => key !== "minecraft");
  return <div className="pc-manifest">
    <b><IconCheck size={17} /> 清单校验通过</b>
    <ul>
      <li>Minecraft {plan.dependencies.minecraft}</li>
      <li>{loader ? loaderNames[loader] + " " + plan.dependencies[loader] : "原版客户端"}</li>
      <li>{required} 个必需 · {plan.mods.length - required} 个可选</li>
    </ul>
    <small>清单编号 <code>{plan.versionId.slice(0, 12)}</code> · 请在启动器里核对游戏和加载器版本。</small>
  </div>;
}

// This page has no API client, file cache, launcher hooks or credentials.
// Keep File objects out of component state, including while reading a manifest.
export function PlayerCheckPage({ offline = false }: { offline?: boolean } = {}) {
  const [plan, setPlan] = useState<PlayerManifest>();
  const [result, setResult] = useState<PlayerCheck>();
  const [previous, setPrevious] = useState<PlayerManifest>();
  const compare = useRef<HTMLDetailsElement>(null);
  const oldPack = useRef<HTMLInputElement>(null);
  const [revision, setRevision] = useState(0);
  const [job, setJob] = useState<Job>();
  const [failure, setFailure] = useState("");
  const [notice, setNotice] = useState("");
  const active = useRef<AbortController | null>(null);
  const pack = useRef<HTMLInputElement>(null);
  const mods = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const canPickFolder = "webkitdirectory" in HTMLInputElement.prototype;
  const outcome = useRef<HTMLHeadingElement>(null);
  const empty = useRef<HTMLDetailsElement>(null);
  const secure = typeof globalThis.crypto?.subtle?.digest === "function";
  const busy = !!job;
  const packDrop = useFileDrop(secure && !busy, transfer => void run("pack", () => {
    const file = droppedPack(transfer);
    if (!file) throw new CheckError("请只拖入一个 .mrpack 或方屿玩家套件 ZIP。");
    return [file];
  }));
  const priorDrop = useFileDrop(secure && !busy && !!plan, transfer => void run("previous", () => {
    const file = droppedPack(transfer);
    if (!file) throw new CheckError("请只拖入一个旧客户端包或玩家套件。");
    return [file];
  }));
  const modDrop = useFileDrop(secure && !busy && (!!plan?.mods.length || !!previous?.mods.length),
    transfer => void run("mods", signal => droppedMods(transfer, signal)));

  function stop(message = "") {
    const operation = active.current;
    active.current = null;
    operation?.abort();
    setJob(undefined);
    setNotice(message);
    setFailure("");
  }

  function forgetPrevious() {
    setPrevious(undefined);
    setResult(undefined);
    setFailure("");
    setNotice("");
    if (oldPack.current) oldPack.current.value = "";
  }

  function reset() {
    stop();
    setPlan(undefined);
    forgetPrevious();
    if (pack.current) pack.current.value = "";
    if (mods.current) mods.current.value = "";
    if (folder.current) folder.current.value = "";
    if (empty.current) empty.current.open = false;
  }

  useLayoutEffect(() => {
    const oldTitle = document.title;
    document.title = (offline ? "离线" : "") + "核对玩家模组 · 方屿 BlockIsle";
    const root = document.documentElement;
    const previous = root.dataset.theme;
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    const apply = () => { root.dataset.theme = media?.matches ? "dark" : "light"; };
    apply();
    media?.addEventListener("change", apply);
    // Clear the rendered list before the browser takes a back/forward snapshot.
    const hide = () => flushSync(reset);
    window.addEventListener("pagehide", hide);
    return () => {
      document.title = oldTitle;
      window.removeEventListener("pagehide", hide);
      media?.removeEventListener("change", apply);
      if (previous === undefined) delete root.dataset.theme;
      else root.dataset.theme = previous;
      const operation = active.current;
      active.current = null;
      operation?.abort();
    };
  }, [offline]);

  // Move focus in the commit that inserts this report. A later passive
  // effect can steal focus after someone has already reached the filters.
  useLayoutEffect(() => {
    if (result) outcome.current?.focus();
  }, [result]);

  async function run(stage: Stage, selection: Selection) {
    if (active.current || !secure) return;
    const ctrl = new AbortController();
    const current = () => active.current === ctrl;
    active.current = ctrl;
    setFailure("");
    setNotice("");
    setResult(undefined);
    if (empty.current) empty.current.open = false;
    if (stage === "pack") setPlan(undefined);
    if (stage !== "mods") {
      forgetPrevious();
      if (stage === "pack" && compare.current) compare.current.open = false;
    }
    try {
      if (typeof selection === "function" && stage === "mods") setJob({ stage: "folder", checked: 0, total: 0 });
      const files = typeof selection === "function" ? await selection(ctrl.signal) : selection;
      if (!current()) return;
      setJob({ stage, checked: 0, total: files.length });
      if (stage === "pack" || stage === "previous") {
        const next = await readPlayerManifest(files[0]!, ctrl.signal);
        if (!current()) return;
        if (stage === "pack") setPlan(next);
        else if (plan) {
          if (next.versionId === plan.versionId) throw new CheckError("这份清单与当前清单相同。可直接核对，或另选上一次的包。");
          if (!next.mods.length) throw new CheckError("旧清单里没有玩家模组。请直接核对当前清单。");
          setPrevious(next);
        }
      } else if (plan) {
        const checked = await checkPlayerMods(plan, files, ctrl.signal, (count, total) => {
          if (current()) setJob({ stage, checked: count, total });
        }, previous);
        if (current()) {
          // An empty selection can finish in the same React batch. Reset the
          // old filter, page and copied state even if the panel stayed mounted.
          setRevision(value => value + 1);
          setResult(checked);
        }
      }
    } catch (error) {
      if (current()) {
        // Show only messages the verifier marked safe for display.
        setFailure(error instanceof CheckError ? error.message : stage !== "mods"
          ? "无法读取清单。请选择方屿原样导出的客户端包。"
          : "没有完成核对。请检查读取权限，重新选择模组文件。");
      }
    } finally {
      if (current()) {
        active.current = null;
        setJob(undefined);
      }
    }
  }

  return <main className="player-check" aria-labelledby="pc-title"
    onDragOver={event => event.preventDefault()} onDrop={event => event.preventDefault()}>
    <div className="pc-wrap">
      <header className="pc-top">
        <div className="pc-brand"><ConsoleMark /> 方屿 <span>BlockIsle</span></div>
        {offline ? <b className="pc-lock"><IconShield size={16} /> 离线版</b> :
          <a href="./BlockIsle-Check.html" download="BlockIsle-Check.html" className="pc-link">
            <IconDownload size={16} /> 保存离线版
          </a>}
      </header>
      <div className="pc-sheet">
        <div className="pc-intro">
          <div>
            <h1 id="pc-title">核对玩家模组</h1>
            <p>进服前，核对客户端包和已安装的模组。</p>
            {!offline && <p><a className="pc-link" href="./BlockIsle-Mods.html" target="_blank" rel="noopener noreferrer">
              下载缺少的模组 ↗
            </a></p>}
          </div>
          <WorldArt />
        </div>
        {!secure && <p role="alert" className="pc-problem">{offline
          ? "当前浏览器不能校验本地文件。请用新版浏览器打开此文件。"
          : "当前地址无法进行文件校验。请通过受信任的 HTTPS 地址或本机打开，或保存离线版后使用。"}</p>}
        <section aria-labelledby="pc-pack" {...packDrop}>
          <span className="pc-step" aria-hidden="true">1</span>
          <div>
            <h2 id="pc-pack">选择客户端包</h2>
            <p>把服主发来的 <code>.mrpack</code>（最多 4 MiB）或方屿玩家套件 ZIP（最多 8 MiB）拖到这里，套件无需解压。</p>
            {plan && <Versions plan={plan} />}
            <input ref={pack} type="file" accept=".mrpack,.zip" aria-label="选择客户端清单" hidden
              onChange={e => {
                const file = e.currentTarget.files?.[0];
                e.currentTarget.value = "";
                if (file) void run("pack", [file]);
              }} />
            <div className="pc-actions">
              <button type="button" className={plan ? "" : "pc-primary"} disabled={!secure || busy}
                onClick={() => pack.current?.click()}>{plan ? "换一个包" : "选择 .mrpack 或 ZIP"}</button>
              {plan && <button type="button" className="pc-quiet" onClick={reset}>清除本页记录</button>}
            </div>
          </div>
        </section>
        <section aria-labelledby="pc-mods" {...modDrop} className={!plan ? "pc-waiting" : undefined}>
          <span className="pc-step" aria-hidden="true">2</span>
          <div>
            <h2 id="pc-mods">核对已安装的模组</h2>
            {plan && <>
                <details className="pc-previous" ref={compare} {...priorDrop}>
                  <summary>从旧包升级？可选一份旧清单</summary>
                  <div>
                    <p>拖入上次的 .mrpack 或玩家套件 ZIP。核对 JAR 时会标出旧清单中能认出的文件。
                      这一步只作本机提示，发给服主的摘要仍按当前清单生成。</p>
                    <input ref={oldPack} type="file" accept=".mrpack,.zip" aria-label="选择上一份客户端清单" hidden
                      onChange={e => {
                        const file = e.currentTarget.files?.[0];
                        e.currentTarget.value = "";
                        if (file) void run("previous", [file]);
                      }} />
                    <div className="pc-actions">
                      <button type="button" disabled={busy} onClick={() => oldPack.current?.click()}>
                        {previous ? "换一份旧清单" : "选择旧清单"}
                      </button>
                      {previous && <button type="button" className="pc-quiet" disabled={busy} onClick={forgetPrevious}>移除旧清单</button>}
                    </div>
                  </div>
                </details>
                {previous && <p className="pc-baseline" role="status">
                  已选旧清单 <code>{previous.versionId.slice(0, 12)}</code> · Minecraft {previous.dependencies.minecraft} · {previous.mods.length} 个模组
                  {!result && !busy && "。现在选择本机文件进行核对。"}
                </p>}
            </>}
            {!plan ? <p>读取清单后，在启动器里打开游戏实例的 <code>mods</code> 文件夹。</p>
              : !plan.mods.length && !previous ? <p role="status">清单里没有玩家模组，无需选择文件。请确认上面的游戏和加载器版本。</p>
              : <>
                <p>把游戏实例的 <code>mods</code> 文件夹或里面的 JAR 拖到这里。只核对文件夹顶层的 <code>.jar</code>，跳过子文件夹和已停用的文件。漏选也会显示为缺少。</p>
                {canPickFolder && <input ref={folder} hidden type="file" multiple {...{ webkitdirectory: "" }}
                  aria-label="选择本机模组文件夹" onChange={e => {
                    const selection = e.currentTarget.files;
                    if (selection?.length) void run("mods", () => pickedFolder(selection));
                    e.currentTarget.value = "";
                  }} />}
                <input ref={mods} hidden type="file" multiple accept=".jar" aria-label="选择本机模组文件"
                  onChange={e => {
                    const files = Array.from(e.currentTarget.files ?? []);
                    e.currentTarget.value = "";
                    if (files.length) void run("mods", files);
                  }} />
                <div className="pc-actions">
                  {canPickFolder && <button type="button" className="pc-primary" disabled={busy}
                    onClick={() => folder.current?.click()}>选择 mods 文件夹</button>}
                  <button type="button" className={canPickFolder ? "" : "pc-primary"} disabled={busy}
                    onClick={() => mods.current?.click()}>{result ? "重新选择并核对" : "选择 JAR 文件"}</button>
                </div>
                <details ref={empty} className="pc-empty">
                  <summary>文件夹是空的？</summary>
                  <p>如果还没导入，先在兼容启动器里导入客户端包。也可以先查看清单里有哪些模组。</p>
                  <button type="button" disabled={busy} onClick={() => void run("mods", [])}>按空文件夹核对</button>
                </details>
              </>}
          </div>
        </section>
        {job && <div className="pc-progress">
          <p role="status">{job.stage === "previous" ? "正在校验旧清单…" : job.stage === "pack" ? "正在校验清单…" : job.stage === "folder" ? "正在读取文件夹…" : "正在核对 " + job.checked + " / " + job.total + " 份文件"}</p>
          {job.stage === "mods" && <progress max={job.total || 1} value={job.checked} aria-label="核对进度" />}
          <button type="button" onClick={() => stop("已取消核对，没有保留部分结果。")}>取消</button>
        </div>}
        {notice && <p className="pc-note" role="status">{notice}</p>}
        {failure && <p className="pc-problem" role="alert">{failure}</p>}
        {plan && result && <CheckResult key={revision} plan={plan} result={result} heading={outcome} />}
      </div>
      <footer><IconShield size={17} />
        <p>只在本机核对大小和 SHA-512。文件和文件名不会上传，也不会运行或改动模组。结果只反映所选文件与这份清单的差异。</p>
      </footer>
    </div>
  </main>;
}
