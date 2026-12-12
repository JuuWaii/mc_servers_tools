// 命令面板（⌘K / Ctrl+K）：键盘可完成实例与页面跳转；暗色/亮色共用。
import { useEffect, useMemo, useRef, useState } from "react";
import type { InstanceSummary, Meta } from "../../api/types";
import { LIBRARY_SECTIONS, type Route } from "../../app/router";
import { LIBRARY_TITLES } from "../library/library-sections";

interface CommandItem {
  id: string;
  label: string;
  hint: string;
  route: Route;
}

export function CommandPalette({
  open,
  meta,
  instances,
  onClose,
  onNavigate,
}: {
  open: boolean;
  meta: Meta;
  instances: InstanceSummary[];
  onClose: () => void;
  onNavigate: (route: Route) => void;
}) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);

  const items = useMemo<CommandItem[]>(() => {
    const base: CommandItem[] = [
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
      hint: `实例 · ${instance.mcVersion} · ${instance.port ?? "—"}`,
      route: { kind: "instance", id: instance.id, tab: "overview" } as Route,
    }));
    return [...instanceItems, ...base];
  }, [instances, meta]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => `${item.label} ${item.hint}`.toLowerCase().includes(q));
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
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, query]);

  if (!open) return null;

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
        <input
          ref={inputRef}
          className="palette__input"
          placeholder="搜索实例、页面…"
          value={query}
          onChange={(event) => { setQuery(event.target.value); setActiveIndex(0); }}
          aria-label="搜索实例或页面"
          aria-controls="palette-list"
          aria-activedescendant={filtered[activeIndex] ? `palette-item-${filtered[activeIndex]?.id}` : undefined}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Tab") {
              event.preventDefault();
            } else if (event.key === "Escape") {
              event.preventDefault();
              onClose();
            } else if (event.key === "ArrowDown") {
              event.preventDefault();
              setActiveIndex((current) => Math.max(0, Math.min(current + 1, filtered.length - 1)));
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              setActiveIndex((current) => Math.max(current - 1, 0));
            } else if (event.key === "Enter") {
              event.preventDefault();
              choose(activeIndex);
            }
          }}
        />
        <ul className="palette__list" id="palette-list" role="listbox" aria-label="可跳转项目" ref={listRef}>
          {filtered.length === 0 ? <li className="palette__empty">没有匹配的结果</li> : null}
          {filtered.map((item, index) => (
            <li
              key={item.id}
              id={`palette-item-${item.id}`}
              role="option"
              aria-selected={index === activeIndex}
              className={index === activeIndex ? "palette__item palette__item--active" : "palette__item"}
              onMouseEnter={() => setActiveIndex(index)}
              onMouseDown={(event) => {
                event.preventDefault();
                choose(index);
              }}
            >
              <span>{item.label}</span>
              <span className="palette__hint">{item.hint}</span>
            </li>
          ))}
        </ul>
        <footer className="palette__footer">↑↓ 选择 · Enter 打开 · Esc 关闭</footer>
      </div>
    </div>
  );
}
