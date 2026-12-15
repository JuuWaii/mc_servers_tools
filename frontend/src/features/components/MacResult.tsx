import { useRef, useState } from "react";
import type { InstanceDetail, MacComponentAudit, MacJar, MacLibraryGroup } from "../../api/types";
import { routeToHash } from "../../app/router";
import { Button } from "../../components/primitives";

const labels = { intelOnly: "仅 Intel", armOnly: "仅 Apple 芯片", both: "两种架构", uncertain: "无法确认" };
const groups = Object.keys(labels) as MacLibraryGroup[];
const count = (n: number, max = 300_000) => Number.isSafeInteger(n) && n >= 0 && n <= max;
const pageSize = 8;

function valid(item: MacJar) {
  const { name, arm, intel, universal, unknown, partial } = item;
  if (name !== null && (typeof name !== "string" || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._+@()[\]-]{0,119}$/u.test(name) || name.includes(".."))) return false;
  if (typeof partial !== "boolean" || ![arm, intel, universal, unknown].every(n => count(n))) return false;
  if (!partial && (unknown || !arm && !intel && !universal)) return false;
  const expected = partial ? "uncertain" : universal || (intel && arm) ? "both" : arm ? "armOnly" : "intelOnly";
  return item.group === expected;
}

// Reject inconsistent summaries before displaying filenames or implying
// complete coverage. The server limits rows but counts all matching archives.
export function macReport(report: MacComponentAudit) {
  const { issues, scanned, recognized, skipped, issuesTotal, totals, incomplete } = report;
  if (![scanned, recognized, skipped, issuesTotal].every(n => count(n, 512)) ||
      recognized + skipped !== scanned || issuesTotal > recognized || typeof incomplete !== "boolean" ||
      !Array.isArray(issues) || issues.length !== Math.min(100, issuesTotal) || !issues.every(valid) ||
      !groups.every(k => count(totals[k], issuesTotal) && totals[k] >= issues.filter(i => i.group === k).length) ||
      groups.reduce((sum, key) => sum + totals[key], 0) !== issuesTotal ||
      (!incomplete && (skipped || totals.uncertain))) throw new Error("Invalid architecture report");
  return report;
}

function detail(item: MacJar) {
  return [
    item.intel && "Intel x86_64 × " + item.intel, item.arm && "Apple arm64 × " + item.arm,
    item.universal && "通用库 × " + item.universal, item.unknown && "无法识别 × " + item.unknown,
    item.partial && !item.unknown && "内嵌文件未全部读完",
  ].filter(Boolean).join(" · ");
}

export type JavaContext = Pick<InstanceDetail, "id" | "javaBinding" | "javaBindingRunning" | "state">;

function arch(value: string | undefined) {
  if (typeof value !== "string") return null;
  switch (value.toLowerCase()) {
    case "arm64": case "aarch64": return "arm64";
    case "x86_64": case "x64": case "amd64": return "x86_64";
    default: return null;
  }
}

function compare(java: JavaContext | undefined, totals: MacComponentAudit["totals"]) {
  // A changed binding takes effect next time. Never use it to fill a missing
  // launch snapshot or infer the server's architecture from the browser.
  const current = java?.state === "running" ? arch(java.javaBindingRunning?.arch) : null;
  const rebind = java?.javaBinding?.needsRebind;
  const next = rebind ? null : arch(java?.javaBinding?.arch);
  const intel = (current === "arm64" || next === "arm64") && totals.intelOnly;
  const arm = (current === "x86_64" || next === "x86_64") && totals.armOnly;
  return { current, rebind, next, intel, arm };
}

function JavaComparison({ java, match }: { java?: JavaContext; match: ReturnType<typeof compare> }) {
  const { current, rebind, next, intel, arm } = match;
  return <div className="mac-libraries__java">
    <div>
      {java?.state === "running" && <span>运行中 Java <b>{current ?? "架构未知"}</b></span>}
      <span>下次启动 <b>{rebind ? "Java 需重新绑定" : next ?? (java?.javaBinding ? "架构未知" : "未绑定 Java")}</b></span>
      {java?.id && <a href={routeToHash({ kind: "instance", id: java.id, tab: "overview", focus: { kind: "java" } })}>查看 Java 绑定</a>}
    </div>
    {intel ? <p>使用 arm64 时，先核对仅含 Intel 库的 {intel} 个文件，查找 arm64 或通用版。</p> : null}
    {arm ? <p>使用 x86_64 时，先核对仅含 Apple 芯片库的 {arm} 个文件，查找 Intel 或通用版。</p> : null}
    {!current && !next && <p>请先在「概览 → Java 绑定」核对架构，再选择组件版本。</p>}
  </div>;
}

