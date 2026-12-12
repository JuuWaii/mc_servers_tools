import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, Meta, StartupEligibility } from "../../api/types";

// The summary and confirmation dialog share one read model. A late response
// must never replace the checks for a different instance or a newer receipt.
export function useStartupCheck(api: ApiClient, instance: InstanceDetail | null, meta: Meta | null) {
  const id = meta?.capabilities.startupEligibility ? instance?.id : undefined;
  const [data, setData] = useState<StartupEligibility | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>();
  const sequence = useRef(0);
  const refresh = useCallback(async () => {
    if (!id) return null;
    const current = ++sequence.current;
    setLoading(true);
    setError(null);
    try {
      const result = await api.getStartupEligibility(id);
      if (current !== sequence.current) return null;
      if (result.instanceId !== id || result.schemaVersion !== 1 || !Array.isArray(result.checks)) {
        throw new Error("启动检查与当前实例不匹配，请刷新。");
      }
      setData(result);
      return result;
    } catch (caught) {
      if (current === sequence.current) { setError(caught); setData(null); }
      return null;
    } finally {
      if (current === sequence.current) setLoading(false);
    }
  }, [api, id]);
  useEffect(() => {
    if (id) void refresh();
    return () => { sequence.current++; };
  }, [refresh, id, instance?.state, instance?.port, instance?.javaBinding?.runtimeId]);
  return { data: id && data?.instanceId === id ? data : null, loading, error, refresh };
}

export type StartupCheck = ReturnType<typeof useStartupCheck>;
export type Repair = "java" | "core" | "memory" | "properties" | "components" | "logs" | "migration" | "tasks";
export type Repairs = Partial<Record<Repair, () => void>>;
export const repairLabel: Record<Repair, string> = {
  java: "配置 Java", core: "准备核心", memory: "调整内存", properties: "查看服务器属性",
  components: "查看组件", logs: "查看启动日志", migration: "检查迁移", tasks: "查看任务",
};

export function repairFor(code: unknown): Repair | null {
  if (typeof code !== "string") return null;
  if (/MEMORY|HEAP/.test(code)) return "memory";
  if (/^(JAVA_|RUNTIME_|INSTALLER_JAVA)/.test(code)) return "java";
  if (/^(CORE_|JAR_)/.test(code)) return "core";
  if (/PORT|^EFFECTIVE_|SERVER_PROPERTIES/.test(code)) return "properties";
  if (/^COMPONENT_/.test(code)) return "components";
  if (/^(MIGRATION_|GENERATION_)/.test(code)) return "migration";
  if (code.startsWith("STORAGE_RESTORE_")) return "tasks";
  if (code === "INSTANCE_BUSY") return "tasks";
  return null;
}
