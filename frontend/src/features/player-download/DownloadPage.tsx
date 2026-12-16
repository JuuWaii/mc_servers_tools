import { useLayoutEffect, useRef, useState } from "react";
import { ConsoleMark, WorldArt } from "../../components/WorldArt";
import { IconCheck, IconShield } from "../../components/icons";
import { droppedPack, useFileDrop } from "../client-pack/fileDrop";
import { CheckError, readPlayerManifest, type ExpectedMod, type PlayerManifest } from "../client-pack/verify";
import { CheckpointError } from "./checkpoint";
import { DownloadError } from "./engine";
import { openProgress, startBatch, type Run, type Session } from "./session";
import { describe } from "./selection";
import { ChooseMods } from "./ChooseMods";
import { useSourceWait } from "./sourceWait";
import { defaultOptions } from "./NetworkOptions";
import { BatchView } from "./BatchView";
import { MergePanel } from "./MergePanel";
import "./player-download.css";

type Props = { initialManifest?: PlayerManifest; onBatchChange?: (pending: boolean) => void };

export function DownloadPage({ initialManifest, onBatchChange }: Props) {
  const [manifest, setManifest] = useState<PlayerManifest | undefined>(initialManifest);
  const [job, setJob] = useState<Run>();
  const [merging, setMerging] = useState<ExpectedMod[]>();
  // These are local choices. A checkpoint or a different pack cannot opt in.
  const [options, change] = useState(defaultOptions);
  const cooldown = useSourceWait();
  const network = { options, change, cooldown };
  const [restoring, setRestoring] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const picker = useRef<HTMLInputElement>(null);
  const reader = useRef<AbortController | null>(null);
  const batch = useRef<Session | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const secure = typeof globalThis.crypto?.subtle?.digest === "function";

  function clear() {
    reader.current?.abort();
    reader.current = null;
    batch.current?.dispose();
    batch.current = null;
    setError("");
    setBusy(false);
    setRestoring(false);
    setJob(undefined);
    setMerging(undefined);
    setManifest(undefined);
    change(defaultOptions);
    setRevision(current => current + 1);
  }

  useLayoutEffect(() => {
    // Navigation must not leave a pending read, a grant to make more GETs,
    // or a copy of a selected file in a restored browser page.
    const block = (event: DragEvent) => event.preventDefault();
    window.addEventListener("pagehide", clear);
    window.addEventListener("dragover", block);
    window.addEventListener("drop", block);
    return () => {
      reader.current?.abort();
      batch.current?.dispose();
      window.removeEventListener("pagehide", clear);
      window.removeEventListener("dragover", block);
      window.removeEventListener("drop", block);
    };
  }, []);
  useLayoutEffect(() => {
    if (revision || job || merging) title.current?.focus();
  }, [revision, job, merging]);

  useLayoutEffect(() => {
    if (!job && !merging) onBatchChange?.(false);
  }, [onBatchChange, job, merging]);

  async function choose(file: File | null) {
    if (initialManifest || reader.current || !secure || batch.current || merging) return;
    if (!file) { setError("请一次选择一份方屿客户端包或玩家套件。"); return; }
    const current = new AbortController();
    reader.current = current;
    setBusy(true);
    setError("");
    try {
      const data = await readPlayerManifest(file, current.signal);
      if (reader.current === current) {
        setManifest(data);
        change(defaultOptions);
        setRevision(v => v + 1);
      }
    } catch (e) {
      if (!current.signal.aborted) setError(e instanceof CheckError ? e.message : "无法读取文件，请重新选择。");
    } finally {
      if (reader.current === current) { reader.current = null; setBusy(false); }
    }
  }

  async function restore(file: File) {
    if (!manifest || !secure || reader.current || batch.current) return;
    const current = reader.current = new AbortController();
    setRestoring(true);
    setBusy(true);
    setError("");
    try {
      const next = await openProgress(file, manifest, current.signal);
      if (reader.current !== current) { next.batch.dispose(); return; }
      batch.current = next.batch;
      setJob(next);
    } catch (e) {
      if (!current.signal.aborted) setError(e instanceof DownloadError || e instanceof CheckpointError ? e.message
        : "进度文件与这份清单不符或没有通过校验。请重新选择同一版清单和完整的 .biresume 文件。");
    } finally {
      if (reader.current === current) {
        reader.current = null;
        setRestoring(false);
        setBusy(false);
      }
    }
  }

  // Each batch starts from a real click. React rerenders, Strict Mode and
  // selection changes cannot start downloads. The next batch is opt-in.
  function start(groups: ExpectedMod[][], index = 0, jars?: readonly File[], assembly?: Run["assembly"]) {
    // Only this group's candidates go back through the bounded local JAR
    // reader. It verifies length and digest again before accepting a copy.
    const localFiles = assembly ? groups[index]?.flatMap(({ project }) => {
      const file = assembly.get(project);
      return file ? [file] : [];
    }) : jars;
    if ((localFiles === undefined && cooldown.waiting) || reader.current || !manifest || !groups[index]?.length || (batch.current && (!index || job?.index !== index - 1))) return;
    try {
      const next = startBatch(groups[index]!, options, localFiles);
      batch.current?.dispose();
      batch.current = next;
      setError("");
      setJob({ batch: next, index, groups, assembly });
    } catch (e) {
      setError(e instanceof DownloadError ? e.message : "无法读取选中的模组。");
    }
  }

  function merge(selection: ExpectedMod[]) {
    if (reader.current || !secure || busy || merging || !selection.length) return;
    setError("");
    setMerging(selection);
  }

  const drop = useFileDrop(!initialManifest && secure && !busy && !job && !merging, source => void choose(droppedPack(source)));
  const select = () => picker.current?.click();
  return <main className="pd" aria-labelledby="pd-title">
    <div className="pd-frame">
      <header className="pd-top">
        <span><ConsoleMark />方屿 BlockIsle</span>
        <span><IconShield size={16} /> 玩家工具 · 无需登录</span>
      </header>
      <div className="pd-sheet">
        <div className="pd-intro">
          <div>
            <h1 id="pd-title" ref={title} tabIndex={-1}>{merging ? "合并模组 ZIP" : job ? "下载与校验" : "下载玩家模组"}</h1>
            <p>{manifest ? describe(manifest) : "用服主发来的客户端包，下载适合这台服务器的模组。"}</p>
          </div>
          {manifest ? <div className="pd-actions">
            <small className="pd-code"><IconCheck size={16} /> {manifest.versionId.slice(0, 12)}</small>
            {!job && !merging && !initialManifest && <button type="button" className="pd-quiet" onClick={clear}>清除</button>}
          </div> : <WorldArt />}
        </div>
        {!secure && <p role="alert">当前浏览器无法校验文件。请使用受信任的 HTTPS 地址、本机地址或在新版浏览器打开下载的工具。</p>}
        {error && <p role="alert">{error}{manifest && !job && " 原先的清单已保留。"}</p>}
        {!initialManifest && <input ref={picker} type="file" hidden disabled={!secure || !!job || !!merging || busy} aria-label="选择方屿清单" accept=".mrpack,.zip"
          onChange={event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) void choose(file);
          }} />}
        {!manifest ? <section className="pd-drop" {...drop}>
          <h2>拖入客户端包或玩家套件</h2>
          <p>先选服主发来的 .mrpack 或玩家套件 ZIP，无需解压。</p>
          <button type="button" className="pd-primary" disabled={!secure || busy} onClick={select}>
            {busy ? "正在读取…" : "选择 .mrpack 或 ZIP"}
          </button>
          <small>清单只在本机读取，确认下载后才会联网。已有模组 ZIP 或 .biresume？打开清单后，点「复用模组 ZIP」或「打开下载进度」。</small>
        </section> : !manifest.mods.length ? <section className="pd-drop">
          <h2>这个客户端包没有玩家模组</h2>
          <p>请在启动器里核对游戏和加载器版本。插件通常只需要装在服务端。</p>
          {!initialManifest && <button type="button" onClick={select} disabled={busy}>换一个包</button>}
        </section> : <>
          {merging && <MergePanel targets={merging} fromBatch={!!job} version={manifest.versionId} onBatchChange={onBatchChange}
            back={() => setMerging(undefined)} />}
          <div hidden={!!job || !!merging}>
            <ChooseMods key={revision} merge={merge} network={job || merging ? undefined : network} manifest={manifest} busy={busy || !!job || !!merging} select={initialManifest ? undefined : select}
              restoring={restoring} restore={file => void restore(file)} cancelRead={() => reader.current?.abort()} start={(groups, jars, assembly) => start(groups, 0, jars, assembly)} />
          </div>
          {job && <div hidden={!!merging} className="pd-run">
            <BatchView key={job.index} network={network} run={job} onMerge={() => merge(job.groups.flat())} onBatchChange={merging ? undefined : onBatchChange} version={manifest.versionId} onBack={() => {
            job.batch.dispose();
            batch.current = null;
            setError("");
            setJob(undefined);
          }} onNext={jars => start(job.groups, job.index + 1, jars, job.assembly)} /></div>}
        </>}
      </div>
      <footer>
        <p>文件由 Modrinth 提供。仅下载你信任且有权使用的模组，供自己游玩。</p>
        <p>本工具不会运行 JAR、修改游戏目录或下载 Minecraft 本体。</p>
      </footer>
    </div>
  </main>;
}
