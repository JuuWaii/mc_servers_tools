import { useLayoutEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { FabricAudit, FabricIssue } from "../../api/types";
import { IconSearch } from "../../components/icons";
import { Button } from "../../components/primitives";
import "./fabric-audit.css";

const guidance = {
  missing: ["未找到前置", "先核对前置 ID 和提供该 ID 的模组，再查作者支持的版本。"],
  version: ["版本不符", "对照要求核实游戏、加载器、Java 或前置模组的版本。"],
  duplicate: ["重复 ID", "核对同一 ID 的多个来源和版本，先备份再调整。"],
  breaks: ["声明不兼容", "核对双方的兼容说明，避开指定的冲突范围。"],
  "client-only": ["仅客户端", "服务端通常不会加载它，请核对玩家端是否需要。"],
  uncertain: ["无法判断", "请核对作者说明和实际版本，暂不能确认是否兼容。"],
} as const satisfies Record<FabricIssue["kind"], readonly [string, string]>;

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{1,63}$/.test(value);
}

// Only display bounded version expressions. Clipboard output is stricter and
// contains static labels and validated Fabric IDs only, never version strings.
function version(value: unknown) {
  return typeof value === "string" && value.length <= 128 && /^[a-zA-Z0-9.*+_~^<>=|, -]+$/.test(value) &&
    /[a-zA-Z0-9*]/.test(value) && !value.includes("..") ? value : undefined;
}

function snapshot(data: FabricAudit): FabricAudit {
  const { scanned, recognized, skipped, nested, issuesTotal, issues } = data;
  if (![scanned, recognized, skipped, nested, issuesTotal].every(n => Number.isSafeInteger(n) && n >= 0) ||
      recognized > scanned || skipped > scanned || typeof data.incomplete !== "boolean" ||
      !Array.isArray(issues) || issues.length > 100 || issues.length > issuesTotal ||
      (issuesTotal > 0 && (!issues.length || !scanned))) throw new Error();
  let incomplete = data.incomplete || skipped > 0 || recognized < scanned;
  const checked = issues.map(({ kind, modId, dependency, required, found }) => {
    if (typeof kind !== "string" || !Object.hasOwn(guidance, kind) || !validId(modId) ||
        (dependency !== undefined && !validId(dependency))) throw new Error();
    const range = version(required), actual = version(found);
    if (kind === "uncertain" || range !== required || actual !== found) incomplete = true;
    return { kind, modId, dependency, required: range, found: actual };
  });
  return { scanned, recognized, skipped, nested, issuesTotal, incomplete, issues: checked };
}

function failure(error: unknown) {
  if (error instanceof ApiError) {
    switch (error.status) {
      case 401: case 403: return "当前会话无法检查此实例，请核对操作权限。";
      case 404: return "检查入口或实例不可用，请刷新并核对管理器版本。";
      case 409: case 429: return "暂时无法检查，请等待当前任务完成后再试。";
    }
  }
  return "未能取得有效结果，请检查连接和模组文件的读取权限后重试。";
}

type Status = { phase: "idle" | "busy" } | { phase: "failed"; message: string } | { phase: "done"; audit: FabricAudit };

type FindDependency = { onFind?: (dependency: string) => void };

export function FabricAuditPanel({ api, instanceId, onFind }: { api: ApiClient; instanceId: string } & FindDependency) {
  const [status, setStatus] = useState<Status>({ phase: "idle" });
  const request = useRef<AbortController | null>(null);
  const start = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    setStatus({ phase: "idle" });
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [api, instanceId]);

  async function run() {
    if (request.current || status.phase === "busy") return;
    const controller = new AbortController();
    request.current = controller;
    setStatus({ phase: "busy" });
    try {
      const { audit } = await api.auditFabricMods(instanceId, controller.signal);
      if (!controller.signal.aborted) setStatus({ phase: "done", audit: snapshot(audit) });
    } catch (error) {
      if (!controller.signal.aborted) setStatus({ phase: "failed", message: failure(error) });
    } finally {
      if (request.current === controller) request.current = null;
    }
  }

  const busy = status.phase === "busy";
  function close() {
    request.current?.abort();
    request.current = null;
    setStatus({ phase: "idle" });
    start.current?.focus();
  }

  return <section className="fabric-audit" aria-label="Fabric 模组检查">
    <div className="fabric-audit__bar">
      <div>
        <h3><IconSearch size={16} />开服前检查</h3>
        <p>仅读取服务器上已启用的模组声明，不运行或修改文件。</p>
      </div>
      <div className="fabric-audit__actions">
        <button ref={start} type="button" className="btn btn--secondary" onClick={() => void run()} aria-disabled={busy}>
          {busy ? "正在检查…" : status.phase === "done" ? "重新检查" : status.phase === "failed" ? "重试检查" : "检查 Fabric 模组"}
        </button>
        {status.phase !== "idle" && <Button variant="ghost" onClick={close}>{busy ? "停止等待" : "收起"}</Button>}
      </div>
    </div>
    {busy && <p role="status">正在核对模组 ID、前置依赖和版本…</p>}
    {status.phase === "failed" && <p role="alert">{status.message}</p>}
    {status.phase === "done" && <Result audit={status.audit} onFind={onFind} />}
  </section>;
}

