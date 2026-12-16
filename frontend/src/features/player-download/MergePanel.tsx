import { useLayoutEffect, useRef, useState } from "react";
import { IconArchive, IconCheck, IconDownload } from "../../components/icons";
import { useFileDrop } from "../client-pack/fileDrop";
import type { ExpectedMod } from "../client-pack/verify";
import { DownloadError, MAX_BATCH_BYTES } from "./engine";
import { prepareMerge, type MergePlan } from "./merge";
import { canPickMerge, saveMerge } from "./mergeSave";
import { size } from "./selection";

interface Props {
  targets: readonly ExpectedMod[];
  version: string;
  back: () => void;
  fromBatch: boolean;
  onBatchChange?: (pending: boolean) => void;
}

type Phase = "reading" | "saving" | "cancelling" | "closing";
type Result = "saved" | "browser" | "cancelled";

export function MergePanel({ targets, version, back, fromBatch, onBatchChange }: Props) {
  const [plan, setPlan] = useState<MergePlan>();
  const [phase, setPhase] = useState<Phase>();
  const [done, setDone] = useState(0);
  const [problem, setProblem] = useState("");
  const [result, setResult] = useState<Result>();
  const input = useRef<HTMLInputElement>(null);
  const operation = useRef<AbortController | null>(null);
  const bytes = targets.reduce((sum, mod) => sum + mod.size, 0);
  const portable = bytes <= MAX_BATCH_BYTES;
  const direct = canPickMerge();
  const busy = !!phase;
  const missing = plan?.missing.length ?? 0;

  useLayoutEffect(() => () => {
    operation.current?.abort();
    operation.current = null;
  }, []);
  useLayoutEffect(() => { onBatchChange?.(busy); }, [busy, onBatchChange]);

  async function run(mode: "reading" | "saving", task: (signal: AbortSignal) => Promise<void>) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setPhase(mode);
    setDone(0);
    setResult(undefined);
    setProblem("");
    try {
      await task(controller.signal);
    } catch (error) {
      if (operation.current !== controller) return;
      if (controller.signal.aborted) setResult("cancelled");
      else setProblem(error instanceof DownloadError ? error.message : "合并未完成，请重新选择本机文件。");
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        setPhase(undefined);
      }
    }
  }

  function inspect(files: File[]) {
    if (!files.length) return;
    void run("reading", async signal => {
      setPlan(undefined);
      const next = await prepareMerge(targets, files, signal);
      if (!signal.aborted) setPlan(next);
    });
  }

  function save(browser: boolean) {
    if (!plan || missing) return;
    void run("saving", async signal => {
      const state = await saveMerge(plan, version, {
        browser, signal, report: n => setDone(n), committing: () => setPhase("closing"),
      });
      if (operation.current?.signal === signal) setResult(state);
    });
  }

  const drop = useFileDrop(!busy, data => inspect(Array.from(data.files)));
  return <section className="pd-merge" aria-label="按清单合并">
    <div className="pd-split">
      <div>
        <h2>已勾选 {targets.length} 个模组 · {size(bytes)}</h2>
        <p>把分批保存的文件放进一个 ZIP。合并时逐个校验，只保留勾选的版本。全程在本机完成。</p>
      </div>
      <button type="button" disabled={busy} onClick={back}>{fromBatch ? "返回最后一批" : "返回选择"}</button>
    </div>
    <div className="pd-drop" {...drop}>
      <IconArchive size={30} />
      <h2>拖入各批模组 ZIP</h2>
      <p>同时选择 2 至 8 份，每份最多 128 MiB。请保留原压缩包，无需解压。</p>
      <input hidden ref={input} type="file" multiple accept=".zip" aria-label="选择要合并的模组 ZIP"
        disabled={busy} onChange={event => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          inspect(files);
        }} />
      <button type="button" className={plan ? undefined : "pd-primary"} disabled={busy} onClick={() => input.current?.click()}>
        {plan ? "重新选择各批 ZIP" : "选择各批 ZIP"}
      </button>
    </div>
    {plan && <section className="pd-merge-review" aria-label="目录核对结果">
      <div className="pd-split">
        <h2>{plan.archives} 份 ZIP · 找到 {plan.selected - missing} / {plan.selected} 个模组</h2>
        {!missing && !problem && <span className="pd-code"><IconCheck size={16} /> 目录信息相符</span>}
      </div>
      {(plan.skipped > 0 || plan.duplicates > 0) &&
        <p>{plan.skipped > 0 && `将跳过 ${plan.skipped} 个未选中或版本、大小不符的文件。`}
          {plan.duplicates > 0 && `同一模组的 ${plan.duplicates} 份重复副本不会另存。`}</p>}
      {missing > 0 ? <div role="status">
        <p className="pd-warning">还缺 {missing} 个。请重新选齐各批 ZIP，或返回调整勾选。</p>
        <ul>{plan.missing.slice(0, 5).map(mod => <li key={mod.project}>{mod.title} · {size(mod.size)}</li>)}</ul>
        {missing > 5 && <details><summary>还有 {missing - 5} 个</summary>
          <ul>{plan.missing.slice(5).map(mod => <li key={mod.project}>{mod.title} · {size(mod.size)}</li>)}</ul>
        </details>}
      </div> : <>
        <p>保存前将按清单核对每个文件的 SHA-512。{direct && "请选择新文件名，取消后可能留下空文件。"}</p>
        {!busy && (direct || portable) && <div className="pd-actions">
          <button type="button" className="pd-primary" onClick={() => save(!direct)}>
            <IconDownload size={17} />{direct ? "选择位置并合并" : "合并并下载 ZIP"}
          </button>
          {portable && direct && <button type="button" onClick={() => save(true)}>改用浏览器下载</button>}
        </div>}
      </>}
    </section>}
    {!portable && !direct && <p className="pd-warning">总计超过 128 MiB。请把 BlockIsle-Mods.html 保存到本机，用支持选择保存位置的浏览器打开，或返回减少勾选。</p>}
    {busy && <div className="pd-batch">
      <div className="pd-split">
        <span role="status">{phase === "reading" ? "正在读取目录…" : phase === "closing" ? "正在完成保存…" :
          phase === "cancelling" ? "正在取消…" : "正在核对并合并 · " + done + " / " + targets.length}</span>
        {phase !== "closing" && <button type="button" disabled={phase === "cancelling"} onClick={() => {
          setPhase("cancelling");
          operation.current?.abort();
        }}>取消合并</button>}
      </div>
      {phase === "saving" && <progress aria-label="已核对模组" value={done} max={targets.length} />}
    </div>}
    {problem && <p role="alert">{problem}</p>}
    {result === "cancelled" && <p role="status">已取消，原来的模组 ZIP 仍可使用。</p>}
    {(result === "saved" || result === "browser") && <div className="pd-saved" role="status">
      {result === "saved" ? "已保存合并文件。" : "已请求浏览器保存合并文件，请在下载列表确认。"}
      全部 {targets.length} 个模组已通过校验。先备份游戏实例，再解压并检查 <code>mods</code> 中的重复版本。
    </div>}
  </section>;
}