export function MacResult({ audit, java }: { audit: MacComponentAudit; java?: JavaContext }) {
  const { totals, issues, incomplete, scanned, skipped, issuesTotal } = audit;
  const match = compare(java, totals);
  const needsReview = (group: MacLibraryGroup) =>
    !!(group === "armOnly" && match.arm || group === "intelOnly" && match.intel);
  const [filter, setFilter] = useState<MacLibraryGroup | "">("");
  const [page, setPage] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const selected = filter ? issues.filter(item => item.group === filter) : issues;
  const offset = page * pageSize;
  const title = !scanned && !incomplete ? "未找到已启用的 JAR" :
    incomplete ? "部分文件无法确认架构" :
    issuesTotal ? issuesTotal + " 个 JAR 带有 Mac 原生库" : "未发现 Mac 原生库";
  const counts = groups.map(key => ({ key, size: issues.filter(i => i.group === key).length })).filter(v => v.size);
  function jump(next: number) {
    setPage(next);
    heading.current?.focus();
    heading.current?.scrollIntoView?.({ block: "nearest" });
  }

  return <div className="fabric-audit__result mac-libraries">
    <div role="status">
      <strong>{title}</strong>
      <p>已检查 {scanned} 个 JAR，跳过 {skipped} 个。手动放入的文件也在检查范围内。</p>
    </div>
    {incomplete && <p className="fabric-audit__warning">检查不完整。过大、损坏、包含链接或嵌套过深的文件可能未查全。</p>}
    {!!issuesTotal && <JavaComparison java={java} match={match} />}
    <details>
      <summary>这些结果能说明什么？</summary>
      <p>只查看 JAR 及一层内嵌 JAR 中的 .dylib 和 .jnilib。两种架构可能来自功能不同的库。检查不会运行组件，无法确定 Java 实际加载了哪些库，也不能确认系统提示的来源。</p>
    </details>
    {issues.length > 0 && <>
      <div className="fabric-audit__bar">
        <h4 tabIndex={-1} ref={heading}>文件名（省略 .jar）{selected.length > pageSize && " · 第 " + (offset + 1) + "–" + Math.min(offset + pageSize, selected.length) + " 项"}</h4>
      </div>
      {issuesTotal > issues.length && <p className="fabric-audit__warning">共 {issuesTotal} 个文件，仅列出前 {issues.length} 个。优先显示仅含 Intel 库的文件。</p>}
      {counts.length > 1 && <div role="group" className="mac-libraries__groups" aria-label="按原生库架构筛选">
        {[{ key: "" as const, size: issues.length }, ...counts].map(({ key, size }) =>
          <button type="button" key={key} aria-pressed={filter === key}
            onClick={() => { setFilter(key); setPage(0); }}>
            {key ? labels[key] : "全部"} <b>{size}</b>
          </button>)}
      </div>}
      <ul aria-label="Mac 原生库">
        {selected.slice(offset, offset + pageSize).map((item, i) =>
          <li key={offset + i}>
            <strong data-kind={needsReview(item.group) ? "review" : "neutral"}>{labels[item.group]}</strong>
            <div><code>{item.name ?? "文件名已隐藏"}</code><p>{detail(item)}</p></div>
          </li>)}
      </ul>
      {selected.length > pageSize && <div className="fabric-audit__actions" role="group" aria-label="原生库翻页">
        <Button disabled={page === 0} onClick={() => jump(page - 1)}>上一页</Button>
        <span aria-live="polite">{page + 1} / {Math.ceil(selected.length / pageSize)}</span>
        <Button disabled={offset + pageSize >= selected.length} onClick={() => jump(page + 1)}>下一页</Button>
      </div>}
    </>}
  </div>;
}
