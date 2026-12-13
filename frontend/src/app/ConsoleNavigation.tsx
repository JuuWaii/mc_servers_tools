import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { InstanceSummary, Meta } from "../api/types";
import { IconArchive, IconCoffee, IconCube, IconGear, IconImport, IconServers, IconShield, IconStore, IconTranslate } from "../components/icons";
import { LIBRARY_TITLES } from "../features/library/library-sections";
import { anticipate } from "./pages";
import { navigate, type Route } from "./router";

const recentKey = "mc001.recentInstances";

function readRecent(): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(recentKey) ?? "[]");
    return Array.isArray(ids) ? ids.filter(id => typeof id === "string").slice(0, 5) : [];
  } catch {
    return [];
  }
}

export function useRecentInstances(route: Route, instances: InstanceSummary[]) {
  const [recent, setRecent] = useState(readRecent);
  const currentId = route.kind === "instance" ? route.id : null;
  const visited = currentId && instances.some(item => item.id === currentId) ? currentId : null;
  useEffect(() => {
    if (!visited) return;
    setRecent(previous => [visited, ...previous.filter(id => id !== visited)].slice(0, 5));
  }, [visited]);
  useEffect(() => {
    try { localStorage.setItem(recentKey, JSON.stringify(recent)); } catch { /* Private browsing may disable storage. */ }
  }, [recent]);
  return recent.flatMap(id => instances.filter(item => item.id === id));
}

export function ConsoleNavigation({ route, meta, recent, close }: {
  route: Route;
  meta: Meta;
  recent: InstanceSummary[];
  close: () => void;
}) {
  const currentId = route.kind === "instance" ? route.id : null;
  const ai = meta.capabilities.ai;
  function link(target: Route, label: string, icon: ReactNode) {
    const active = target.kind === "library"
      ? route.kind === "library" && target.section === route.section
      : target.kind === route.kind;
    return <button type="button" {...anticipate(target.kind)} className={active ? "side-link side-link--active" : "side-link"}
      aria-current={active ? "page" : undefined} onClick={() => { close(); navigate(target); }}>
      {icon}<span>{label}</span>
    </button>;
  }
  return <>
    <div className="sidebar__groups">
      <nav className="sidebar__section" aria-label="服务器">
        <p className="sidebar__heading">服务器</p>
        {link({ kind: "instances" }, "实例概览", <IconServers />)}
        {link({ kind: "library", section: "imports" }, LIBRARY_TITLES.imports, <IconImport />)}
      </nav>
      <nav className="sidebar__section" aria-label="资源库">
        <p className="sidebar__heading">资源库</p>
        {meta.capabilities.marketplace ? link({ kind: "marketplace" }, "资源市场", <IconStore />) : null}
        {link({ kind: "library", section: "cores" }, LIBRARY_TITLES.cores, <IconCube />)}
        {link({ kind: "library", section: "runtimes" }, LIBRARY_TITLES.runtimes, <IconCoffee />)}
        {link({ kind: "library", section: "sources" }, LIBRARY_TITLES.sources, <IconArchive />)}
      </nav>
      <nav className="sidebar__section" aria-label="工具与支持">
        <p className="sidebar__heading">工具与支持</p>
        {ai?.overlay || ai?.rollbackFile || (ai?.planFile && ai?.applyFile)
          ? link({ kind: "ai" }, "汉化（AI）", <IconTranslate />) : null}
        {link({ kind: "library", section: "licenses" }, LIBRARY_TITLES.licenses, <IconShield />)}
      </nav>
      {recent.length ? <nav className="sidebar__section" aria-label="最近使用">
        <p className="sidebar__heading">最近使用</p>
        {recent.map(item => <button type="button" key={item.id} {...anticipate("instance")} className="side-item"
          title={item.name} aria-current={currentId === item.id ? "page" : undefined}
          onClick={() => { close(); navigate({ kind: "instance", id: item.id, tab: "overview" }); }}>
          <span className={`side-item__dot side-item__dot--${item.state}`} aria-hidden="true" />
          <span className="side-item__label">{item.name}</span>
          <span className="side-item__meta">{item.port ?? "—"}</span>
        </button>)}
      </nav> : null}
    </div>
    <div className="sidebar__footer">{link({ kind: "settings" }, "设置", <IconGear />)}</div>
  </>;
}
