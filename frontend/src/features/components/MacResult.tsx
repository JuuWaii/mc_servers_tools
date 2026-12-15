import { useRef, useState } from "react";
import type { MacComponentAudit, MacJar, MacLibraryGroup } from "../../api/types";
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

export function MacResult({ audit }: { audit: MacComponentAudit }) {
  const { totals, issues, incomplete, scanned, skipped, issuesTotal } = audit;
  const [filter, setFilter] = useState("");
  const [page, setPage] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const selected = filter ? issues.filter(item => item.group === filter) : issues;
  const offset = page * pageSize;
  const title = !scanned && !incomplete ? "未找到已启用的 JAR" :
    totals.intelOnly ? totals.intelOnly + " 个 JAR 仅发现 Intel 原生库" :
    incomplete ? "部分文件无法确认架构" :
    issuesTotal ? "已检查的 JAR 中没有仅含 Intel 库的文件" : "未发现 Mac 原生库";
  function jump(next: number) {
    setPage(next);
    heading.current?.focus();
    heading.current?.scrollIntoView?.({ block: "nearest" });
  }

  return <div className="fabric-audit__result mac-libraries">
    <div role="status">
      <strong>{title}</strong>
      <p>检查 {scanned} 个 JAR · 跳过 {skipped} 个 · 仅 Apple 芯片 {totals.armOnly} 个 · 两种架构 {totals.both} 个</p>
    </div>
    {incomplete && <p className="fabric-audit__warning">检查不完整。文件过大、损坏、包含链接或嵌套过深时，可能遗漏原生库。</p>}
    {totals.intelOnly > 0 && <p className="fabric-audit__warning">在 Apple 芯片上使用 arm64 Java 时，请向组件作者查找 arm64 或通用版本。</p>}
    {totals.armOnly > 0 && <p>使用 Intel 版 Java 时，请检查仅含 Apple 芯片原生库的组件是否提供 x86_64 版本。</p>}
    <p>只查看 JAR 及一层内嵌 JAR 中的 .dylib 和 .jnilib。打包在一起的库可能用途不同，不能据此判断实际加载情况或确定系统提示的来源。</p>
    {issues.length > 0 && <>
      <div className="fabric-audit__bar">
        <h4 tabIndex={-1} ref={heading}>文件名（省略 .jar）{selected.length > pageSize && " · 第 " + (offset + 1) + "–" + Math.min(offset + pageSize, selected.length) + " 项"}</h4>
        {issues.length > pageSize && <select className="field__input" aria-label="按原生库架构筛选" value={filter}
          onChange={event => { setFilter(event.target.value); setPage(0); }}>
          <option value="">全部（{issues.length}）</option>
          {groups.map(key => {
            const n = issues.filter(item => item.group === key).length;
            return n ? <option key={key} value={key}>{labels[key]}（{n}）</option> : null;
          })}
        </select>}
      </div>
      {issuesTotal > issues.length && <p className="fabric-audit__warning">共 {issuesTotal} 个文件，仅列出前 {issues.length} 个。优先显示仅含 Intel 库的文件。</p>}
      <ul aria-label="Mac 原生库">
        {selected.slice(offset, offset + pageSize).map((item, i) =>
          <li key={offset + i}>
            <strong data-kind={item.group}>{labels[item.group]}</strong>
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
