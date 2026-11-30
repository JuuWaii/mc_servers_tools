import { useLayoutEffect } from "react";
import { parseHash } from "../../app/router";

export const INSTANCE_MENU_EVENT = "mc001-instance-menu-action";
export type InstanceMenuAction = "overview" | "players" | "logs" | "tasks" | "returnTask" | "core" | "java" | "properties";

type Context = { instanceId: string; name: string; actions: InstanceMenuAction[] };
type MenuWindow = Window & {
  webkit?: { messageHandlers?: { setInstanceMenuContext?: { postMessage(context: Context | null): Promise<boolean> } } };
};

export function useInstanceMenu(
  instanceId: string | undefined,
  name: string | undefined,
  actions: InstanceMenuAction[],
  perform: (action: InstanceMenuAction) => void,
): boolean {
  const bridge = (window as MenuWindow).webkit?.messageHandlers?.setInstanceMenuContext;
  const supported = typeof bridge?.postMessage === "function";
  const actionList = actions.join(",");

  useLayoutEffect(() => {
    if (!supported || !bridge || !instanceId || name === undefined) return;
    const available = actionList ? actionList.split(",") as InstanceMenuAction[] : [];
    const publish = (context: Context | null) => {
      void bridge.postMessage(context).catch(() => {});
    };
    publish({ instanceId, name, actions: available });
    return () => publish(null);
  }, [supported, bridge, instanceId, name, actionList]);

  useLayoutEffect(() => {
    if (!supported || !instanceId) return;
    const available = actionList.split(",");
    const onAction = (event: Event) => {
      const detail = (event as CustomEvent<{ instanceId?: string; action?: InstanceMenuAction }>).detail;
      const route = parseHash(window.location.hash);
      if (route.kind === "instance" && route.id === instanceId && detail?.instanceId === instanceId
          && detail.action && available.includes(detail.action)) {
        perform(detail.action);
      }
    };
    window.addEventListener(INSTANCE_MENU_EVENT, onAction);
    return () => window.removeEventListener(INSTANCE_MENU_EVENT, onAction);
  }, [supported, instanceId, actionList, perform]);

  return supported;
}
