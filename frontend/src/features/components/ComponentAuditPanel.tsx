import { useLayoutEffect, useRef, useState } from "react";
import { macReport, MacResult, type JavaContext } from "./MacResult";
import type { MacComponentAudit } from "../../api/types";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import { fabricReport, forgeReport, pluginReport, type AuditReport } from "./auditReport";
import { IconSearch } from "../../components/icons";
import { Button } from "../../components/primitives";
import "./fabric-audit.css";

function failure(error: unknown, plugin: boolean) {
  if (error instanceof ApiError) {
    if (error.status === 409 && (error.code === "PLUGIN_AUDIT_CHANGED" || error.code === "FABRIC_AUDIT_CHANGED" || error.code === "FORGE_AUDIT_CHANGED" || error.code === "MAC_AUDIT_CHANGED")) {
      return "检查期间文件或实例发生变化。请核对目录中的链接，等文件不再变动后重试。";
    }
    if (error.status === 503 && (error.code === "PLUGIN_AUDIT_TIMEOUT" || error.code === "FABRIC_AUDIT_TIMEOUT" || error.code === "FORGE_AUDIT_TIMEOUT" || error.code === "MAC_AUDIT_TIMEOUT")) {
      return "检查超时，暂时无法判断。请等服务器空闲时重试。";
    }
    switch (error.status) {
      case 401: case 403: return "当前会话无法检查此实例，请核对操作权限。";
      case 404: return "检查入口或实例不可用，请刷新并核对管理器版本。";
      case 409: case 429: return "暂时无法检查，请等待当前任务完成后再试。";
    }
  }
  return plugin ? "未能取得有效结果，请检查连接和插件目录的读取权限后重试。" : "未能取得有效结果，请检查连接和模组文件的读取权限后重试。";
}

type Status = { phase: "idle" } | { phase: "busy"; mac: boolean } | { phase: "failed"; mac: boolean; message: string }
  | { phase: "done"; audit: AuditReport } | { phase: "mac"; audit: MacComponentAudit };

type FindDependency = {
  onFind?: (dependency: string) => void;
  review?: { count: number; show: () => void };
};

const loaderName = { fabric: "Fabric", forge: "Forge", neoforge: "NeoForge" } as const;
type Target = "plugin" | keyof typeof loaderName;
type PanelProps = { api: ApiClient; instanceId: string; target: Target; mac?: boolean; java?: JavaContext } & FindDependency;

async function readAudit(api: ApiClient, id: string, target: Target, signal: AbortSignal) {
  if (target === "plugin") return pluginReport((await api.auditPlugins(id, signal)).audit);
  if (target === "fabric") return fabricReport((await api.auditFabricMods(id, signal)).audit);
  return forgeReport((await api.auditForgeMods(id, signal)).audit);
}

export function ComponentAuditPanel({ api, instanceId, target, onFind, review, mac = false, java }: PanelProps) {
  const plugin = target === "plugin";
  const resource = plugin ? "插件" : loaderName[target] + " 模组";
  const [status, setStatus] = useState<Status>({ phase: "idle" });
  const request = useRef<AbortController | null>(null);
  const start = useRef<HTMLButtonElement>(null);
  const macStart = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    setStatus({ phase: "idle" });
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [api, instanceId, target, mac]);

  async function run(native = false) {
    if ((native && !mac) || request.current || status.phase === "busy") return;
    const controller = new AbortController();
    request.current = controller;
    setStatus({ phase: "busy", mac: native });
    try {
      if (native) {
        const { audit } = await api.auditMacComponents(instanceId, controller.signal);
        if (!controller.signal.aborted) setStatus({ phase: "mac", audit: macReport(audit) });
        return;
      }
      const audit = await readAudit(api, instanceId, target, controller.signal);
      if (!controller.signal.aborted) setStatus({ phase: "done", audit });
    } catch (error) {
      if (!controller.signal.aborted) setStatus({ phase: "failed", mac: native, message: failure(error, plugin) });
    } finally {
      if (request.current === controller) request.current = null;
    }
  }

  const busy = status.phase === "busy";
  const native = status.phase === "mac" || ((busy || status.phase === "failed") && status.mac);
  function close() {
    request.current?.abort();
    request.current = null;
    setStatus({ phase: "idle" });
    (native ? macStart : start).current?.focus();
  }

  return <section className="fabric-audit" aria-label={plugin ? "服务端插件检查" : resource + "检查"}>
    <div className="fabric-audit__bar">
      <div>
        <h3><IconSearch size={16} />开服前检查</h3>
        <p>{plugin ? "从已启用的插件中找出缺少的前置和重复名称。检查在服务器上进行，不运行或修改插件。" : "仅读取服务器上已启用的模组声明，不运行或修改文件。"}</p>
      </div>
      <div className="fabric-audit__actions">
        <button ref={start} type="button" className="btn btn--secondary" onClick={() => void run()} aria-disabled={busy}>
          {busy && !native ? "正在检查…" : status.phase === "done" ? "重新检查" : status.phase === "failed" && !native ? "重试检查" : plugin ? "检查插件" : "检查 " + resource}
        </button>
        {mac && <button ref={macStart} type="button" className="btn btn--secondary"
          title="只读检查已启用的 JAR 中包含的 Mac 原生库" onClick={() => void run(true)} aria-disabled={busy}>
          {native && busy ? "正在检查架构…" : native && status.phase === "failed" ? "重试 Mac 检查" : "检查 Mac 架构"}
        </button>}
        {status.phase !== "idle" && <Button variant="ghost" onClick={close}>{busy ? "停止等待" : "收起"}</Button>}
      </div>
    </div>
    {busy && <p role="status">{native ? "正在读取 JAR 中的 Mac 原生库，不会运行组件…" : plugin ? "正在核对插件声明和必需的前置…" : "正在核对模组 ID、前置依赖和版本…"}</p>}
    {status.phase === "failed" && <p role="alert">{status.message}</p>}
    {status.phase === "mac" && mac && <MacResult audit={status.audit} java={java} />}
    {status.phase === "done" && <Result plugin={plugin} audit={status.audit} onFind={onFind} review={review} />}
  </section>;
}

