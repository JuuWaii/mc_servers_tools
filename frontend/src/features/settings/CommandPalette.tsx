import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { InstanceSummary, Meta } from "../../api/types";
import { routeToHash, type Route } from "../../app/router";
import { reveal, SECTION_TARGETS } from "../instances/instanceSections";
import {
  IconArchive, IconChevronRight, IconCoffee, IconCube, IconDownload, IconGear,
  IconPlay, IconSearch, IconServers, IconSliders, IconTasks, IconTerminal, IconX,
} from "../../components/icons";
import { commandIndex, findCommands, type CommandItem } from "./commandItems";

const rowHeight = 56;
const padding = 6;
const overscan = 5;
const windowSize = 18;
const optionId = (item: CommandItem) => "palette-item-" + item.id;

function CommandIcon({ route }: { route: Route }) {
  if (route.kind === "transfers") return <IconDownload />;
  if (route.kind === "settings") return <IconGear />;
  if (route.kind !== "instance") return <IconChevronRight />;
  switch (route.tab) {
    case "archive": return <IconArchive />;
    case "config": return <IconGear />;
    case "properties": return <IconSliders />;
    case "tasks": return <IconTasks />;
    case "components": return <IconCube />;
    case "console": return <IconTerminal />;
  }
  switch (route.focus?.kind) {
    case "client": return <IconDownload />;
    case "java": return <IconCoffee />;
    case "memory": return <IconSliders />;
    case "prepare": return <IconPlay />;
    case "core": return <IconCube />;
    default: return <IconServers />;
  }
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
  const [selection, setSelection] = useState<string>();
  const [first, setFirst] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const index = useMemo(() => commandIndex(meta, instances, currentId), [meta, instances, currentId]);
  const filtered = useMemo(() => findCommands(index, query), [index, query]);
  // Lead with the action when one server is repeated. With multiple
  // matching servers, put the distinguishing server names first.
  const singleServer = useMemo(() => {
    const first = filtered.find(item => item.route.kind === "instance")?.route;
    return first?.kind === "instance" && filtered.every(item =>
      item.route.kind !== "instance" || item.route.id === first.id);
  }, [filtered]);
  const count = filtered.length;
  const active = selection === undefined ? (count ? 0 : -1) : filtered.findIndex(item => item.id === selection);
  const selected = filtered[active];

  useLayoutEffect(() => {
    if (!open) return;
    const previous = document.activeElement;
    inputRef.current?.focus();
    return () => { if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true }); };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) {
      setQuery("");
      setSelection(undefined);
      setFirst(0);
      return;
    }
    // Preserve the actual destination across refreshes. If access disappears,
    // Enter must not silently navigate to the new occupant of the same slot.
    if (!selection && selected) setSelection(selected.id);
    const list = listRef.current;
    if (!list || active < 0) return;
    const top = active * rowHeight;
    const bottom = top + rowHeight + 2 * padding;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (list.clientHeight && bottom > list.scrollTop + list.clientHeight) {
      list.scrollTop = bottom - list.clientHeight;
    }
    setFirst(Math.floor(list.scrollTop / rowHeight));
  }, [active, selected?.id, selection, open, query]);

  if (!open) return null;
  function step(by: number) {
    if (!count) return;
    const start = active < 0 ? (by < 0 ? count : -1) : active;
    const next = Math.abs(by) === 1 ? (start + by + count) % count :
      Math.max(0, Math.min(count - 1, start + by));
    setSelection(filtered[next]!.id);
  }
  function choose(item?: CommandItem) {
    if (!item) return;
    const next = item.route;
    const section = next.kind === "instance" ? next.focus?.kind : undefined;
    // Re-selecting an already active hash does not fire hashchange.
    if (section && section !== "log" && section !== "task" && location.hash === routeToHash(next)) {
      const hash = location.hash;
      requestAnimationFrame(() => {
        if (location.hash === hash) reveal(SECTION_TARGETS[section]);
      });
    }
    onNavigate(next);
    onClose();
  }
  const start = Math.max(0, Math.min(first - overscan, count - windowSize));
  const indexes = Array.from({ length: Math.min(windowSize, count) }, (_, i) => start + i);
  // Keep aria-activedescendant valid even when scrolling with a trackpad
  // without moving the keyboard selection.
  if (active >= 0 && active < start) indexes.unshift(active);
  if (active >= start + windowSize) indexes.push(active);

  return (
    <div className="palette-backdrop" role="presentation" onMouseDown={event => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="命令面板">
        <div className="palette__search">
          <IconSearch size={20} />
          <input ref={inputRef} className="palette__input" placeholder="名称、端口，或「实例名 客户端」"
            value={query} maxLength={256} autoComplete="off" spellCheck={false}
            onChange={event => { setQuery(event.target.value); setSelection(undefined); }}
            aria-label="搜索实例或页面" role="combobox" aria-expanded="true" aria-autocomplete="list"
            aria-controls="palette-list" aria-describedby="palette-help"
            aria-activedescendant={selected ? optionId(selected) : undefined}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              switch (event.key) {
                case "Tab": step(event.shiftKey ? -1 : 1); break;
                case "Escape": onClose(); break;
                case "ArrowDown": step(1); break;
                case "ArrowUp": step(-1); break;
                case "PageDown":
                case "PageUp": {
                  const page = Math.max(1, Math.floor((listRef.current?.clientHeight || 320) / rowHeight));
                  step(event.key === "PageDown" ? page : -page);
                  break;
                }
                case "Enter": if (!event.repeat) choose(selected); break;
                default: return;
              }
              event.preventDefault();
            }}
          />
          <button className="icon-btn" type="button" aria-label="关闭命令面板" onClick={onClose}
            onMouseDown={event => event.preventDefault()} tabIndex={-1}><IconX /></button>
        </div>
        <ul className="palette__list" id="palette-list" role="listbox" aria-label="可跳转项目" ref={listRef}
          onScroll={event => setFirst(Math.floor(event.currentTarget.scrollTop / rowHeight))}>
          {!count ? <li role="presentation" className="palette__empty">没有匹配的结果</li> :
            <li role="presentation" aria-hidden="true" style={{ height: count * rowHeight + 2 * padding }} />}
          {indexes.map(i => {
            const item = filtered[i]!;
            const actionFirst = item.destination && singleServer;
            const label = actionFirst ? item.destination : item.label;
            return <li key={item.id} id={optionId(item)} role="option" aria-selected={i === active}
              aria-posinset={i + 1} aria-setsize={count} className="palette__item"
              style={{ top: i * rowHeight + padding, height: rowHeight }}
              onMouseMove={() => setSelection(item.id)}
              onMouseDown={event => event.preventDefault()} onClick={() => choose(item)}>
              <CommandIcon route={item.route} />
              <span className="palette__text">
                <span className="palette__label" title={label}>{label}</span>
                <span className="palette__hint">{actionFirst ? item.label : item.hint}{item.port != null && " · " + item.port}</span>
              </span>
              {item.destination && !actionFirst && <span className="palette__target">{item.destination}</span>}
              {i === active && <span className="palette__return" aria-hidden="true">↵</span>}
            </li>;
          })}
        </ul>
        <footer className="palette__footer">
          <span id="palette-help">{!selected && count ? "原选项已变化，请重新选择" : "↑ ↓ 或 Tab 选择　↵ 打开　Esc 关闭"}</span>
          <span aria-live="polite" aria-atomic="true">{count} 项</span>
        </footer>
      </div>
    </div>
  );
}
