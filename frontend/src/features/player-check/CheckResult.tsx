import { useMemo, useRef, useState, type RefObject } from "react";
import { saveReportText } from "./summaryFile";
import { MissingMods } from "./MissingMods";
import { IconAlert, IconCheck, IconSearch } from "../../components/icons";
import type { ExpectedMod, PlayerCheck, PlayerManifest } from "../client-pack/verify";

const labels = {
  needed: "必需未匹配", unreadable: "无法读取", duplicate: "重复副本",
  extra: "清单外", optional: "可选未匹配", good: "单份匹配",
};
type Category = keyof typeof labels;
type Row = { kind: Category; title: string; detail: string; previous?: true; copies?: string[] };
const pageSize = 12;

function id(mod: ExpectedMod) {
  return (mod.client === "required" ? "必需" : "可选") + " · " + mod.project + " · " + mod.version;
}

function rowsOf(result: PlayerCheck) {
  const groups: Record<Category, Row[]> = {
    needed: [], unreadable: [], duplicate: [], extra: [], optional: [], good: [],
  };
  for (const { mod, files } of result.matches) {
    const kind = files.length === 0 ? mod.client === "required" ? "needed" : "optional"
      : files.length > 1 ? "duplicate" : "good";
    groups[kind].push({
      kind, title: mod.title, detail: id(mod),
      copies: files.length > 1 || (files.length === 1 && files[0] !== mod.title) ? files : undefined,
    });
  }
  const previous = new Map(result.previous?.files.map(file => [file.index, file]));
  const expected = new Map(result.matches.map(match => [match.mod.project, match]));
  for (const [index, title] of result.extras.entries()) {
    const file = previous.get(index);
    if (!file) {
      groups.extra.push({ kind: "extra", title, detail: "与清单里的文件不一致，可能是额外模组或其他版本。" });
      continue;
    }
    const next = expected.get(file.project);
    const detail = file.conflict ? "同一版本的文件内容不同，请与服主核对。" :
      file.replacement && next ? "当前清单改用 " + file.replacement + " · " + next.mod.title +
        (next.files.length ? "（已匹配）" : next.mod.client === "optional" ? "（可选，未匹配）" : "（必需，未匹配）")
        : "当前清单不含这个项目。";
    groups.extra.push({ kind: "extra", title, previous: true,
      detail: "项目 " + file.project + " · 原版本 " + file.version + "。 " + detail });
  }
  for (const title of result.unreadable) groups.unreadable.push({ kind: "unreadable", title, detail: "请先确认文件已完整下载，并允许浏览器读取。" });
  return groups;
}

