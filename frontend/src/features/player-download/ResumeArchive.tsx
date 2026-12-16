import { useLayoutEffect, useRef, useState } from "react";
import { IconArchive, IconCheck } from "../../components/icons";
import { CheckError, type ExpectedMod } from "../client-pack/verify";
import { MAX_BATCH_BYTES, MAX_JOINED_BYTES, MAX_LOCAL_ARCHIVES } from "./engine";
import { matchArchives } from "./matchArchives";
import { canPickMerge } from "./mergeSave";
import { size } from "./selection";
import type { SessionView } from "./session";

export type ContinueArchive = (output: "file" | "browser", copies: ReadonlyMap<string, File>) => void;
type Props = {
  groups: ExpectedMod[][];
  index: number;
  current: SessionView;
  waiting: boolean;
  begin: ContinueArchive;
};

const bytes = (mods: ExpectedMod[]) => mods.reduce((sum, mod) => sum + mod.size, 0);

// A restored file authorizes no GETs. Make the full selection, especially
// later and optional projects, visible before the separate continuous action.
export function ResumeArchive({ groups, index, current, waiting, begin }: Props) {
  const picker = useRef<HTMLInputElement>(null);
  const active = useRef<AbortController | null>(null);
  const [checking, setChecking] = useState("");
  const [problem, setProblem] = useState("");
  const [copies, setCopies] = useState<ReadonlyMap<string, File>>(new Map());
  const [direct, setDirect] = useState(false);
  useLayoutEffect(() => () => active.current?.abort(), []);
  const all = groups.flat();
  const total = bytes(all);
  if (groups.length < 2 || total > MAX_JOINED_BYTES) return null;

  const prior = groups.slice(0, index).flat();
  const later = groups.slice(index + 1).flat();
  const pending = current.items.filter(row => row.status !== "verified");
  const remaining = current.totalBytes - current.receivedBytes + bytes(later);
  const remote = pending.length + later.length;
  const requiredFile = total > MAX_BATCH_BYTES;
  const canDirect = canPickMerge();
  const output = requiredFile || (canDirect && direct) ? "file" : "browser";
  const ready = copies.size === prior.length && !checking && !(waiting && remote);
  const received = new Map(current.items.map(row => [row.mod.project, row.bytes]));
  const sources = groups.flatMap((group, i) => group.map(mod => {
    const have = received.get(mod.project) ?? 0;
    const source = i < index ? "本机 ZIP" : have === mod.size ? "进度文件" : have ? "续传" : "下载";
    return { mod, source, batch: i + 1, online: i >= index && have < mod.size };
  })).sort((a, b) => Number(b.online) - Number(a.online));

  async function inspect(files: FileList) {
    if (active.current || !files.length) return;
    if (files.length > MAX_LOCAL_ARCHIVES) {
      setProblem("请同时选择 1 至 8 份方屿模组 ZIP。");
      return;
    }
    const task = active.current = new AbortController();
    setProblem("");
    setChecking("读取前几批模组…");
    try {
      const result = await matchArchives(prior, Array.from(files), task.signal, (step, i, n) => {
        if (!task.signal.aborted) setChecking((step === "directory" ? "读取 ZIP 目录 " : "核对已保存的模组 ") + i + " / " + n);
      });
      if (task.signal.aborted) return;
      if (result.copies.size !== prior.length) {
        const missing = prior.filter(mod => !result.copies.has(mod.project));
        setProblem("还缺 " + missing.length + " 个，包括 " + missing[0]!.title + "。请一次选齐此前各批的 ZIP。");
        return;
      }
      setCopies(result.copies);
    } catch (error) {
      if (!task.signal.aborted) setProblem(error instanceof CheckError ? error.message : "无法读取模组 ZIP，请重新选择。");
    } finally {
      if (task === active.current) { active.current = null; setChecking(""); }
    }
  }

  return <details className="pd-progress-help pd-rejoin">
    <summary>续传到一个 ZIP（共 {groups.length} 批）</summary>
    <div className="pd-rejoin-body">
      <div>
        <strong>{all.length} 个模组 · {size(total)}</strong>
        <p>第 {index + 1} 批已读取 {size(current.receivedBytes)}。
          {remote ? <>还需联网获取 {remote} 个文件，约 {size(remaining)}。不支持续传的文件可能重下。</>
            : "所有数据都能在本机核对，无需联网。"}</p>
      </div>
      {requiredFile && !canDirect ? <p>总计超过 128 MiB。请继续逐批保存，或在支持选择保存位置的浏览器里直接打开本机的 BlockIsle-Mods.html。</p> : <>
        {prior.length > 0 && <div className="pd-rejoin-prior">
          <p>{copies.size ? <>已找到此前的 {prior.length} 个模组，组包时会再次核对。</>
            : <>请选中前 {index} 批的 ZIP，最多 8 份。找到全部 {prior.length} 个模组后才能合并。</>}</p>
          <input ref={picker} type="file" hidden multiple accept=".zip" aria-label="选择此前各批的 ZIP" disabled={!!checking}
            onChange={event => {
              const files = event.currentTarget.files;
              if (files) void inspect(files);
              event.currentTarget.value = "";
            }} />
          {checking ? <div className="pd-actions"><span role="status">{checking}</span>
            <button type="button" onClick={() => active.current?.abort()}>取消读取 ZIP</button></div>
            : <div className="pd-actions">
              <button type="button" onClick={() => picker.current?.click()}><IconArchive size={16} />
                {copies.size ? "重新选择此前的 ZIP" : "选择此前的 ZIP"}</button>
              {copies.size > 0 && <span role="status" className="pd-saved"><IconCheck size={15} /> 已匹配前 {index} 批</span>}
            </div>}
          {problem && <p role="alert">{problem}{copies.size > 0 && "仍使用上次核对过的文件。"}</p>}
        </div>}
        <details>
          <summary>查看全部文件和下载范围</summary>
          <ul className="pd-rejoin-list" tabIndex={0} aria-label="按来源查看本次合并的文件">
            {sources.map(({ mod, source, batch, online }) =>
              <li key={mod.project}><span className={online ? "pd-good" : undefined}>{source}</span>
                <span>{mod.title}{mod.client === "optional" && "（可选）"}</span>
                <small>第 {batch} 批</small>
              </li>)}
          </ul>
        </details>
        {!requiredFile && canDirect && <label><input type="checkbox" checked={direct}
          onChange={event => setDirect(event.currentTarget.checked)} /> 自选保存位置</label>}
        <div className="pd-actions">
          <button type="button" disabled={!ready} onClick={() => begin(output, copies)}>
            {remote ? "续传并合并为 ZIP" : "离线合并为 ZIP"}
          </button>
          {waiting && remote > 0 ? <span>请等限流结束再继续。</span>
            : <span>{output === "file" ? "请选择一个新文件。" : "完成后再保存 ZIP。"}</span>}
        </div>
      </>}
    </div>
  </details>;
}
