import type { JavaBinding, RuntimeRecord, StartupEligibility } from "../../api/types";

// The catalog can supply a detailed reason. Older binding responses may
// omit it and return only a failure code with the instance startup checks.
export function javaRebindMessage(runtime?: JavaBinding | RuntimeRecord | null, checks?: StartupEligibility["checks"]) {
  if (runtime?.rebindReason?.trim()) return runtime.rebindReason.trim();
  const failure = checks?.find(check => check.code === "JAVA_BINDING_READY" && !check.ok);
  if (failure?.reasonCode === "JAVA_NATIVE_ARCH_REQUIRED") {
    return "当前 Java 与服务器 Mac 的架构不匹配。请查找适用的官方 Java，再下载并绑定本机原生版本。";
  }
  if (failure?.reasonCode === "JAVA_SYSTEM_BINDING_REQUIRES_REBIND") {
    return "旧绑定指向系统 Java 入口。请绑定适用的官方 Java，或重新登记具体的 JDK 后绑定。";
  }
  return runtime?.needsRebind
    ? "该 Java 不再适合启动实例。请获取与服务器 Mac 架构匹配的 Java，再到实例中重新绑定。"
    : null;
}
