import type { DownloadSource, SourceStatus } from "../../api/source-checks";

export const labels: Record<DownloadSource, [string, string]> = {
  mojang: ["Mojang", "原版游戏版本"],
  paper: ["PaperMC", "Paper 版本目录"],
  fabric: ["Fabric", "支持的游戏版本"],
  forge: ["Forge", "推荐与最新构建"],
  neoforge: ["NeoForge", "Maven 版本目录"],
  modrinth: ["Modrinth", "资源市场搜索"],
  adoptium: ["Adoptium", "Temurin 21 版本"],
};

export type Status = SourceStatus | "busy" | "unknown";
export const messages: Record<Status, [string, string?]> = {
  ok: ["正常"],
  timeout: ["超时", "目录响应较慢，稍后单独重试。"],
  network: ["连接失败", "检查本机网络、DNS 和代理设置。"],
  tls: ["证书异常", "核对系统时间和网络代理，保留证书验证。"],
  "rate-limited": ["来源限流", "暂停请求，等待来源允许重试。"],
  unavailable: ["服务不可用", "来源暂未提供目录，稍后重试。"],
  invalid: ["响应异常", "目录内容无法识别，检查网络登录页或应用更新。"],
  busy: ["请稍候", "本机有检查在进行或刚结束。"],
  unknown: ["未取得结果", "检查与本机后台的连接后重试。"],
};

export const cooldown = 15_000;

export function countdown(ms: number) {
  if (ms <= 60_000) return Math.ceil(ms / 1000) + " 秒";
  if (ms <= 3_600_000) return Math.ceil(ms / 60_000) + " 分钟";
  return ms <= 86_400_000 ? Math.ceil(ms / 3_600_000) + " 小时" : "稍后";
}
