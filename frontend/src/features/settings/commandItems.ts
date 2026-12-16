import type { InstanceSummary, Meta } from "../../api/types";
import { LIBRARY_SECTIONS, TAB_IDS, type Route, type TabId } from "../../app/router";
import { LIBRARY_TITLES } from "../library/library-sections";
import { TAB_LABEL, canOpenTab } from "../instances/instanceTabs";
import { coreName, instanceText, searchText, words } from "../instances/instanceSearch";

export interface CommandItem {
  id: string;
  label: string;
  hint: string;
  route: Route;
  keywords?: string;
  destination?: string;
  port?: number;
}

type Section = {
  label: string;
  aliases: string[];
  tab: TabId;
  focus?: "prepare" | "client" | "logs" | "java" | "memory" | "core";
};

const aliases: Record<TabId, string[]> = {
  overview: ["概览", "overview"],
  console: ["玩家", "终端", "控制台", "console"],
  components: ["模组", "插件", "mod", "mods", "plugin"],
  config: ["配置文件"],
  properties: ["属性", "server.properties"],
  archive: ["备份", "世界", "backup"],
  tasks: ["任务记录", "task"],
};

function destinations(meta: Meta) {
  const caps = meta.capabilities;
  const options: Section[] = TAB_IDS.filter(tab => canOpenTab(meta, tab)).map(tab => ({
    tab, label: TAB_LABEL[tab], aliases: aliases[tab],
  }));
  if (meta.canOperateInstances) options.push({
    tab: "overview", focus: "client", label: "客户端", aliases: ["玩家客户端", "客户端包", "客户端导出", "导出", "client", "mrpack"],
  });
  if (caps.logs) options.push({ tab: "console", focus: "logs", label: "日志", aliases: ["log", "logs"] });
  if (caps.javaBinding) options.push({ tab: "overview", focus: "java", label: "Java 绑定", aliases: ["java", "绑定"] });
  if (caps.core?.plan) options.push({ tab: "overview", focus: "core", label: "核心安装", aliases: ["核心", "core"] });
  if (caps.instanceMemory) options.push({ tab: "overview", focus: "memory", label: "内存设置", aliases: ["内存", "memory"] });
  if (caps.startupEligibility) options.push({
    tab: "overview", focus: "prepare", label: "开服准备", aliases: ["启动", "协议", "eula"],
  });
  return options;
}

function sectionItem(row: InstanceSummary, command: CommandItem, section: Section): CommandItem | undefined {
  if (section.focus === "prepare" && row.state !== "stopped" && row.state !== "crashed") return;
  const { focus, tab } = section;
  return {
    ...command, id: command.id + "-" + (focus ?? tab), destination: section.label,
    route: { kind: "instance", id: row.id, tab, ...(focus && { focus: { kind: focus } }) },
  };
}

function pages(meta: Meta) {
  const base: CommandItem[] = [
    { id: "nav-transfers", label: "下载中心", hint: "页面", keywords: "传输 队列 download", route: { kind: "transfers" } },
    { id: "nav-instances", label: "实例概览", hint: "页面", route: { kind: "instances" } },
    ...LIBRARY_SECTIONS.map((section): CommandItem => ({ id: `nav-${section}`, label: LIBRARY_TITLES[section], hint: "资源库", route: { kind: "library", section } })),
    { id: "nav-settings", label: "设置", hint: "页面", route: { kind: "settings" } },
  ];
  if (meta.capabilities.marketplace) base.push({ id: "nav-market", label: "资源市场", hint: "资源库", route: { kind: "marketplace" } });
  const ai = meta.capabilities.ai;
  if (ai?.overlay || ai?.rollbackFile || (ai?.planFile && ai.applyFile)) {
    base.push({ id: "nav-ai", label: "汉化（AI）", hint: "工具", route: { kind: "ai" } });
  }
  return base;
}

export function commandIndex(meta: Meta, instances: InstanceSummary[], currentId?: string) {
  const rows = instances.map(row => {
    const action: CommandItem = {
      id: "instance-" + row.id, label: row.name, port: row.port ?? undefined,
      hint: coreName(row) + " · " + row.mcVersion,
      route: { kind: "instance", id: row.id, tab: "overview" },
    };
    return { row, action, text: instanceText(row) };
  });
  return { rows, sections: destinations(meta), pages: pages(meta), current: rows.find(x => x.row.id === currentId) };
}

type Index = ReturnType<typeof commandIndex>;

export function findCommands(index: Index, query: string): CommandItem[] {
  const terms = words(query);
  const results: CommandItem[] = [];
  const matches = (text: string) => terms.every(term => text.includes(term));
  const { current, sections, rows } = index;

  // An exact destination word can refine any visible server, in either
  // order. Do not generate every possible action for every row at startup.
  const target = sections.find(section => terms.some(term => section.label === term || section.aliases.includes(term)));
  const rest = target ? terms.filter(term => term !== target.label && !target.aliases.includes(term)) : [];
  const navigation = index.pages.filter(item =>
    matches(searchText([item.label, item.hint, item.keywords].join(" "))));
  if (terms.length) results.push(...navigation);
  if (target) {
    for (const option of rows) {
      if (!rest.every(term => option.text.includes(term))) continue;
      const entry = sectionItem(option.row, option.action, target);
      if (!entry) continue;
      if (option === current) results.unshift(entry);
      else results.push(entry);
    }
  } else if (current) {
    for (const section of sections) {
      const label = searchText([section.label, ...section.aliases].join(" "));
      if (terms.length && (!terms.some(term => label.includes(term)) || !matches(current.text + " " + label))) continue;
      const entry = sectionItem(current.row, current.action, section);
      if (entry) results.push(entry);
    }
  }

  const servers = terms.length ? rows.filter(option => matches(option.text + " 实例")) : rows;
  for (const option of servers) results.push(option.action);
  // A unique server match keeps Enter on its overview and lists the
  // available destinations below it, without loading any instance detail.
  if (terms.length && servers.length === 1 && !target) {
    const option = servers[0]!;
    for (const section of sections) {
      if (section.tab === "overview" && !section.focus) continue;
      const entry = sectionItem(option.row, option.action, section);
      if (entry && !results.some(item => item.id === entry.id)) results.push(entry);
    }
  }
  if (!terms.length) results.push(...navigation);
  return results;
}
