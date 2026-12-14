import { useLayoutEffect, useId, useRef, useState } from "react";
import type { ClientPlan } from "../../api/client-pack";
import { droppedPack, useFileDrop } from "./fileDrop";
import { IconImport } from "../../components/icons";
import { formatBytes } from "../../components/primitives";
import { comparePlayerPack, type PackDiff, type PackChange, type PackFile } from "./compare";
import "./pack-comparison.css";

const kinds = { added: "新增", updated: "替换", removed: "移除", requirement: "要求调整" } as const;
type Kind = PackChange["kind"];
const order = Object.keys(kinds) as Kind[];
const pageSize = 8;
const howTo = [
  "先备份存档和配置，保留旧实例。",
  "用 Prism Launcher 等兼容启动器把完整的新 .mrpack 导入一个新实例，不要覆盖旧目录。",
  "先用新包启动，再逐项检查自己加装的模组是否兼容。可选模组按需安装。",
];
const sizeNote = "实际下载量由启动器和本地缓存决定。";
const trustNote = "清单核对不能证明来源可信。请只安装从可信渠道收到的包。";

function loader(deps: PackDiff["before"]) {
  if (deps["fabric-loader"]) return "Fabric " + deps["fabric-loader"];
  if (deps.forge) return "Forge " + deps.forge;
  if (deps.neoforge) return "NeoForge " + deps.neoforge;
  return "原版";
}

function dependencies(diff: PackDiff) {
  return [
    ["Minecraft", diff.before.minecraft, diff.after.minecraft],
    ["加载器", loader(diff.before), loader(diff.after)],
  ] as const;
}

const need = (file: PackFile) => file.client === "required" ? "必需" : "可选";
function describe(change: PackChange) {
  const { before, after } = change;
  if (before && after && change.kind === "requirement") return [need(before), need(after)];
  return [before, after].filter((file): file is PackFile => !!file)
    .map(file => file.version + " · " + need(file) + " · " + formatBytes(file.size));
}

function FileChange({ change }: { change: PackChange }) {
  const [first, second] = describe(change);
  const sameId = change.kind === "updated" && change.before?.version === change.after?.version;
  return <p><span>{first}</span>{second && <> <span>→ {second}</span></>}
    {sameId && "（版本 ID 未变，文件有变化）"}</p>;
}

function publicName(change: PackChange) {
  // Removed projects have no verified display title. Only use their project ID.
  const id = "项目 " + change.project;
  if (change.kind === "removed") return id;
  const title = change.title.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();
  return !title || /(?:https?:|www\.|@|\\|\.{2}\/|^\/)/i.test(title) ? id : title;
}

function totals(diff: PackDiff) {
  const counts = { added: 0, updated: 0, removed: 0, requirement: 0 };
  for (const change of diff.changes) counts[change.kind]++;
  return counts;
}

function playerGuide(diff: PackDiff, plan: ClientPlan, full: boolean) {
  const counts = totals(diff);
  const lines = [
    diff.identical ? "方屿 · 客户端清单一致，无需因本次比较换包。" : "方屿 · 玩家客户端更新",
    ...dependencies(diff).map(([label, from, to]) => label + " " + (from === to ? to : from + " → " + to)),
    "模组 · " + [...order.filter(k => counts[k]).map(k => kinds[k] + " " + counts[k]), "未变 " + diff.unchanged].join(" · "),
  ];
  if (!diff.identical) {
    if (counts.added + counts.updated) lines.push("新增和替换的模组文件共 " + formatBytes(diff.downloadBytes) + "。" + sizeNote);
    const sample = full ? diff.changes : diff.changes.slice(0, pageSize);
    for (const item of sample) {
      const detail = full || item.kind === "requirement" ? describe(item).join(" → ") : item.after && need(item.after);
      lines.push("• " + kinds[item.kind] + " · " + publicName(item) + (detail ? "（" + detail + "）" : ""));
    }
    if (diff.changes.length > sample.length) lines.push("仅列出前 " + sample.length + " 项。完整清单请查看新包。");
    lines.push(...howTo.map((step, i) => (i + 1) + ". " + step));
  }
  if (plan.configuredOnly) lines.push("方案来自配置，请先向服主确认实际运行版本。");
  if (plan.imported) lines.push("如需配套资源或专用配置，请联系整合包作者。");
  return [...lines, trustNote].join("\n");
}