function headline({ scanned, incomplete, issuesTotal, issues, declared }: AuditReport, plugin: boolean) {
  if (declared !== undefined && incomplete && issues.length && issues.length === issuesTotal) {
    const unclear = issues.filter(issue => issue.kind === "uncertain").length;
    if (unclear === issuesTotal) return `部分结果 · ${unclear} 项无法判断`;
    if (unclear) return `部分结果 · 发现 ${issuesTotal - unclear} 项问题，另有 ${unclear} 项无法判断`;
  }
  if (!incomplete && issuesTotal && issuesTotal === issues.length && issues.every(i => i.kind === "client-only")) {
    return "仅发现客户端模组提示 · " + issuesTotal + " 项";
  }
  if (issuesTotal) return (incomplete ? "部分结果 · " : "") + "有 " + issuesTotal + " 项需要核对";
  if (incomplete) return "检查不完整，暂无法判断";
  return scanned ? "已检查的声明中未发现问题" : plugin ? "未找到已启用的插件文件" : "未找到已启用的模组文件";
}

type DisplayProps = { plugin: boolean; audit: AuditReport } & FindDependency;

function Result({ plugin, audit, onFind, review }: DisplayProps) {
  return <div className="fabric-audit__result">
    <div role="status">
      <strong>{headline(audit, plugin)}</strong>
      <p>{plugin ? "插件 JAR" : "顶层 JAR"} {audit.scanned} 个 · 识别 {audit.recognized} 个 · 跳过 {audit.skipped} 个
        {audit.nested !== undefined && <> · 另读内嵌模组 {audit.nested} 个</>}
        {audit.declared !== undefined && <> · 模组声明 {audit.declared} 项</>}</p>
    </div>
    {audit.incomplete && <p className="fabric-audit__warning">部分文件或依赖无法核实，未列出的项目也可能需要检查。</p>}
    {plugin ? <p>按插件声明核对，无法判断运行时兼容性。检查结果不会阻止开服。文件有变化时请重新检查。</p> :
      audit.declared !== undefined ? <p>一个文件可能包含多个模组。按服务端依赖和版本范围核对，不保证兼容，也不会阻止开服。更换文件后请重新检查。</p> :
      <p>顶层指模组目录中直接启用的文件，内嵌模组随其他模组提供。静态检查不阻止开服，也不能保证兼容。文件变动后请重新检查。</p>}
    {review && audit.issues.some(issue => issue.kind === "missing") && <div className="fabric-audit__actions">
      <Button onClick={review.show}>查看已禁用组件（{review.count}）</Button>
      <p>前置可能已经安装，先核对已禁用的文件。</p>
    </div>}
    {audit.issues.length > 0 && <Issues plugin={plugin} audit={audit} onFind={(!plugin || !audit.incomplete) && !audit.skipped && audit.recognized === audit.scanned ? onFind : undefined} />}
  </div>;
}

const pageSize = 6;

const runtimeIds = new Set(["java", "minecraft", "fabricloader", "fabric-loader", "forge", "neoforge", "javafml", "fml", "lowcodefml"]);

