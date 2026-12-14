import type { CustomSourceKind } from "../api/custom-sources";

// 轻量 hash 路由（不引入路由库）：浏览器与桌面壳共用；返回/前进可用。
export const TAB_IDS = ["overview", "console", "components", "config", "properties", "archive", "tasks"] as const;
export type TabId = (typeof TAB_IDS)[number];
export type InstanceFocus =
  | { kind: "prepare" | "core" | "java" | "memory" | "client" | "players" | "logs" }
  | { kind: "task"; id: string }
  | { kind: "log"; seq: number };

export const LIBRARY_SECTIONS = ["runtimes", "cores", "sources", "imports", "licenses"] as const;
export type LibrarySection = (typeof LIBRARY_SECTIONS)[number];

export type Route =
  | { kind: "instances" }
  | { kind: "instance"; id: string; tab: TabId; focus?: InstanceFocus }
  | { kind: "library"; section: LibrarySection; instanceId?: string }
  | { kind: "marketplace"; custom?: { kind: CustomSourceKind; instanceId?: string } }
  | { kind: "transfers" }
  | { kind: "settings" }
  | { kind: "ai" };

const OPERATION_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function parseInstanceFocus(tab: TabId, section?: string, position?: string): InstanceFocus | undefined {
  if (tab === "overview" && (section === "prepare" || section === "core" || section === "java" || section === "memory" || section === "client")) return { kind: section };
  if (tab === "console" && section === "players") return { kind: "players" };
  if (tab === "console" && section === "logs") {
    const seq = Number(position);
    return position && /^\d+$/.test(position) && Number.isSafeInteger(seq) && seq > 0 ? { kind: "log", seq } : { kind: "logs" };
  }
  if (tab === "tasks" && section && OPERATION_ID.test(section)) return { kind: "task", id: section.toLowerCase() };
}

function focusPath(tab: TabId, focus?: InstanceFocus): string {
  if (!focus) return "";
  if (tab === "overview" && (focus.kind === "prepare" || focus.kind === "core" || focus.kind === "java" || focus.kind === "memory" || focus.kind === "client")) return `/${focus.kind}`;
  if (tab === "console") {
    if (focus.kind === "log") return `/logs/${focus.seq}`;
    if (focus.kind === "players" || focus.kind === "logs") return `/${focus.kind}`;
  }
  if (tab === "tasks" && focus.kind === "task") return `/${encodeURIComponent(focus.id)}`;
  return "";
}

export function parseHash(hash: string): Route {
  const raw = hash.replace(/^#\/?/, "");
  const [path, query] = raw.split("?", 2);
  let parts;
  try { parts = (path ?? "").split("/").filter(Boolean).map(decodeURIComponent); } catch { return { kind: "instances" }; }
  if (parts.length === 0) return { kind: "instances" };
  if (parts[0] === "instances") return { kind: "instances" };
  if (parts[0] === "instance" && parts[1]) {
    const requestedTab = (parts[2] ?? "overview") as TabId;
    const tab = TAB_IDS.includes(requestedTab) ? requestedTab : "overview";
    const focus = tab === requestedTab ? parseInstanceFocus(tab, parts[3], parts[4]) : undefined;
    return { kind: "instance", id: parts[1], tab, ...(focus ? { focus } : {}) };
  }
  if (parts[0] === "library") {
    const section = (parts[1] ?? "runtimes") as LibrarySection;
    const instanceId = parts[2];
    if (section === "sources" && instanceId && OPERATION_ID.test(instanceId)) return { kind: "library", section, instanceId };
    return { kind: "library", section: LIBRARY_SECTIONS.includes(section) ? section : "runtimes" };
  }
  if (parts[0] === "transfers") return { kind: "transfers" };
  if (parts[0] === "settings") return { kind: "settings" };
  if (parts[0] === "marketplace") {
    const params = new URLSearchParams(query);
    const kind = params.get("kind");
    if (params.get("source") === "custom" && (kind === "core" || kind === "mod" || kind === "plugin" || kind === "modpack")) {
      const id = params.get("instanceId");
      return { kind: "marketplace", custom: { kind, ...(id && OPERATION_ID.test(id) ? { instanceId: id } : {}) } };
    }
    return { kind: "marketplace" };
  }
  if (parts[0] === "ai") return { kind: "ai" };
  return { kind: "instances" };
}

export function routeToHash(route: Route): string {
  switch (route.kind) {
    case "instances":
      return "#/instances";
    case "instance":
      return `#/instance/${encodeURIComponent(route.id)}/${route.tab}${focusPath(route.tab, route.focus)}`;
    case "library":
      return `#/library/${route.section}${route.section === "sources" && route.instanceId ? `/${encodeURIComponent(route.instanceId)}` : ""}`;
    case "transfers":
      return "#/transfers";
    case "settings":
      return "#/settings";
    case "marketplace": {
      if (!route.custom) return "#/marketplace";
      const params = new URLSearchParams({ source: "custom", kind: route.custom.kind });
      if (route.custom.instanceId) params.set("instanceId", route.custom.instanceId);
      return `#/marketplace?${params}`;
    }
    case "ai":
      return "#/ai";
  }
}

export function navigate(route: Route): void {
  window.location.hash = routeToHash(route);
}

export function useRoute(): Route {
  const [route] = useStateFromHash();
  return route;
}

// 单独实现避免在 router.ts 直接 import react（便于纯函数测试）
import { useEffect, useState } from "react";

function useStateFromHash(): [Route, (r: Route) => void] {
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));
  useEffect(() => {
    const onChange = () => setRoute(parseHash(window.location.hash));
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return [route, setRoute];
}