function Changes({ diff }: { diff: PackDiff }) {
  const [filter, setFilter] = useState<Kind | "all">("all");
  const [page, setPage] = useState(0);
  const counts = totals(diff);
  const items = filter === "all" ? diff.changes : diff.changes.filter(item => item.kind === filter);
  const pages = Math.ceil(items.length / pageSize);
  const start = page * pageSize;
  return <div className="pack-diff__changes">
    <div className="pack-diff__filters" role="group" aria-label="按改动筛选">
      {(["all", ...order.filter(k => counts[k])] as const).map(key =>
        <button key={key} type="button" aria-pressed={key === filter} onClick={() => { setPage(0); setFilter(key); }}>
          {key === "all" ? "全部 " + diff.changes.length : kinds[key] + " " + counts[key]}
        </button>)}
    </div>
    <p>版本以 Modrinth 版本 ID 表示。移除项仅有项目 ID。</p>
    <ul aria-label="模组改动">
      {items.slice(start, start + pageSize).map(item => <li key={item.project}>
        <span data-kind={item.kind}>{kinds[item.kind]}</span>
        <div><b>{publicName(item)}</b><FileChange change={item} /></div>
      </li>)}
    </ul>
    {pages > 1 && <nav className="pack-diff__pager" aria-label="模组改动分页">
      <button type="button" disabled={!page} onClick={() => setPage(page - 1)}>上一页</button>
      <span aria-live="polite">第 {page + 1} / {pages} 页</span>
      <button type="button" disabled={page + 1 === pages} onClick={() => setPage(page + 1)}>下一页</button>
    </nav>}
  </div>;
}

function Result({ diff, plan, disabled }: { diff: PackDiff; plan: ClientPlan; disabled: boolean }) {
  const [copy, setCopy] = useState<"busy" | "done" | "all">();
  const [manual, setManual] = useState("");
  const large = diff.changes.length > pageSize;
  async function share(full = false) {
    const guide = playerGuide(diff, plan, full);
    setManual("");
    setCopy("busy");
    try {
      await navigator.clipboard.writeText(guide);
      setCopy(full ? "all" : "done");
    } catch {
      setCopy(undefined);
      setManual(guide);
    }
  }
  const files = diff.changes.some(change => change.kind === "added" || change.kind === "updated");
  return <>
    <dl className="pack-diff__deps">
      {dependencies(diff).map(([label, from, to]) => <div key={label}>
        <dt>{label}</dt>
        <dd>{from === to ? <>{to} · 未变</> : <>
          <span><span className="sr-only">旧包 </span>{from}</span>
          <span aria-hidden="true">→</span><b><span className="sr-only">新包 </span>{to}</b>
        </>}</dd>
      </div>)}
    </dl>
    <p>模组未变 {diff.unchanged} 项{files ? <> · 新增和替换文件共 <b>{formatBytes(diff.downloadBytes)}</b>。{sizeNote}</>
      : !diff.identical && " · 无需新增或替换模组文件。"}</p>
    {!diff.identical && <div className="pack-diff__advice">
      <b>给玩家的换版建议</b>
      <ol>{howTo.map(step => <li key={step}>{step}</li>)}</ol>
    </div>}
    <div className="pack-diff__actions">
      <button type="button" disabled={disabled || copy === "busy"} onClick={() => void share()}>复制变更与指引</button>
      {large && <button type="button" disabled={disabled || copy === "busy"} onClick={() => void share(true)}>复制全部变更</button>}
      {copy === "all" ? <p role="status">已复制全部变更和换版步骤。</p>
        : copy === "done" ? <p role="status">{diff.identical ? "已复制核对结果。" : "已复制，可连同新包发给玩家。"}</p>
        : <p>{large ? "简版含改动总数和前 8 项。" : "仅含公开清单信息。"}不含实例、文件名或地址。</p>}
    </div>
    {manual && <label>无法访问剪贴板，请手动复制
      <textarea className="field__input" rows={5} readOnly value={manual} onFocus={event => event.target.select()} />
    </label>}
    {!!diff.changes.length && <Changes diff={diff} />}
  </>;
}

