import { ApiError } from "../../api/errors";
import { sourceIds, type DownloadSource } from "../../api/source-checks";
import { labels } from "./sourceLabels";

const steps = {
  versions: "版本目录", version: "版本详情", builds: "构建列表", build: "构建详情",
  loaders: "加载器列表", installers: "安装器列表", releases: "Java 发行信息", checksum: "安装器校验文件",
} as const;
const modrinthSteps = { search: "搜索结果", project: "项目资料", versions: "版本清单" } as const;
const advice = {
  timeout: "等待响应超时。请确认网络稳定后重试。",
  network: "连接或读取中断。请检查网络和代理设置。",
  dns: "无法解析来源地址。请检查本机网络和 DNS 设置。",
  tls: "无法验证 HTTPS 证书。请核对系统时间和代理设置，保留证书验证。",
  policy: "本次请求未通过来源安全检查。请核对本机网络和代理设置。",
  invalid: "返回内容未通过核验。请稍后重新读取，或核对所选版本。",
};

function httpHint(status: number) {
  const guidance = status === 404 ? "请核对所选版本或构建是否仍可用。" :
    status === 429 ? "请求过于频繁，请稍后重试。" :
    status === 503 ? "服务暂时不可用，请稍后重试。" : "请稍后重新读取。";
  return "上游返回 HTTP " + status + "。" + guidance;
}

export type CatalogFeedback = {
  name: string; step: string; hint: string; wait: number; probe?: DownloadSource;
};

// Only named endpoints can be tested. Never send a URL or an error string to
// the checker. A local HTTP 502 does not mean the provider returned HTTP 502.
export function catalogFeedback(error: unknown): CatalogFeedback | null {
  if (!(error instanceof ApiError) || !error.details || [401, 403].includes(error.status)) return null;
  return describeCatalog(error.details);
}

// A failed prerequisite read can also be reported inside a successful plan.
// The plan does not carry an HTTP error status for the local API.
export function describeCatalog(details: Record<string, unknown>): CatalogFeedback | null {
  const { source, step, reason, upstreamStatus: status, retryAfterMs: wait } = details;
  if (typeof source !== "string" || typeof step !== "string") return null;
  const allowed = source === "modrinth" ? modrinthSteps : steps;
  if (!Object.hasOwn(allowed, step)) return null;
  const probe = sourceIds.find(id => id === source);
  const name = probe ? labels[probe][0] : source === "folia" ? "Folia" : source === "purpur" ? "Purpur" : null;
  if (!name || typeof reason !== "string") return null;
  const title = source === "adoptium" && step === "checksum" ? "GitHub 上的 Java 校验文件" : (allowed as Record<string, string>)[step]!;
  if (reason === "http") {
    if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599 || status === 200) return null;
    if (wait !== undefined && (![429, 503].includes(status) || typeof wait !== "number" || !Number.isSafeInteger(wait) || wait <= 0)) return null;
    return { name, step: title, hint: httpHint(status), wait: wait ?? (source === "modrinth" && status === 429 ? 60_000 : 0), probe };
  }
  if (!Object.hasOwn(advice, reason) || status !== undefined || wait !== undefined) return null;
  return { name, step: title, hint: advice[reason as keyof typeof advice], wait: 0, probe };
}
