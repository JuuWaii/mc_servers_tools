// 可访问页签：roving tabindex + 方向键/Home/End；未实现页签禁用并说明原因（能力矩阵）。
import { useRef } from "react";
import type { KeyboardEvent } from "react";

export interface TabItem {
  id: string;
  label: string;
  disabled?: boolean;
  disabledReason?: string;
}

export function Tabs({
  items,
  activeId,
  onChange,
}: {
  items: TabItem[];
  activeId: string;
  onChange: (id: string) => void;
}) {
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});

  const enabledIds = items.filter((item) => !item.disabled).map((item) => item.id);
  const tabStop = enabledIds.includes(activeId) ? activeId : enabledIds[0];

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || enabledIds.length === 0) return;
    const focusedId = (event.target as HTMLElement).closest<HTMLElement>("[data-tab-id]")?.dataset.tabId;
    const currentIndex = enabledIds.indexOf(focusedId ?? tabStop ?? "");
    let nextIndex;
    if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % enabledIds.length;
    else if (event.key === "ArrowLeft") nextIndex = (currentIndex + enabledIds.length - 1) % enabledIds.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = enabledIds.length - 1;
    else return;
    const nextId = enabledIds[nextIndex];
    if (!nextId) return;
    event.preventDefault();
    refs.current[nextId]?.focus();
    if (nextId !== activeId) onChange(nextId);
  }

  return (
    <div className="tabs" role="tablist" aria-label="实例工作区" onKeyDown={onKeyDown}>
      {items.map((item) => {
        const selected = item.id === activeId;
        return (
          <button
            key={item.id}
            ref={(el) => {
              refs.current[item.id] = el;
            }}
            type="button"
            role="tab"
            id={`tab-${item.id}`}
            data-tab-id={item.id}
            aria-selected={selected}
            aria-controls={`panel-${item.id}`}
            aria-disabled={item.disabled || undefined}
            disabled={item.disabled}
            title={item.disabled ? item.disabledReason : undefined}
            tabIndex={item.id === tabStop ? 0 : -1}
            className={selected ? "tab tab--active" : "tab"}
            onClick={() => {
              if (!item.disabled) onChange(item.id);
            }}
          >
            {item.label}
            {item.disabled ? <span className="tab__badge">未实现</span> : null}
          </button>
        );
      })}
    </div>
  );
}