function safeMessage(error: unknown, name: string) {
  const fallback = "无法核对旧包。请重新选择方屿原样导出的 .mrpack 或玩家套件 ZIP。";
  if (!(error instanceof Error) || error instanceof DOMException) return fallback;
  const message = error.message;
  return !message.includes(name) && /[\u4e00-\u9fff]/.test(message) && !/[\/\\:\p{Cc}\p{Cf}]/u.test(message) && message.length <= 160 ? message : fallback;
}

export function PackComparison({ plan, disabled }: { plan: ClientPlan; disabled: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const control = useRef<HTMLButtonElement>(null);
  const active = useRef<AbortController | null>(null);
  const hint = useId();
  const [result, setResult] = useState<PackDiff>();
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const [notice, setNotice] = useState("");
  const drop = useFileDrop(!disabled && !reading, transfer => {
    if (active.current) return;
    const previous = droppedPack(transfer);
    if (previous) void compare(previous);
    else {
      setResult(undefined);
      setNotice("");
      setError("请只拖入一份旧客户端包或玩家套件。");
    }
  });
  // Invalidate the old file read in the same commit as removal. A passive
  // cleanup can run after the parent has already shown a version conflict.
  useLayoutEffect(() => () => {
    const task = active.current;
    active.current = null;
    task?.abort();
  }, []);

  function clear() {
    active.current?.abort();
    active.current = null;
    setReading(false);
    setError("");
    setResult(undefined);
    setNotice(reading ? "已中止本机比较。" : "");
    control.current?.focus();
  }

  async function compare(file: File) {
    if (disabled || active.current) return;
    setError("");
    setResult(undefined);
    setNotice("");
    const job = new AbortController();
    active.current = job;
    setReading(true);
    try {
      const next = await comparePlayerPack(file, plan, job.signal);
      if (job.signal.aborted) return;
      if (next.currentVersionId !== plan.versionId) throw new Error("当前方案已过期，请重新检查清单。");
      setResult(next);
    } catch (cause) {
      if (!job.signal.aborted) setError(safeMessage(cause, file.name));
    } finally {
      if (active.current === job) {
        active.current = null;
        setReading(false);
      }
    }
  }

  if (plan.mods.some(mod => !("project" in mod && mod.project != null && "sha512" in mod && mod.sha512 != null &&
    "size" in mod && mod.size != null))) {
    return <p>比较旧客户端包需要新版服务提供模组校验信息。请升级方屿后重新检查，仍可下载当前包。</p>;
  }
  return <section className="pack-diff" aria-label="客户端换版" {...drop}>
    <input ref={input} hidden type="file" accept=".mrpack,.zip" aria-label="选择旧客户端包" onChange={event => {
      const file = event.currentTarget.files?.[0];
      // Release the selection immediately, including the browser-supplied name.
      event.currentTarget.value = "";
      if (file) void compare(file);
    }} />
    <div className="pack-diff__actions">
      <button type="button" ref={control} aria-describedby={hint} disabled={disabled && !reading}
        onClick={() => reading ? clear() : input.current?.click()}>
        {!reading && <IconImport size={15} />}{reading ? "中止比较" : result ? "更换旧包" : error ? "重新选择旧包" : "比较旧客户端包"}
      </button>
      {(result || error) && <button type="button" onClick={clear}>关闭比较</button>}
    </div>
    <p id={hint}>{result ? "已在本机比较，旧包未上传。" + trustNote : error
      ? "旧包未上传。仍可下载当前客户端包。"
      : "可拖入方屿导出的 .mrpack 或玩家套件 ZIP。在本机核对旧包，不上传、不修改文件。"}</p>
    {error && <p role="alert">{error}</p>}
    {(reading || notice || result) && <h4 role="status">{reading ? "正在本机比较清单…" : result
      ? result.identical ? "清单一致，无需因本次比较换包" : result.changes.length ? result.changes.length + " 个模组有变化" : "只有游戏版本或加载器有变化"
      : notice}</h4>}
    {result && <Result key={result.previousVersionId} diff={result} plan={plan} disabled={disabled} />}
  </section>;
}
