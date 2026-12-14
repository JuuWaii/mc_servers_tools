import { useLayoutEffect, useRef, useState } from "react";
import { checkPlayerMods, CheckError, type ExpectedMod, type PlayerCheck, type PlayerManifest } from "../client-pack/verify";

// Version links never come from a selected JAR, filename, search term or URL.
// Keep them as text so even the browser's speculative prefetch cannot contact the host.
function versionPage(mod: ExpectedMod) {
  return "https://modrinth.com/mod/" + mod.project + "/version/" + mod.version;
}

function sizeOf(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 ** 2) return Math.ceil(bytes / 1024) + " KiB";
  return (bytes / 1024 ** 2).toLocaleString("zh-CN", { maximumFractionDigits: 1 }) + " MiB";
}

type Check = { good: string[]; unknown: number; unreadable: number; duplicate: number };

export function MissingMods({ result, plan }: { result: PlayerCheck; plan: PlayerManifest }) {
  const required = result.matches.filter(({ mod, files }) => mod.client === "required" && !files.length).map(m => m.mod);
  const optional = result.matches.filter(({ mod, files }) => mod.client === "optional" && !files.length).map(m => m.mod);
  const [all, includeOptional] = useState(!required.length);
  const [copied, setCopied] = useState("");
  const [report, setReport] = useState<Check>();
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const active = useRef<AbortController | null>(null);
  const revision = useRef(0);
  useLayoutEffect(() => () => {
    revision.current++;
    active.current?.abort();
    active.current = null;
  }, []);
  if (result.unreadable.length || !(required.length + optional.length)) return null;

  const targets = all ? required.concat(optional) : required;
  const lines = targets.map(versionPage).join("\n");
  const bytes = targets.reduce((sum, mod) => sum + mod.size, 0);

  async function copy() {
    const target = area.current;
    const generation = ++revision.current;
    if (!target) return;
    try {
      await navigator.clipboard.writeText(lines);
      if (generation === revision.current) setCopied("已复制 " + targets.length + " 个 Modrinth 版本页地址。");
    } catch {
      if (generation !== revision.current) return;
      target.focus();
      target.select();
      setCopied("请手动复制选中的版本页地址。");
    }
  }

  function cancel() {
    active.current?.abort();
    active.current = null;
    setProgress("");
  }

  async function verify(files: File[]) {
    if (!files.length || active.current) return;
    const ctrl = new AbortController();
    active.current = ctrl;
    setReport(undefined);
    setError("");
    setProgress("正在核对补充文件");
    try {
      const checked = await checkPlayerMods({ ...plan, mods: targets }, files, ctrl.signal, (at, total) => {
        if (!ctrl.signal.aborted) setProgress("核对补充文件 " + at + " / " + total);
      });
      if (ctrl.signal.aborted) return;
      setReport({
        good: checked.matches.filter(row => row.files.length).map(row => row.mod.version),
        unknown: checked.extras.length,
        duplicate: checked.matches.reduce((n, row) => n + Math.max(0, row.files.length - 1), 0),
        unreadable: checked.unreadable.length,
      });
    } catch (cause) {
      if (!ctrl.signal.aborted) setError(cause instanceof CheckError ? cause.message : "无法核对补充文件，请重新选择。");
    } finally {
      if (active.current === ctrl) { active.current = null; setProgress(""); }
    }
  }

  const remaining = report && targets.filter(mod => !report.good.includes(mod.version));
  return <details className="pc-missing pc-share">
    <summary>补齐模组 · 必需 {required.length} 个{optional.length > 0 && " · 可选 " + optional.length + " 个"}</summary>
    <p>先确认没有漏选。要单独补文件，可复制地址，在浏览器打开 Modrinth 版本页。请核对作者、版本与加载器，再下载对应的 JAR。</p>
    {required.length > 0 && optional.length > 0 && <label>
      <input type="checkbox" disabled={!!progress} checked={all} onChange={e => {
        revision.current++;
        includeOptional(e.target.checked); setCopied(""); setReport(undefined); setError("");
      }} /> 加上未匹配的可选模组
    </label>}
    <p>本次清单共 {targets.length} 个，合计 {sizeOf(bytes)}。下方搜索和筛选不影响这份清单。</p>
    <textarea aria-label="Modrinth 版本页地址" ref={area} readOnly rows={Math.min(6, targets.length + 1)} value={lines} />
    <div className="pc-actions">
      <button type="button" onClick={() => void copy()}>复制版本页地址</button>
      <button type="button" disabled={!!progress} onClick={() => input.current?.click()}>核对补充文件</button>
      <input type="file" multiple hidden accept=".jar" aria-label="选择刚下载的 JAR" ref={input}
        onChange={event => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          void verify(files);
        }} />
      {progress && <button type="button" onClick={cancel}>中止核对补充文件</button>}
    </div>
    <div role="status">
      {copied && <p>{copied}</p>}
      {progress && <p>{progress}</p>}
      {error && <p className="pc-error">{error}</p>}
      {report && remaining && <>
        <p><b>补充文件匹配 {report.good.length} / {targets.length}</b>
          {report.unknown > 0 && " · 不在本次清单 " + report.unknown}
          {report.duplicate > 0 && " · 重复 " + report.duplicate}
          {report.unreadable > 0 && " · 无法读取 " + report.unreadable}</p>
        {!!remaining.length && <p>还需核对的版本编号　{remaining.slice(0, 8).map(mod => mod.version).join("、")}
          {remaining.length > 8 && " 等 " + remaining.length + " 个"}</p>}
        <p>这里仅核对本次选择。请关闭游戏，备份旧文件，确认无误后自行放入 mods 文件夹，再重新核对整个文件夹。</p>
      </>}
    </div>
  </details>;
}
