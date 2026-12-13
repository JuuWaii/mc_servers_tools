import type { JavaBinding, RuntimeRecord } from "../../api/types";

// Older managers expose only needsRebind. Don't infer a specific cause from
// the runtime's path or from the browser's architecture.
export function javaRebindMessage(runtime?: JavaBinding | RuntimeRecord | null) {
  if (!runtime?.needsRebind && !runtime?.rebindReason) return null;
  return runtime.rebindReason?.trim() ||
    "该 Java 不再适合启动实例。请获取与服务器 Mac 架构匹配的 Java，再到实例中重新绑定。";
}
