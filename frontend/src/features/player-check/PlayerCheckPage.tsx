import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ConsoleMark, WorldArt } from "../../components/WorldArt";
import { IconCheck, IconDownload, IconShield } from "../../components/icons";
import { CheckError, checkPlayerMods, readPlayerManifest, type PlayerCheck, type PlayerManifest } from "../client-pack/verify";
import { CheckResult } from "./CheckResult";
import "./player-check.css";

type Job = { stage: "pack" | "mods"; checked: number; total: number };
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
  const [revision, setRevision] = useState(0);
  const [job, setJob] = useState<Job>();
  const [failure, setFailure] = useState("");
  const [notice, setNotice] = useState("");
  const active = useRef<AbortController | null>(null);
  const pack = useRef<HTMLInputElement>(null);
  const mods = useRef<HTMLInputElement>(null);
  const outcome = useRef<HTMLHeadingElement>(null);
  const empty = useRef<HTMLDetailsElement>(null);
  const secure = typeof globalThis.crypto?.subtle?.digest === "function";
  const busy = !!job;

  function stop(message = "") {
    const operation = active.current;
    active.current = null;
    operation?.abort();
    setJob(undefined);
    setNotice(message);
    setFailure("");
  }

  function reset() {
    stop();
    setPlan(undefined);
    setResult(undefined);
    if (pack.current) pack.current.value = "";
    if (mods.current) mods.current.value = "";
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

  useEffect(() => {
    if (result) outcome.current?.focus();
  }, [result]);

  async function run(stage: Job["stage"], files: File[]) {
    if (active.current || !secure) return;
    const ctrl = new AbortController();
    const current = () => active.current === ctrl;
    active.current = ctrl;
    setFailure("");
    setNotice("");
    setResult(undefined);
    setJob({ stage, checked: 0, total: files.length });
    if (empty.current) empty.current.open = false;
    try {
      if (stage === "pack") {
        setPlan(undefined);
        const next = await readPlayerManifest(files[0]!, ctrl.signal);
        if (current()) setPlan(next);
      } else if (plan) {
        const checked = await checkPlayerMods(plan, files, ctrl.signal, (count, total) => {
          if (current()) setJob({ stage, checked: count, total });
        });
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
        setFailure(error instanceof CheckError ? error.message : stage === "pack"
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

  return <main className="player-check" aria-labelledby="pc-title">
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
          </div>
          <WorldArt />
        </div>
        {!secure && <p role="alert" className="pc-problem">{offline
          ? "当前浏览器不能校验本地文件。请用新版浏览器打开此文件。"
          : "当前地址无法进行文件校验。请通过受信任的 HTTPS 地址或本机打开，或保存离线版后使用。"}</p>}
        <section aria-labelledby="pc-pack">
          <span className="pc-step" aria-hidden="true">1</span>
          <div>
            <h2 id="pc-pack">选择客户端包</h2>
            <p>使用方屿导出的 <code>.mrpack</code> 原文件，最大 4 MiB。只选择来自可信服主的包。</p>
            {plan && <Versions plan={plan} />}
            <input ref={pack} type="file" accept=".mrpack" aria-label="选择客户端清单" hidden
              onChange={e => {
                const file = e.currentTarget.files?.[0];
                e.currentTarget.value = "";
                if (file) void run("pack", [file]);
              }} />
            <div className="pc-actions">
              <button type="button" className={plan ? "" : "pc-primary"} disabled={!secure || busy}
                onClick={() => pack.current?.click()}>{plan ? "换一个包" : "选择 .mrpack"}</button>
              {plan && <button type="button" className="pc-quiet" onClick={reset}>清除本页记录</button>}
            </div>
          </div>
        </section>
        <section aria-labelledby="pc-mods" className={!plan ? "pc-waiting" : undefined}>
          <span className="pc-step" aria-hidden="true">2</span>
          <div>
            <h2 id="pc-mods">核对已安装的模组</h2>
            {!plan ? <p>读取清单后，在启动器里打开游戏实例的 <code>mods</code> 文件夹。</p>
              : !plan.mods.length ? <p role="status">清单里没有玩家模组，无需选择文件。请确认上面的游戏和加载器版本。</p>
              : <>
                <p>在启动器里打开游戏实例的 <code>mods</code> 文件夹，选中里面所有启用的 <code>.jar</code> 文件。漏选的文件也会显示为缺少。</p>
                <input ref={mods} hidden type="file" multiple accept=".jar" aria-label="选择本机模组文件"
                  onChange={e => {
                    const files = Array.from(e.currentTarget.files ?? []);
                    e.currentTarget.value = "";
                    if (files.length) void run("mods", files);
                  }} />
                <div className="pc-actions">
                  <button type="button" className="pc-primary" disabled={busy}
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
          <p role="status">{job.stage === "pack" ? "正在校验清单…" : "正在核对 " + job.checked + " / " + job.total + " 份文件"}</p>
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
