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
import { createSequence, type Sequence } from "./sequence";
import { SequencePanel } from "./SequencePanel";
import { MergePanel } from "./MergePanel";
import "./player-download.css";

type Props = { initialManifest?: PlayerManifest; onBatchChange?: (pending: boolean) => void };

export function DownloadPage({ initialManifest, onBatchChange }: Props) {
  const [manifest, setManifest] = useState<PlayerManifest | undefined>(initialManifest);
  const [sequence, setSequence] = useState<Sequence>();
  const running = useRef<Sequence | null>(null);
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

  function endSequence() {
    running.current?.dispose();
    running.current = null;
    setSequence(undefined);
  }

  function clear() {
    endSequence();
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
      running.current?.dispose();
      batch.current?.dispose();
      window.removeEventListener("pagehide", clear);
      window.removeEventListener("dragover", block);
      window.removeEventListener("drop", block);
    };
  }, []);
  useLayoutEffect(() => {
    if (revision || job || merging || sequence) title.current?.focus();
  }, [revision, job, merging, sequence]);

  useLayoutEffect(() => {
    if (!job && !merging && !sequence) onBatchChange?.(false);
  }, [onBatchChange, job, merging, sequence]);

  async function choose(file: File | null) {
    if (initialManifest || running.current || reader.current || !secure || batch.current || merging) return;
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
    if (!manifest || !secure || running.current || reader.current || batch.current || merging) return;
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

  // Only a continuous action authorizes subsequent batches. Keep the file-picker
  // gesture synchronous and independent of React's effect replay.
  function continuous(groups: ExpectedMod[][], output: "file" | "browser", copies?: Run["assembly"], from?: Run) {
    if (!manifest || !secure || reader.current || running.current || merging || busy) return;
    if (from ? (from.batch !== batch.current || !from.continuation || from.continuation.initial !== from.batch.get()) : batch.current) return;
    try {
      const next = createSequence(groups, manifest.versionId, output, options, copies, from?.continuation?.reference);
      if (cooldown.waiting && next.networkBytes > 0) return;
      if (from) {
        from.batch.dispose();
        batch.current = null;
        setJob(undefined);
      }
      running.current = next;
      setError("");
      setSequence(next);
      void next.start();
    } catch (e) {
      setError(e instanceof DownloadError ? e.message : "无法开始连续下载，请选择逐批保存。");
    }
  }

  // The ordinary flow still requires an explicit click for each batch.
  function start(groups: ExpectedMod[][], index = 0, jars?: readonly File[], assembly?: Run["assembly"]) {
    // Only this group's candidates go back through the bounded local JAR
    // reader. It verifies length and digest again before accepting a copy.
    const localFiles = assembly ? groups[index]?.flatMap(({ project }) => {
      const file = assembly.get(project);
      return file ? [file] : [];
    }) : jars;
    if (running.current || merging || (localFiles === undefined && cooldown.waiting) || reader.current || !manifest || !groups[index]?.length || (batch.current && (!index || job?.index !== index - 1))) return;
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
    if (reader.current || running.current || !secure || busy || merging || !selection.length) return;
    setError("");
    setMerging(selection);
  }

  const drop = useFileDrop(!initialManifest && secure && !busy && !job && !merging && !sequence, source => void choose(droppedPack(source)));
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
            <h1 id="pd-title" ref={title} tabIndex={-1}>{sequence ? (sequence.localPlanned ? "连续组包" : "连续下载") : merging ? "合并模组 ZIP" : job ? "下载与校验" : "下载玩家模组"}</h1>
            <p>{manifest ? describe(manifest) : "用服主发来的客户端包，下载适合这台服务器的模组。"}</p>
          </div>
          {manifest ? <div className="pd-actions">
            <small className="pd-code"><IconCheck size={16} /> {manifest.versionId.slice(0, 12)}</small>
            {!job && !sequence && !merging && !initialManifest && <button type="button" className="pd-quiet" onClick={clear}>清除</button>}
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
          {sequence && <SequencePanel sequence={sequence} network={network} back={endSequence} onBatchChange={onBatchChange} />}
          <div hidden={!!job || !!merging || !!sequence}>
            <ChooseMods key={revision} merge={merge} continuous={continuous} network={job || merging || sequence ? undefined : network}
              manifest={manifest} busy={busy || !!job || !!merging || !!sequence} select={initialManifest ? undefined : select}
              restoring={restoring} restore={file => void restore(file)} cancelRead={() => reader.current?.abort()} start={(groups, jars, assembly) => start(groups, 0, jars, assembly)} />
          </div>
          {job && <div hidden={!!merging} className="pd-run">
            <BatchView key={job.index} network={network} run={job}
            onContinue={(output, copies) => continuous(job.groups, output, copies, job)}
            onMerge={() => merge(job.groups.flat())} onBatchChange={merging ? undefined : onBatchChange} version={manifest.versionId} onBack={() => {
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
