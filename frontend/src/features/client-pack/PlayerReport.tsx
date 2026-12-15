import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ClientPlan } from "../../api/client-pack";
import { readPlayerFeedback, type PlayerFeedback } from "./playerFeedback";
import "./player-report.css";

const maxText = 32768;
const invalid = "无法核对这份摘要。请让玩家在「向服主反馈」里重新复制全文或保存 TXT，别加聊天记录。";
type Matched = Exclude<PlayerFeedback, { kind: "different" }>;

function replyTo(result: PlayerFeedback) {
  if (result.kind === "different") {
    return "你核对的客户端包和我这里的清单不同。请先确认服务器，使用我最新发的客户端包重新核对，先别改旧实例。";
  }
  const { unreadable, missing, duplicates, extras, optionalMissing } = result;
  const steps: string[] = [];
  if (result.kind === "prefix") steps.push("旧摘要只列出了清单号开头，请先确认用的是我最后发的客户端包。");
  if (unreadable) steps.push("有 " + unreadable + " 个文件无法读取。请先确认下载完成，再重新选择整个 mods 文件夹核对。");
  if (missing.length) {
    steps.push("有 " + missing.length + " 个必需模组未匹配。请先确认没有漏选，再用 BlockIsle-Mods.html 打开客户端包，选择当前 mods 目录，只下载缺少的模组。");
  }
  if (duplicates.length) steps.push("有 " + duplicates.length + " 个模组内容重复。请到核对工具里看「重复副本」，同一份内容只需加载一次。");
  if (extras) steps.push("有 " + extras + " 个文件在清单外，可能是你自己的客户端模组，请先保留。");
  if (optionalMissing) steps.push("未匹配的 " + optionalMissing + " 个可选模组可以按需安装。");
  if (!unreadable && !missing.length && !duplicates.length) {
    steps.push("摘要里没有缺少的必需模组。若仍无法加入，请核对游戏与加载器版本，并告诉我游戏里的报错，记得遮住账号和地址。");
  } else if (missing.length || duplicates.length) {
    steps.push("改动前请退出游戏并备份实例。确认文件无误后再核对整个 mods 文件夹。");
  }
  return steps.join("\n");
}

function Diagnosis({ result, reset }: { result: PlayerFeedback; reset: () => void }) {
  const outcome = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { outcome.current?.focus({ preventScroll: true }); }, []);
  const [notice, setNotice] = useState("");
  const reply = useRef<HTMLTextAreaElement>(null);
  const suggestion = replyTo(result);
  async function copy() {
    const field = reply.current;
    if (!field) return;
    try {
      await navigator.clipboard.writeText(suggestion);
      if (reply.current === field) setNotice("已复制建议。");
    } catch {
      if (reply.current !== field) return;
      field.focus();
      field.select();
      setNotice("已选中建议，请手动复制。");
    }
  }

  return <div ref={outcome} className="player-report__result" tabIndex={-1} role="region" aria-label="玩家反馈结果">
    {result.kind === "different" ? <div role="status">
      <strong>清单号或游戏版本不同</strong>
      <p>先核对玩家选择的服务器和客户端包，再请对方重新检查。</p>
    </div> : <ReportDetails result={result} />}
    <label className="player-report__reply">给玩家的建议
      <textarea aria-label="给玩家的建议" value={suggestion} rows={4} readOnly ref={reply} spellCheck={false} />
    </label>
    <div className="client-pack__buttons">
      <button type="button" onClick={() => void copy()}>复制建议</button>
      <button type="button" onClick={reset}>清除并查看下一份</button>
      {notice && <span role="status">{notice}</span>}
    </div>
  </div>;
}

