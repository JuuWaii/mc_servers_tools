import type { FabricAudit, FabricIssue, PluginAudit, PluginIssue } from "../../api/types";

type Finding = {
  kind: FabricIssue["kind"] | PluginIssue["kind"];
  subject: string;
  dependency?: string;
  required?: string;
  found?: string;
  tips: readonly [string, string];
};

export interface AuditReport extends Omit<FabricAudit, "issues" | "nested"> {
  issues: Finding[];
  nested?: number;
}

function checkCounts(data: FabricAudit | PluginAudit) {
  const { scanned, recognized, skipped, issuesTotal, issues } = data;
  if (![scanned, recognized, skipped, issuesTotal].every(n => Number.isSafeInteger(n) && n >= 0) ||
      recognized + skipped !== scanned || typeof data.incomplete !== "boolean" ||
      !Array.isArray(issues) || issues.length > 100 || issues.length > issuesTotal ||
      (issuesTotal > 0 && (!issues.length || !scanned))) throw new Error();
}

const fabricTips = {
  missing: ["未找到前置", "先核对前置 ID 和提供该 ID 的模组，再查作者支持的版本。"],
  version: ["版本不符", "对照要求核实游戏、加载器、Java 或前置模组的版本。"],
  duplicate: ["重复 ID", "核对同一 ID 的多个来源和版本，先备份再调整。"],
  breaks: ["声明不兼容", "核对双方的兼容说明，避开指定的冲突范围。"],
  "client-only": ["仅客户端", "服务端通常不会加载它，请核对玩家端是否需要。"],
  uncertain: ["无法判断", "请核对作者说明和实际版本，暂不能确认是否兼容。"],
} as const satisfies Record<FabricIssue["kind"], readonly [string, string]>;

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{1,63}$/.test(value);
}

// Only display bounded version expressions. Clipboard output is stricter and
// contains static labels and validated Fabric IDs only, never version strings.
function version(value: unknown) {
  return typeof value === "string" && value.length <= 128 && /^[a-zA-Z0-9.*+_~^<>=|, -]+$/.test(value) &&
    /[a-zA-Z0-9*]/.test(value) && !value.includes("..") ? value : undefined;
}

export function fabricReport(data: FabricAudit): AuditReport {
  const { scanned, recognized, skipped, nested, issuesTotal, issues } = data;
  checkCounts(data);
  if (!Number.isSafeInteger(nested) || nested < 0) throw new Error();
  let incomplete = data.incomplete || skipped > 0 || recognized < scanned;
  const checked = issues.map(({ kind, modId, dependency, required, found }) => {
    if (typeof kind !== "string" || !Object.hasOwn(fabricTips, kind) || !validId(modId) ||
        (dependency !== undefined && !validId(dependency))) throw new Error();
    const range = version(required), actual = version(found);
    if (kind === "uncertain" || range !== required || actual !== found) incomplete = true;
    return { kind, subject: modId, tips: fabricTips[kind], dependency, required: range, found: actual };
  });
  return { scanned, recognized, skipped, nested, issuesTotal, incomplete, issues: checked };
}

const pluginTips = {
  missing: ["未找到前置", "按作者说明核对所需插件，避免重复安装。"],
  duplicate: ["名称重复", "请检查是否同时启用了同一插件的多个版本。先备份，再禁用多余的文件。"],
  cycle: ["循环依赖", "有关插件相互依赖，请核对作者建议搭配的版本和加载顺序。"],
  folia: ["未声明支持 Folia", "请向作者核实 Folia 支持，使用明确支持该服务端的版本。"],
  uncertain: ["无法判断", "部分声明无法确认，请查看项目说明和启动日志。"],
} as const satisfies Record<PluginIssue["kind"], readonly [string, string]>;

function pluginName(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_.-]{1,64}$/.test(value) &&
    !value.includes("..") && /[a-zA-Z0-9]/.test(value);
}

export function pluginReport(data: PluginAudit): AuditReport {
  const { scanned, recognized, skipped, issuesTotal, issues } = data;
  checkCounts(data);
  let incomplete = data.incomplete || skipped > 0 || recognized < scanned;
  const checked = issues.map(({ kind, plugin, dependency }) => {
    if (typeof kind !== "string" || !Object.hasOwn(pluginTips, kind) || !pluginName(plugin) ||
        ((dependency !== undefined || kind === "missing") && !pluginName(dependency))) throw new Error();
    if (kind === "uncertain") incomplete = true;
    return { kind, subject: plugin, tips: pluginTips[kind], dependency };
  });
  return { scanned, recognized, skipped, issuesTotal, incomplete, issues: checked };
}