function headline({ scanned, incomplete, issuesTotal, issues }: FabricAudit) {
  if (!incomplete && issuesTotal && issuesTotal === issues.length && issues.every(i => i.kind === "client-only")) {
    return "仅发现客户端模组提示 · " + issuesTotal + " 项";
  }
  if (issuesTotal) return (incomplete ? "部分结果 · " : "") + "有 " + issuesTotal + " 项需要核对";
  if (incomplete) return "检查不完整，暂无法判断";
  return scanned ? "已检查的声明中未发现问题" : "未找到已启用的模组文件";
}

function Result({ audit, onFind }: { audit: FabricAudit } & FindDependency) {
  return <div className="fabric-audit__result">
    <div role="status">
      <strong>{headline(audit)}</strong>
      <p>顶层 JAR {audit.scanned} 个 · 识别 {audit.recognized} 个 · 跳过 {audit.skipped} 个 · 另读内嵌模组 {audit.nested} 个</p>
    </div>
    {audit.incomplete && <p className="fabric-audit__warning">部分文件或依赖无法核实，未列出的项目也可能需要检查。</p>}
    <p>顶层指模组目录中直接启用的文件，内嵌模组随其他模组提供。静态检查不阻止开服，也不能保证兼容。文件变动后请重新检查。</p>
    {audit.issues.length > 0 && <Issues audit={audit} onFind={!audit.skipped && audit.recognized === audit.scanned ? onFind : undefined} />}
  </div>;
}

const pageSize = 6;

const runtimeIds = new Set(["java", "minecraft", "fabricloader", "fabric-loader"]);

function Issues({ audit: { issues, issuesTotal }, onFind }: { audit: FabricAudit } & FindDependency) {
  const [page, setPage] = useState(0);
  const [copy, setCopy] = useState<"pending" | "done" | "manual">();
  const heading = useRef<HTMLHeadingElement>(null);
  const offset = page * pageSize;
  const rows = issues.slice(offset, offset + pageSize);
  const truncated = issuesTotal > issues.length;
  const range = rows.length === 1 ? String(offset + 1) : (offset + 1) + "–" + (offset + rows.length);
  const text = issues.map(({ kind, modId, dependency }) =>
    guidance[kind][0] + " · " + modId + (dependency ? " → " + dependency : "")).join("\n");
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
      <h4 ref={heading} tabIndex={-1}>检查详情{issues.length > pageSize && " · 第 " + range + " 项"}</h4>
      <Button disabled={copy === "pending"} onClick={() => void share()}>复制 ID 清单（{issues.length} 项）</Button>
    </div>
    {truncated && <p className="fabric-audit__warning">共 {issuesTotal} 项，仅展示和复制前 {issues.length} 项。调整后请重新检查。</p>}
    {copy === "done" && <p role="status">已复制检查类型和相关 ID。</p>}
    {copy === "manual" && <label><span role="status">剪贴板不可用，请手动复制 ID 清单</span>
      <textarea className="field__input" rows={4} readOnly value={text} onFocus={e => e.currentTarget.select()} />
    </label>}
    <ul aria-label="模组检查项">
      {rows.map(({ kind, modId, dependency, required, found }, i) => <li key={offset + i}>
        <strong data-kind={kind}>{guidance[kind][0]}</strong>
        <div>
          <div className="fabric-audit__ids">
            <span>模组 <code>{modId}</code></span>
            {dependency && <span>{kind === "breaks" ? "冲突对象" : kind === "missing" || kind === "version" ? "前置" : "相关 ID"} <code>{dependency}</code></span>}
          </div>
          {(required || found) && <div className="fabric-audit__ids">
            {required && <span>{kind === "breaks" ? "冲突范围" : "要求"} <code>{required}</code></span>}
            {found && <span>发现 <code>{found}</code></span>}
          </div>}
          <p>{guidance[kind][1]}</p>
          {onFind && kind === "missing" && dependency && dependency !== modId && !runtimeIds.has(dependency) &&
            <Button onClick={() => onFind(dependency)}>查找前置模组</Button>}
        </div>
      </li>)}
    </ul>
    {issues.length > pageSize && <div className="fabric-audit__actions" role="group" aria-label="检查项翻页">
      <Button disabled={page === 0} onClick={() => jump(page - 1)}>上一页</Button>
      <span aria-live="polite">{page + 1} / {Math.ceil(issues.length / pageSize)}</span>
      <Button disabled={offset + pageSize >= issues.length} onClick={() => jump(page + 1)}>下一页</Button>
    </div>}
  </>;
}