function ReportDetails({ result }: { result: Matched }) {
  const { found, required, missing, duplicates, unreadable, extras, optionalMissing } = result;
  const [limit, setLimit] = useState(6);
  const rows = [
    ...missing.map(mod => ({ label: "必需未匹配", mod })),
    ...duplicates.map(mod => ({ label: "重复副本", mod })),
  ];
  return <>
    <div role="status" className="player-report__status">
      <strong>{result.kind === "prefix" ? "仅清单号前 12 位相同" : "清单号一致"}</strong>
      <span>{required ? "必需已匹配 " + found + " / " + required : "清单中只有可选模组"}</span>
    </div>
    {result.kind === "prefix" && <p>旧版工具只提供了编号开头，先和玩家确认用的是同一个包。</p>}
    <p>无法读取 {unreadable}　·　清单外 {extras}　·　可选未匹配 {optionalMissing}</p>
    {unreadable > 0 && <p>请优先让玩家重新选择文件。读取失败也可能造成未匹配。</p>}
    {rows.length > 0 && <>
      <ul aria-label="需要核对的模组">
        {rows.slice(0, limit).map(({ label, mod }) => <li key={mod.project}>
          <b className={label === "必需未匹配" ? "is-missing" : undefined}>{label}</b>
          <span>{mod.title} <small>{mod.client === "optional" ? "可选" : "必需"} · {mod.project} · {mod.version}</small></span>
        </li>)}
      </ul>
      {rows.length > limit && <button type="button" onClick={() => setLimit(limit + 12)}>
        继续查看（剩 {rows.length - limit} 个）
      </button>}
    </>}
    <p>结果来自玩家提供的摘要，未读取对方的电脑。模组名称取自当前清单。</p>
  </>;
}

export function PlayerReport({ plan, disabled }: { plan: ClientPlan; disabled: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [result, setResult] = useState<PlayerFeedback>();
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const resetFocus = useRef(false);
  const picker = useRef<HTMLInputElement>(null);
  const sequence = useRef(0);
  const title = useId();

  function clear() {
    sequence.current++;
    if (editor.current) editor.current.value = "";
    if (picker.current) picker.current.value = "";
    setReading(false);
    setResult(undefined);
    setError("");
  }
  useEffect(() => {
    window.addEventListener("pagehide", clear);
    return () => window.removeEventListener("pagehide", clear);
  }, []);
  useLayoutEffect(() => {
    clear();
    return () => { sequence.current++; };
  }, [plan]);

  useLayoutEffect(() => {
    if (!resetFocus.current || !editor.current) return;
    resetFocus.current = false;
    editor.current.focus();
  }, [reading, result]);

  function reset() {
    resetFocus.current = !editor.current;
    clear();
    editor.current?.focus();
  }

  function inspect(value: string) {
    clear();
    try {
      if (value.length > maxText) throw new Error();
      setResult(readPlayerFeedback(value, plan));
    } catch { setError(invalid); }
  }

  async function load(file: File) {
    clear();
    const ticket = sequence.current;
    if (!/\.txt$/i.test(file.name) || file.size < 1 || file.size > 65536) {
      setError("请选择核对工具保存的 TXT 摘要，最大 64 KiB。");
      return;
    }
    setReading(true);
    try {
      const bytes = await file.arrayBuffer();
      if (sequence.current !== ticket) return;
      if (bytes.byteLength !== file.size) throw new Error();
      inspect(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      if (sequence.current !== ticket) return;
      clear();
      setError(invalid);
    }
  }

  return <details className="player-report" onToggle={e => {
    const open = e.currentTarget.open;
    setExpanded(open);
    if (!open) { resetFocus.current = false; clear(); }
  }}>
    <summary>查看玩家反馈</summary>
    {expanded && <div className="player-report__body">
      {!result && <p id={title}>让玩家从核对工具的「向服主反馈」复制摘要或保存 TXT。对照这份清单在本机查看，不上传。收起即清除。</p>}
      {!result && !reading && <textarea ref={editor} aria-label="玩家核对摘要" aria-describedby={title}
        autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} rows={3}
        placeholder="粘贴以「方屿模组核对」开头的完整摘要" maxLength={maxText + 1}
        disabled={disabled} onChange={() => setError("")} onKeyDown={e => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            inspect(e.currentTarget.value);
          }
        }} />}
      {!result && <div className="client-pack__buttons">
        {!reading && <>
          <button type="button" disabled={disabled} onClick={() => inspect(editor.current?.value ?? "")}>对照清单</button>
          <button type="button" disabled={disabled} onClick={() => picker.current?.click()}>打开摘要 TXT</button>
          <input ref={picker} aria-label="选择核对摘要 TXT" type="file" accept=".txt" hidden disabled={disabled}
            onChange={e => { const file = e.currentTarget.files?.[0]; if (file) void load(file); }} />
        </>}
        <button type="button" onClick={reset}>{reading ? "取消读取" : "清空"}</button>
      </div>}
      {reading && <p role="status">正在本机读取摘要…</p>}
      {error && <p role="alert">{error}</p>}
      {result && <Diagnosis result={result} reset={reset} />}
    </div>}
  </details>;
}
