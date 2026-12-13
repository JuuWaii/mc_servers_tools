// 命令面板（⌘K / Ctrl+K）：键盘可完成实例与页面跳转；暗色/亮色共用。
import { useEffect, useMemo, useRef, useState } from "react";
import type { InstanceSummary, Meta } from "../../api/types";
import { LIBRARY_SECTIONS, TAB_IDS, type Route } from "../../app/router";
import { LIBRARY_TITLES } from "../library/library-sections";
import { TAB_LABEL, canOpenTab } from "../instances/instanceTabs";
import { IconChevronRight, IconDownload, IconSearch, IconServers, IconX } from "../../components/icons";

interface CommandItem {
  keywords?: string;
  id: string;
  label: string;
  hint: string;
  route: Route;
}

export function CommandPalette({
  open,
  meta,
  instances,
  currentId,
  onClose,
  onNavigate,
}: {
  open: boolean;
  meta: Meta;
  instances: InstanceSummary[];
  currentId?: string;
  onClose: () => void;
  onNavigate: (route: Route) => void;
}) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);

  const items = useMemo<CommandItem[]>(() => {
    if (!open) return [];
    const current = instances.find(instance => currentId === instance.id);
    const sections: CommandItem[] = current ? TAB_IDS.filter(tab => canOpenTab(meta, tab)).map(tab => ({
      id: `tab-${tab}`,
      label: TAB_LABEL[tab],
      hint: current.name,
      route: { kind: "instance", id: current.id, tab },
    })) : [];
    if (current && meta.capabilities.startupEligibility && ["stopped", "crashed"].includes(current.state)) sections.push({
      id: "instance-prepare", label: "开服准备", hint: current.name, keywords: "启动 Java 核心 协议 EULA",
      route: { kind: "instance", id: current.id, tab: "overview", focus: { kind: "prepare" } },
    });
    if (current && meta.canOperateInstances) sections.push({
      id: "instance-client", label: "客户端", hint: current.name, keywords: "导出 client",
      route: { kind: "instance", id: current.id, tab: "overview", focus: { kind: "client" } },
    });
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
    const instanceItems = instances.map((instance) => ({
      id: `instance-${instance.id}`,
      label: instance.name,
      keywords: typeof instance.core === "string" ? instance.core : instance.core.type,
      hint: `实例 · ${instance.mcVersion} · ${instance.port ?? "—"}`,
      route: { kind: "instance", id: instance.id, tab: "overview" } as Route,
    }));
    return [...sections, ...instanceItems, ...base];
  }, [open, instances, meta, currentId]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    const terms = q.split(/\s+/);
    return items.filter(item => {
      const text = `${item.label} ${item.hint} ${item.keywords ?? ""}`.toLowerCase();
      return terms.every(term => text.includes(term));
    });
  }, [items, query]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
    const previous = document.activeElement;
    inputRef.current?.focus();
    return () => { if (previous instanceof HTMLElement) previous.focus(); };
  }, [open]);

  useEffect(() => {
    setActiveIndex((current) => (current >= filtered.length ? 0 : current));
  }, [filtered.length]);

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, query, open]);

  if (!open) return null;

  function advance(current: number, direction: number) {
    return filtered.length ? (current + direction + filtered.length) % filtered.length : 0;
  }

  function choose(index: number) {
    const item = filtered[index];
    if (!item) return;
    onNavigate(item.route);
    onClose();
  }

  return (
    <div className="palette-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="命令面板">
        <div className="palette__search">
          <IconSearch size={20} />
          <input
            ref={inputRef}
            className="palette__input"
            placeholder="搜索实例、页面…"
            value={query}
            onChange={(event) => { setQuery(event.target.value); setActiveIndex(0); }}
            aria-label="搜索实例或页面"
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            autoComplete="off"
            aria-controls="palette-list"
            aria-activedescendant={filtered[activeIndex] ? `palette-item-${filtered[activeIndex]?.id}` : undefined}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Tab") {
                event.preventDefault();
                setActiveIndex(current => advance(current, event.shiftKey ? -1 : 1));
              } else if (event.key === "Escape") {
                event.preventDefault();
                onClose();
              } else if (event.key === "ArrowDown") {
                event.preventDefault();
                setActiveIndex((current) => advance(current, 1));
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setActiveIndex((current) => advance(current, -1));
              } else if (event.key === "Enter") {
                event.preventDefault();
                choose(activeIndex);
              }
            }}
          />
          <button className="icon-btn" type="button" aria-label="关闭命令面板" onClick={onClose}
            onMouseDown={event => event.preventDefault()} tabIndex={-1}><IconX /></button>
        </div>
        <ul className="palette__list" id="palette-list" role="listbox" aria-label="可跳转项目" ref={listRef}>
          {filtered.length === 0 ? <li className="palette__empty">没有匹配的结果</li> : null}
          {filtered.map((item, index) => (
            <li
              key={item.id}
              id={`palette-item-${item.id}`}
              role="option"
              aria-selected={index === activeIndex}
              className={index === activeIndex ? "palette__item palette__item--active" : "palette__item"}
              onMouseMove={() => setActiveIndex(index)}
              onMouseDown={event => event.preventDefault()}
              onClick={() => choose(index)}
            >
              {item.route.kind === "transfers" ? <IconDownload /> :
                item.route.kind === "instance" ? <IconServers /> : <IconChevronRight />}
              <span className="palette__label">{item.label}</span>
              <span className="palette__hint">{item.hint}</span>
            </li>
          ))}
        </ul>
        <footer className="palette__footer">↑ ↓ 或 Tab 选择　↵ 打开　Esc 关闭</footer>
      </div>
    </div>
  );
}
