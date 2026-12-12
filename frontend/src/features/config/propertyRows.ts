import type { ServerProperty, ServerPropertyDefinition } from "../../api/types";
import type { PropertyDraft } from "./drafts";

const quick = ["online-mode", "gamemode", "max-players", "difficulty", "motd"];
const common = [...quick, "white-list", "pvp", "view-distance", "simulation-distance", "level-name"];
export const groups = ["常用设置", "玩家与权限", "世界与玩法", "网络与服务", "运行与性能", "资源与扩展"] as const;

function groupFor(key: string) {
  if (common.includes(key)) return groups[0];
  if (/^(player-|op-|function-|enforce-|allow-flight|hide-|chat-|command-|text-filtering|broadcast-|enable-code)/.test(key)) return groups[1];
  if (/^(level-|world-|spawn-|max-world|max-build|generate-|generator-|hardcore|allow-nether|force-|enable-command)/.test(key)) return groups[2];
  if (/^(server-|query\.|rcon\.|enable-|management-|prevent-|accept-|network-|rate-|status-|log-ips)/.test(key)) return groups[3];
  if (/^(max-|debug|pause-|region-|sync-|use-native|entity-|snooper-)/.test(key)) return groups[4];
  return groups[5];
}

export function validValue(value: string, field?: ServerPropertyDefinition) {
  if (value.includes("\0") || value.length > 8192) return false;
  if (field?.type === "integer") {
    const number = Number(value);
    return /^[+-]?\d+$/.test(value) && Number.isSafeInteger(number) && number >= (field.min ?? number) && number <= (field.max ?? number);
  }
  if (field?.type === "boolean") return value === "true" || value === "false";
  if (field?.type === "enum" && !field.custom) return Boolean(field.options?.some(option => option.value === value));
  return true;
}

export function propertyRows({ base, edits, additions }: PropertyDraft) {
  const catalog = new Map(base.catalog.map(field => [field.key, field]));
  const existing = new Set(base.properties.map(row => row.key));
  function describe(key: string, source?: ServerProperty) {
    const field = catalog.get(key);
    const label = key === "online-mode" ? "正版验证" : source?.label ?? field?.label ?? "扩展属性";
    const aliases = key === "max-players" ? "人数 人数上限" : key === "online-mode" ? "登录 账号 正版认证" : "";
    const search = [key, label, field?.label, aliases].join(" ").toLowerCase();
    const staged = source ? edits[source.line] : Object.hasOwn(additions, key) ? additions[key] : undefined;
    const status = !source ? staged === undefined ? "未写入" : "待添加"
      : staged === null ? "待移除" : staged !== undefined && source.value !== staged ? "已改" : "";
    const value = staged ?? source?.value ?? "";
    const changed = !!status && status !== "未写入";
    return { source, field, key, value, label, status, search, changed, group: groupFor(key),
      invalid: changed && staged !== null && !validValue(value, field) };
  }
  const rows = base.properties.map(row => describe(row.key, row));
  for (const key of Object.keys(additions)) rows.push(describe(key));
  for (const key of quick) {
    const field = catalog.get(key);
    if (field && !field.managed && !existing.has(key) && !Object.hasOwn(additions, key)) rows.push(describe(key));
  }
  rows.sort((a, b) => common.indexOf(a.key) - common.indexOf(b.key));
  return { rows, catalog, existing };
}
