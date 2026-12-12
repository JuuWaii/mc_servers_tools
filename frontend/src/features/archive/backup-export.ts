import type { ApiClient } from "../../api/client";

type BackupRequest = { instanceId: string; backupId: string };
type NativeReply = { state: "saved" | "cancelled" | "error"; reason?: string };
type BackupHost = Window & { webkit?: { messageHandlers?: {
  saveBackupArchive?: { postMessage(request: BackupRequest): Promise<NativeReply> };
} } };

const SAVE_ERRORS: Record<string, string> = {
  BACKUP_SAVE_BUSY: "当前已有保存窗口或其他桌面操作正在进行。",
  BACKUP_DAEMON_UNAVAILABLE: "无法连接本机后台，请重新打开控制台后再试。",
  BACKUP_DESTINATION_EXISTS: "该位置已有同名文件，请换一个文件名。",
  BACKUP_DESTINATION_UNAVAILABLE: "无法写入所选位置，请选择可写的文件夹。",
  BACKUP_SAVE_INSUFFICIENT_SPACE: "所选位置的可用空间不足。",
  BACKUP_UNAVAILABLE: "当前备份无法下载，请刷新备份列表后再试。",
  BACKUP_RESPONSE_INVALID: "后台响应未通过备份文件校验。",
  BACKUP_TRANSFER_FAILED: "备份传输未完成，请重试。",
};

export async function exportBackup(api: ApiClient, instanceId: string, backupId: string): Promise<"saved" | "cancelled" | "browser"> {
  const bridge = (window as BackupHost).webkit?.messageHandlers?.saveBackupArchive;
  if (typeof bridge?.postMessage === "function") {
    const result = await bridge.postMessage({ instanceId, backupId });
    if (result?.state === "saved" || result?.state === "cancelled") return result.state;
    throw new Error(SAVE_ERRORS[result?.reason ?? ""] ?? "未能保存备份，请重新选择保存位置后再试。");
  }

  const blob = await api.downloadBackup(instanceId, backupId);
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  try {
    link.href = url;
    link.download = `mc001-backup-${backupId}.tar.gz`;
    document.body.appendChild(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
  return "browser";
}