function Issues({ plugin, audit: { issues, issuesTotal }, onFind }: DisplayProps) {
  const copyLabel = plugin ? "复制插件名称清单" : "复制 ID 清单";
  const [page, setPage] = useState(0);
  const [copy, setCopy] = useState<"pending" | "done" | "manual">();
  const heading = useRef<HTMLHeadingElement>(null);
  const offset = page * pageSize;
  const [kindFilter, setKindFilter] = useState("");
  const [keyword, setKeyword] = useState("");
  const needle = keyword.trim().toLowerCase();
  const categories = new Map(issues.map(i => [i.kind, i.tips[0]]));
  const selected = issues.filter(i => (!kindFilter || kindFilter === i.kind) &&
    (!needle || [i.subject, i.dependency].some(value => value?.toLowerCase().includes(needle))));
  const rows = selected.slice(offset, offset + pageSize);
  const filtering = !!(needle || kindFilter);
  function filter(kind: string, query: string) {
    setKindFilter(kind);
    setKeyword(query);
    setCopy(undefined);
    setPage(0);
  }
  const truncated = issuesTotal > issues.length;
  const range = rows.length === 1 ? String(offset + 1) : (offset + 1) + "–" + (offset + rows.length);
  const text = selected.map(({ tips, subject, dependency }) =>
    tips[0] + " · " + subject + (dependency ? " → " + dependency : "")).join("\n");
  async function share() {
    setCopy("pending");
    try {
      await navigator.clipboard.writeText(text);
      setCopy("done");
    } catch {
      setCopy("manual");
    }
  }
  function jump(next: number) {
    setPage(next);
    heading.current?.focus();
    heading.current?.scrollIntoView?.({ block: "nearest" });
  }
  return <>
    <div className="fabric-audit__bar">
      <h4 ref={heading} tabIndex={-1}>检查详情{selected.length > pageSize && " · 第 " + range + " 项"}</h4>
      <Button disabled={copy === "pending" || !selected.length} onClick={() => void share()}>{copyLabel}（{selected.length} 项）</Button>
    </div>
    {truncated && <p className="fabric-audit__warning">共 {issuesTotal} 项，仅展示和复制前 {issues.length} 项。调整后请重新检查。</p>}
    {issues.length > pageSize && <div className="component-filter" role="search" aria-label="筛选检查项">
      <input type="search" className="field__input" maxLength={64} value={keyword} disabled={copy === "pending"}
        aria-label={plugin ? "按插件名筛选检查项" : "按模组 ID 筛选检查项"}
        placeholder={plugin ? "插件或依赖名称" : "模组或依赖 ID"}
        onChange={event => filter(kindFilter, event.target.value)} />
      {categories.size > 1 && <select className="field__input" aria-label="问题类型" value={kindFilter}
        disabled={copy === "pending"} onChange={event => filter(event.target.value, keyword)}>
        <option value="">全部问题（{issues.length}）</option>
        {Array.from(categories, ([kind, label]) => <option key={kind} value={kind}>
          {label}（{issues.filter(i => i.kind === kind).length}）
        </option>)}
      </select>}
      {filtering && <Button disabled={copy === "pending"} variant="ghost" onClick={() => filter("", "")}>清除筛选</Button>}
    </div>}
    {filtering && <p role="status">{selected.length ? `筛选出 ${selected.length} 项，复制清单仅含筛选结果。` : "没有匹配的检查项"}</p>}
    {copy === "done" && <p role="status">{plugin ? "已复制检查类型和插件名称。" : "已复制检查类型和相关 ID。"}</p>}
    {copy === "manual" && <label><span role="status">剪贴板不可用，请手动{copyLabel}</span>
      <textarea className="field__input" rows={4} readOnly value={text} onFocus={e => e.currentTarget.select()} />
    </label>}
    <ul aria-label={plugin ? "插件检查项" : "模组检查项"}>
      {rows.map(({ kind, tips, subject, dependency, required, rangeHint, found }, i) => <li key={offset + i}>
        <strong data-kind={kind}>{tips[0]}</strong>
        <div>
          <div className="fabric-audit__ids">
            <span>{plugin ? "插件" : "模组"} <code>{subject}</code></span>
            {dependency && <span>{kind === "breaks" ? "冲突对象" : kind === "missing" || kind === "version" ? "前置" : plugin ? "相关插件" : "相关 ID"} <code>{dependency}</code></span>}
          </div>
          {(required || found) && <div className="fabric-audit__ids">
            {required && <span>{kind === "breaks" ? "冲突范围" : "要求"} <code>{required}</code>{rangeHint && "（" + rangeHint + "）"}</span>}
            {found && <span>发现 <code>{found}</code></span>}
          </div>}
          <p>{tips[1]}</p>
          {onFind && kind === "missing" && dependency && dependency !== subject && (plugin ? dependency.toLowerCase() !== subject.toLowerCase() : !runtimeIds.has(dependency)) &&
            <Button onClick={() => onFind(dependency)}>{plugin ? "查找前置插件" : "查找前置模组"}</Button>}
        </div>
      </li>)}
    </ul>
    {selected.length > pageSize && <div className="fabric-audit__actions" role="group" aria-label="检查项翻页">
      <Button disabled={page === 0} onClick={() => jump(page - 1)}>上一页</Button>
      <span aria-live="polite">{page + 1} / {Math.ceil(selected.length / pageSize)}</span>
      <Button disabled={offset + pageSize >= selected.length} onClick={() => jump(page + 1)}>下一页</Button>
    </div>}
  </>;
}
