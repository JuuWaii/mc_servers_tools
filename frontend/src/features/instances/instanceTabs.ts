import type { Meta } from "../../api/types";
import type { TabId } from "../../app/router";

export const TAB_LABEL: Record<TabId, string> = {
  overview: "概览",
  console: "玩家与终端",
  components: "组件",
  config: "配置",
  properties: "服务器属性",
  archive: "存档",
  tasks: "任务",
};

export function canOpenTab(meta: Meta | null, candidate: TabId): boolean {
  if (!meta) return false;
  switch (candidate) {
    case "overview":
      return true;
    case "console":
      return meta.capabilities.logs || meta.capabilities.console;
    case "properties":
      return meta.capabilities.serverProperties === true;
    case "config":
      return meta.capabilities.config === true && meta.capabilities.files === true;
    case "archive":
      return Boolean(meta.capabilities.backups || meta.capabilities.actions?.save || meta.capabilities.schedules?.save);
    case "components":
      return meta.capabilities.components?.list === true;
    case "tasks":
      return meta.capabilities.instanceTasks === true;
    default:
      return false;
  }
}
