import { ApiError } from "../../api/errors";
import { createReadWait } from "../readWait";

export type DiscoveryAction = "preview" | "lookup";
export const discoveryWait = { preview: createReadWait(), lookup: createReadWait() };

type Feedback = { message: string; wait?: number };

function duration(ms: unknown) {
  return typeof ms === "number" && Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
}

// The API envelope and the upstream status have different meanings. Only
// present upstream facts when this action produced a complete, known shape.
function diagnostic(error: ApiError, action: DiscoveryAction): Feedback | null {
  const details = error.details;
  if (details?.source !== "modrinth" || details.step !== "files" || details.action !== action) return null;
  const { reason, upstreamStatus: status, retryAfterMs } = details;
  const lookup = action === "lookup";
  if (error.status === 429 && error.code === "RATE_LIMITED") {
    const wait = duration(retryAfterMs);
    const later = wait ? "" : "请稍后重新扫描，方屿不会自动重试。";
    if (reason === "local" && status === undefined) {
      return { message: (lookup ? "本机暂缓了联网识别。可以先用旧包或版本编号补充来源。" :
        "本机扫描次数已达上限。本次没有发送摘要。") + later, wait };
    }
    if (lookup && reason === "http" && (status === 429 || status === 503)) {
      return { message: (status === 429 ? "Modrinth 限制了查询频率（HTTP 429）。" :
        "Modrinth 暂不可用（HTTP 503）。") + later, wait: wait && Math.max(60_000, wait) };
    }
    return null;
  }
  if (error.status !== 502 || error.code !== "NETWORK" || retryAfterMs !== undefined) return null;
  if (reason === "http" && lookup && typeof status === "number" && Number.isInteger(status) &&
    status >= 100 && status <= 599 && ![200, 429, 503].includes(status)) {
    return { message: "Modrinth 返回 HTTP " + status + "。请稍后重新扫描并确认查询。" };
  }
  if (status !== undefined) return null;
  if (!lookup) return reason === "timeout" ?
    { message: "本机扫描超时，尚未发送摘要。请检查磁盘和模组文件后重新扫描。" } : null;
  switch (reason) {
    case "dns": return { message: "无法解析 Modrinth 域名。请检查网络和 DNS 后重新扫描。" };
    case "tls": return { message: "无法验证 Modrinth 的 HTTPS 证书。请检查系统时间和网络后重新扫描。" };
    case "policy": return { message: "Modrinth 的连接地址未通过安全检查。请检查 DNS 和网络设置后重新扫描。" };
    case "timeout": return { message: "模组查询超时。请检查网络或稍后重新扫描，也可改用旧包。" };
    case "network": return { message: "与 Modrinth 的连接失败。请检查网络后重新扫描。" };
    case "invalid": return { message: "Modrinth 的结果无法核对，未填入任何编号。请稍后重新扫描或使用旧包。" };
    default: return null;
  }
}

export function discoveryFeedback(error: unknown, action: DiscoveryAction): Feedback {
  if (error instanceof ApiError) {
    if (error.code === "AUTH_RATE_LIMITED") return { message: "本机登录请求过于频繁，请稍后重新登录。" };
    const known = diagnostic(error, action);
    if (known) return known;
    if (error.status === 429 && error.code === "RATE_LIMITED" && !error.details) {
      return { message: "请求过于频繁，请稍后重新扫描。", wait: duration(error.retryAfterMs) };
    }
  }
  return { message: feedback(error, action === "lookup") };
}

function feedback(err: unknown, online: boolean) {
  if (err instanceof ApiError) {
    if (err.status === 401 || err.status === 403) return "仅限本机管理员。请重新登录后扫描。";
    if (err.status === 429) return "请求过于频繁，请稍后重新扫描。";
    if (err.status === 409 || err.status === 412) {
      switch (err.details?.code) {
        case "BUSY": return "后台正在核对其他清单，请稍后重新扫描。";
        case "DUPLICATE": return "发现重复的模组文件，请在组件页核对后重新扫描。";
        case "VERSION":
        case "LOADER":
        case "CORE": return "请先在实例中核对游戏版本和加载器的安装记录。";
        case "ORIGINAL": return "需要原始整合包。请先恢复原包缓存或在导入收件箱放回原包。";
        case "LIMIT": return "文件大小或数量超出范围，请检查是否有空文件或重复模组。";
        case "UNSAFE": return "请检查 mods 中的链接、嵌套目录和无法读取的文件。";
        case "UNVERIFIED":
        case "SIDE": return "无法核对模组文件。请检查 JAR 是否完整、适配该加载器并可在服务器上使用。";
        case "SOURCE": return "已登记模组的来源无法核对，请先检查组件记录。";
        default: return "清单已变化或预览已失效，请检查模组后重新扫描。";
      }
    }
  }
  return online ? "没有收到可核对的结果。请检查网络后重新扫描，也可使用旧包或版本编号。" :
    "未能读取模组清单。请检查实例的核心、模组文件和来源记录。";
}
