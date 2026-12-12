import type { OperationRecord } from "../../api/types";
import { formatBytes } from "../../components/primitives";

const count = (n?: number): n is number => n !== undefined && Number.isSafeInteger(n) && n >= 0;

function bytes(done?: number, total?: number) {
  if (!count(done)) return "";
  return " " + formatBytes(done) + (count(total) && total > 0 && done <= total ? " / " + formatBytes(total) : "");
}

export function installProgress(operation?: OperationRecord) {
  const p = operation?.progress;
  if (operation?.state === "committing" && !p?.phase) return "正在写入安装结果";
  if (!p || p.phase === "queued") return "等待安装";
  const retry = count(p.attempt) && p.attempt > 1 ? ` · 第 ${p.attempt} 次连接` : "";
  switch (p.phase) {
    case "pack-download": return "下载整合包" + bytes(p.bytes, p.total) + retry;
    case "pack-inspect": return "检查整合包清单";
    case "download":
    case "downloading": {
      if (operation.kind !== "import.commit") return "下载组件" + bytes(p.bytes ?? p.done, p.total) + retry;
      const total = count(p.total) && p.total > 0 ? p.total : undefined;
      const done = count(p.done) && (total === undefined || p.done <= total) ? p.done : undefined;
      const files = done === undefined ? "" : ` · 已完成 ${done}${total ? " / " + total : ""} 个文件`;
      // Older servers can retain the archive byte count after switching phases.
      const current = (total === undefined || done !== total) && (count(p.fileTotalBytes) || count(p.attempt))
        && count(p.bytes) ? " · 当前文件" + bytes(p.bytes, p.fileTotalBytes) + retry : "";
      return "下载整合包文件" + files + current;
    }
    case "overrides": return "应用整合包配置";
    case "installing": return "安装组件";
    default: return "正在处理";
  }
}

export function installFailure(code?: string) {
  switch (code) {
    case "TIMEOUT": case "ETIMEDOUT": return "下载超时，请检查网络连接。";
    case "ECONNRESET": case "EPIPE": case "ERR_STREAM_PREMATURE_CLOSE": case "NETWORK_ERROR":
    case "ENETUNREACH": case "EHOSTUNREACH": case "ECONNREFUSED": case "DNS_FAILED": case "EAI_AGAIN":
    case "DOWNLOAD_FAILED": return "下载连接中断，请检查网络。";
    case "HTTP_ERROR": case "RANGE_INVALID": return "下载源未能提供文件。";
    case "HASH_MISMATCH": case "SIZE_MISMATCH": return "文件校验失败，请重新核对来源和版本。";
    case "ENOSPC": case "EDQUOT": return "磁盘空间不足，请先释放空间。";
    case "INSTANCE_RUNNING": case "INSTANCE_NOT_STOPPED": return "请先停止目标实例。";
    default: return "请核对安装条件和任务结果。" + (code && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? `（${code}）` : "");
  }
}