export function CheckResult({ result, plan, heading }: {
  result: PlayerCheck; plan: PlayerManifest; heading: RefObject<HTMLHeadingElement | null>;
}) {
  const [filter, setFilter] = useState<Category | "all" | "previous">("all");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [copied, setCopied] = useState("");
  const preview = useRef<HTMLTextAreaElement>(null);
  const groups = useMemo(() => rowsOf(result), [result]);
  const types = (Object.keys(groups) as Category[]).filter(key => groups[key].length > 0);
  // This local filter is a subset of extras. It must not add a new category
  // to the shareable summary or expose old project identifiers there.
  const prior = groups.extra.filter(row => row.previous);
  const visible = filter === "previous" ? prior : filter === "all" ? types.flatMap(key => groups[key]) : groups[filter];
  const needle = query.trim().toLowerCase();
  const matches = (text: string) => text.toLowerCase().includes(needle);
  const rows = !needle ? visible : visible.filter(row =>
    matches(row.title) || matches(row.detail) || row.copies?.some(matches));
  const first = page * pageSize;
  const total = result.matches.filter(({ mod }) => mod.client === "required").length;
  const found = total - groups.needed.length;
  const review = groups.unreadable.length + groups.needed.length + groups.extra.length + groups.duplicate.length > 0;
  const status = groups.unreadable.length ? "部分文件没能读取" :
    groups.needed.length ? "有必需模组未匹配" : groups.duplicate.length ? "有相同模组的多份副本" :
    groups.extra.length ? "有清单以外的文件" : total ? "必需模组全部匹配" : result.matches.length ? "这份清单只有可选模组" : "当前清单没有玩家模组";
  const summary = [
    "方屿模组核对 · Minecraft " + plan.dependencies.minecraft + " · 清单 " + plan.versionId,
    total ? "必需模组已匹配 " + found + " / " + total : "只有可选模组",
    types.filter(key => key !== "good").map(key => labels[key] + " " + groups[key].length).join(" · "),
    ...groups.needed.map(row => "未匹配 " + row.detail),
    ...groups.duplicate.map(row => "重复 " + row.detail),
  ].filter(Boolean).join("\n");

  function saveSummary() {
    try {
      saveReportText(summary);
      setCopied("请在下载记录中确认已保存 BlockIsle-Check.txt。");
    } catch {
      setCopied("浏览器没有保存摘要，请改用复制。");
    }
  }

  async function copy() {
    const area = preview.current;
    if (!area) return;
    try {
      await navigator.clipboard.writeText(summary);
      setCopied("已复制核对摘要。");
    } catch {
      if (area === preview.current) {
        area.focus();
        area.select();
        setCopied("已选中摘要，请手动复制。");
      }
    }
  }

  return <article className="pc-outcome" aria-labelledby="pc-report">
    <div className={"pc-verdict" + (review ? " review" : "")}>
      {review ? <IconAlert size={22} /> : <IconCheck size={22} />}
      <div>
        <h2 tabIndex={-1} ref={heading} id="pc-report">{status}</h2>
        {total > 0 && <p>必需模组已匹配 {found} / {total}。</p>}
        {result.matches.length > total && <p>可选模组已匹配 {result.matches.length - total - groups.optional.length} / {result.matches.length - total}。</p>}
        {groups.unreadable.length > 0 && <p>重新选择全部文件再核对，暂时无法确认缺了哪些模组。</p>}
        {groups.needed.length > 0 && !groups.unreadable.length && <p>先检查是否漏选。若仍有缺失，建议在启动器里新建实例，重新导入服主发的包。</p>}
        {groups.duplicate.length > 0 && <p>同一份内容只需加载一次。关闭游戏后，先把副本移到其他文件夹再试。</p>}
        {groups.extra.length > prior.length && <p>清单外的文件也可能是自己加的客户端模组。请先和服主确认用途，保留原文件。</p>}
        {!review && <p>再核对游戏和加载器版本。{result.matches.length > total && "可选模组可以按需安装。"}</p>}
      </div>
    </div>
    {result.previous && <div className="pc-prior-note">
      <strong>{prior.length ? "清单外有 " + prior.length + " 份文件与所选旧包一致" : "未在清单外识别出旧包文件"}</strong>
      {prior.length > 0 && <p>点「其中旧包文件」查看哪些版本需要核对。请先备份，旧包对照仅在本机显示。</p>}
      {!!result.previous.skipped && <p>有 {result.previous.skipped} 份清单外文件无法与旧包核对。请确认文件可读再试。</p>}
    </div>}
    <MissingMods result={result} plan={plan} />
    <div className="pc-filters" role="group" aria-label="按核对结果筛选">
      {(["all", ...types] as const).map(key =>
        <button key={key} type="button" aria-pressed={key === filter}
          onClick={() => { setFilter(key); setPage(0); }}>
          {key === "all" ? "全部" : labels[key] + " " + groups[key].length}
        </button>)}
      {prior.length > 0 && <button type="button" aria-pressed={filter === "previous"}
        onClick={() => { setFilter("previous"); setPage(0); }}>其中旧包文件 {prior.length}</button>}
    </div>
    {types.length > 0 && <div className="pc-find">
      <label>
        <IconSearch size={17} />
        <input type="search" aria-label="搜索核对结果" value={query}
          placeholder="文件名、项目或版本编号" maxLength={256} autoComplete="off" spellCheck={false}
          onChange={event => { setQuery(event.target.value); setPage(0); }}
          onKeyDown={event => {
            if (event.key === "Escape" && !event.nativeEvent.isComposing) {
              setQuery("");
              setPage(0);
            }
          }} />
      </label>
      <small role="status">{needle ? `找到 ${rows.length} / ${visible.length} 项` : `共 ${visible.length} 项`}</small>
    </div>}
    {needle && !rows.length && <p>没有符合的结果。试试其他关键词，或切换到「全部」。</p>}
    <ul className="pc-table">
      {rows.slice(first, first + pageSize).map((row, index) => <li key={first + index} className={"is-" + row.kind}>
        <span>{row.previous ? "旧包文件" : labels[row.kind]}</span>
        <div><bdi>{row.title}</bdi><small>{row.detail}</small>
          {row.copies?.map((name, i) => <small key={i}>本机文件 · <bdi>{name}</bdi></small>)}
        </div>
      </li>)}
    </ul>
    {rows.length > pageSize && <div className="pc-actions">
      <button type="button" disabled={!page} onClick={() => setPage(page - 1)}>上一页</button>
      <span role="status">{first + 1}–{Math.min(first + pageSize, rows.length)} / {rows.length}</span>
      <button type="button" disabled={first + pageSize >= rows.length} onClick={() => setPage(page + 1)}>下一页</button>
    </div>}
    {result.matches.length > 0 && <details className="pc-share">
      <summary>向服主反馈</summary>
      <p>摘要涵盖全部核对结果，只列版本、数量、清单编号和有关模组的公开编号。可复制给服主，内容太长时可保存 TXT 发送。请先核对内容。</p>
      <textarea aria-label="核对摘要" ref={preview} readOnly rows={4} value={summary} />
      <div className="pc-actions">
        <button type="button" onClick={() => void copy()}>复制核对摘要</button>
        <button type="button" onClick={saveSummary}>保存摘要 TXT</button>
        {copied && <span role="status">{copied}</span>}
      </div>
    </details>}
  </article>;
}
