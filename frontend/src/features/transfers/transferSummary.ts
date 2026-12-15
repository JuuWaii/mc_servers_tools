import { importTaskHint } from "./importTaskHint";
import type { Transfer } from "./types";

const names: Record<string, string> = {
  "core.fabric.prepare": "Fabric · 原版服务端",
  "core.install": "安装服务端核心", "core.library.download": "下载服务端核心",
  "core.installer.install": "安装加载器", "core.installer.download": "下载加载器",
  "runtime.library.install": "下载 Java", "runtime.provision": "配置 Java",
  "components.install": "安装组件", "components.upgrade": "更新组件", "import.commit": "导入整合包",
};

export function transferTitle({ kind }: Pick<Transfer, "kind">) {
  return Object.hasOwn(names, kind) ? names[kind] : "下载文件";
}

export function transferContext(item: Pick<Transfer, "kind" | "instanceName">) {
  return item.instanceName || (item.kind === "import.commit" ? "新实例" : "全局资源库");
}

export function transferHint(item: Pick<Transfer, "id" | "kind">, saved = false) {
  return saved || item.kind === "import.commit" ? importTaskHint(item.id) : "";
}

export function size(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + " KiB";
  if (bytes < 1024 ** 3) return (bytes / 1024 ** 2).toFixed(1) + " MiB";
  return (bytes / 1024 ** 3).toFixed(2) + " GiB";
}

export function measured(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function reassignmentNote({ reassignedSegments: count }: Transfer) {
  return measured(count) && count > 0 ? "已向空闲连接分配 " + count + " 段" : undefined;
}

// Only a measured overlap on an actual handoff can explain this part of the traffic.
// A resumed file may have fewer received bytes than its size despite such an overlap.
export function handoffBytes({ receivedBytes, reassignedSegments, handoffOverlapBytes }: Transfer) {
  return measured(reassignedSegments) && reassignedSegments > 0 && measured(receivedBytes) &&
    measured(handoffOverlapBytes) && handoffOverlapBytes > 0 && handoffOverlapBytes <= receivedBytes
    ? handoffOverlapBytes : undefined;
}

// A resumed offset may include data written earlier within this operation.
export function resumedAt(item: Transfer) {
  if (item.kind !== "core.library.download" && item.kind !== "runtime.library.install") return;
  const bytes = item.resumedBytes;
  if (measured(bytes) && bytes > 0 && measured(item.total) && bytes <= item.total && bytes <= item.bytes) return bytes;
}

export function elapsed(ms: number) {
  const seconds = Math.floor(ms / 1000);
  if (!seconds) return "不足 1 秒";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return [hours ? hours + " 小时" : "", minutes ? minutes + " 分" : "",
    seconds % 60 ? seconds % 60 + " 秒" : ""].filter(Boolean).join(" ");
}
