// Instance task summaries carry codes only. Use the same safe wording in the
// core panel, including when connected to a backend that returns raw exit text.
const installerStages: Record<string, string> = {
  download: "正在下载官方安装器",
  downloading: "正在下载 Mojang 原版服务端",
  "verifying-installer": "正在校验安装器和 Java",
  installing: "正在运行官方安装器并准备依赖，可能需要几分钟",
  "checking-libraries": "正在校验依赖和启动文件",
  publishing: "正在写入服务端文件",
  installed: "正在完成核心安装",
};

export function installerStage(kind: string, phase?: string | null) {
  if (kind === "core.installer.download" && phase === "download") return installerStages.download;
  if (kind !== "core.installer.install") return null;
  return phase && Object.hasOwn(installerStages, phase) ? installerStages[phase] : "正在准备官方安装器";
}

export function libraryCountLabel(counts?: { completed?: number; total?: number; reused?: number }) {
  const { completed, total, reused } = counts ?? {};
  if (completed == null || total == null || reused == null ||
      ![completed, total, reused].every(Number.isSafeInteger) ||
      total <= 0 || completed > total || reused < 0 || reused > completed) return null;
  return `已校验 ${completed} / ${total} 项` + (reused > 0 ? ` · 复用缓存 ${reused} 项` : "");
}

const failures: Record<string, string> = {
  INSTALLER_DEPENDENCY_DOWNLOAD_FAILED: "安装器未能下载依赖。请检查网络和依赖源可用性，稍后再确认安装。",
  INSTALLER_NETWORK_FAILED: "安装器连接依赖源失败。请检查网络、域名解析和代理，恢复后再确认安装。",
  INSTALLER_TLS_FAILED: "无法验证安全连接。请检查系统时间、Java 证书和代理，勿关闭证书校验。",
  INSTALLER_DISK_FULL: "安装空间不足。请释放数据目录所在磁盘的空间，再确认安装。",
  INSTALLER_PERMISSION_DENIED: "安装器文件访问受限。请检查数据目录写入权限，保留系统安全限制。",
  INSTALLER_TIMEOUT: "安装器运行超过 10 分钟。请检查网络和系统负载，再确认安装。",
  INSTALLER_SANDBOX_UNAVAILABLE: "无法隔离运行安装器。请检查 macOS 安全策略。",
  INSTALLER_SPAWN_FAILED: "无法启动安装器。请检查绑定的 Java 和系统执行权限。",
  INSTALLER_INTEGRITY_FAILED: "安装文件校验失败。请重新获取官方计划并核对构建。",
  INSTALLER_JAVA_REQUIRED: "请重新核对 Java 绑定，更新安装计划。",
  INSTALLER_INSTANCE_MISMATCH: "实例的核心或游戏版本不匹配，请重新选择实例。",
  INSTALLER_PLAN_STALE: "安装器与计划不一致，请重新生成安装计划。",
  INSTALLER_LAYOUT_CHANGED: "安装文件发生变化。请检查数据目录是否有其他程序正在写入。",
  INSTALLER_LAYOUT_INVALID: "安装产物校验未通过。请核对官方构建和版本。",
  INSTALLER_TARGET_OCCUPIED: "已有核心或安装文件，请先检查实例当前的核心状态。",
  INSTALLER_TARGET_UNSAFE: "安装目录未通过安全检查。请检查目录是否变更或存在链接。",
  INSTALLER_RECOVERY_REQUIRED: "安装写入未完成。请保留实例目录并检查已有文件，暂勿重试。",
  INSTALLER_INTERRUPTED: "安装器运行中断。请先核对当前核心和任务结果。",
  INSTALLER_EXECUTION_FAILED: "安装器未正常完成，原因未确定。请核对 Java、核心版本和磁盘空间，再确认安装。",
  INSTANCE_RUNNING: "请先正常停服，再确认安装。",
};

export function installerFailure(kind: string, code?: string | null) {
  if (kind !== "core.installer.install") return null;
  if (code && Object.hasOwn(failures, code)) return failures[code];
  if (["HASH_MISMATCH", "SIZE_MISMATCH", "RANGE_INVALID", "PARTIAL_INVALID"].includes(code ?? "")) return failures.INSTALLER_INTEGRITY_FAILED;
  if (["NETWORK_ERROR", "HTTP_ERROR", "DNS_FAILED", "TIMEOUT", "DOWNLOAD_FAILED"].includes(code ?? "")) {
    return "下载官方安装器失败。请检查网络和官方来源，稍后重新生成计划。";
  }
  if (["LOCK_TIMEOUT", "INSTANCE_BUSY", "LOCK_UNAVAILABLE"].includes(code ?? "")) return "实例暂时无法写入，请等待其他任务完成再试。";
  return "核心准备失败。请核对实例状态、Java 和数据目录，再生成安装计划。";
}
