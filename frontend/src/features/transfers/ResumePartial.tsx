import { Dialog } from "../../components/dialog";
import { Button, formatBytes } from "../../components/primitives";
import type { PartialItem, ResumePlan } from "./types";

const sources = new Map([
  ["mojang", "Mojang 原版"], ["paper", "Paper"], ["folia", "Folia"],
  ["purpur", "Purpur"], ["forge", "Forge"], ["neoforge", "NeoForge"],
]);
const digests = new Map([["sha1", 40], ["sha256", 64], ["sha512", 128]]);
const date = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
});

export function resumable(item: PartialItem) {
  return item.bytes > 0 && item.bytes < item.total && (item.resumeKind === "java" || item.resumeKind === "core");
}

// The fingerprint is opaque. Never infer a source, version or request parameter
// from a row label. Only show the public version fields used by the libraries.
export function matchesPartial(plan: ResumePlan, item: PartialItem) {
  if (!resumable(item) || !plan || plan.id !== item.id || plan.kind !== item.resumeKind ||
      plan.bytes !== item.bytes || plan.total !== item.total ||
      !Number.isSafeInteger(plan.expiresAtMs) ||
      typeof plan.fingerprint !== "string" || !plan.fingerprint.trim() ||
      typeof plan.digest !== "string" || digests.get(plan.algorithm) !== plan.digest.length ||
      !/^[a-f0-9]+$/i.test(plan.digest)) return false;
  if (plan.kind === "java") {
    const java = plan.java;
    return plan.core === undefined && !!java && Number.isSafeInteger(java.major) && java.major > 0 &&
      (java.architecture === "arm64" || java.architecture === "x86_64") &&
      typeof java.version === "string" && /^[0-9][a-z0-9.+_-]{0,79}$/i.test(java.version);
  }
  const core = plan.core;
  return plan.java === undefined && !!core && sources.has(core.source) &&
    typeof core.gameVersion === "string" && /^\d{1,4}\.\d{1,4}(?:\.\d{1,4})?$/.test(core.gameVersion) &&
    typeof core.build === "string" && /^\d{1,10}(?:\.\d{1,10}){0,3}$/.test(core.build) &&
    (core.source !== "mojang" || core.gameVersion === core.build);
}

export function PlanIdentity({ plan }: { plan: ResumePlan }) {
  const installer = plan.core?.source === "forge" || plan.core?.source === "neoforge";
  return <span className="resume-identity">
    {plan.kind === "java" ? <>
      <strong>Java {plan.java.major} · {plan.java.version} · {plan.java.architecture}</strong>
      <span>来源 · Eclipse Adoptium / Temurin</span>
    </> : <>
      <strong>Minecraft {plan.core.gameVersion} · 构建 {plan.core.build}</strong>
      <span>来源 · {sources.get(plan.core.source)}{installer && " 官方安装器"}</span>
    </>}
  </span>;
}

function Summary({ plan }: { plan: ResumePlan }) {
  const installer = plan.core?.source === "forge" || plan.core?.source === "neoforge";
  return <div className="resume-review">
    <PlanIdentity plan={plan} />
    <div className="resume-size">
      <div><span>已写 <b>{formatBytes(plan.bytes)}</b> / {formatBytes(plan.total)}</span>
        <span>还需约 <b>{formatBytes(plan.total - plan.bytes)}</b></span></div>
      <progress value={plan.bytes} max={plan.total} aria-label="断点已写比例，尚未校验" />
      <p>已写 {plan.bytes.toLocaleString("zh-CN")} 字节，完成后仍需校验整个文件。</p>
    </div>
    <p>请在 <time dateTime={new Date(plan.expiresAtMs).toISOString()}>{date.format(plan.expiresAtMs)}</time> 前确认。
      {plan.kind === "java" ? "确认后将下载并安装到全局 Java 库" : "确认后将下载到全局核心库"}，不会绑定实例。{installer && "不会运行安装器。"}</p>
    <details>
      <summary tabIndex={0}>查看校验摘要 · {plan.algorithm.toUpperCase().replace("SHA", "SHA-")}</summary>
      <code className="mono">{plan.digest}</code>
    </details>
  </div>;
}

export function ResumePartialDialog({ plan, onClose, onConfirm }: {
  plan?: ResumePlan; onClose: () => void; onConfirm: () => void;
}) {
  return <Dialog open destructive title="核对续传版本" onClose={onClose} footer={<>
    <Button data-cancel="true" onClick={onClose}>取消</Button>
    {plan && <Button variant="primary" onClick={onConfirm}>确认继续下载</Button>}
  </>}>
    {plan ? <Summary plan={plan} /> : <p role="status">正在联网核对来源和版本，尚未开始下载…</p>}
  </Dialog>;
}
