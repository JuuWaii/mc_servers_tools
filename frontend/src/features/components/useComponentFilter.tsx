import { useEffect, useRef, useState } from "react";
import type { ComponentRecord } from "../../api/types";
import { Button } from "../../components/primitives";

type Filter = "all" | "enabled" | "disabled";

function matches(item: ComponentRecord, needle: string) {
  return [item.deployedFileName, item.file, item.fileName, item.name, item.project?.title, item.project?.slug,
    item.project?.id, item.artifactVersion ?? item.version, item.id]
    .some(value => typeof value === "string" && value.toLowerCase().includes(needle));
}

// Never infer which installed file provides a declaration from its filename.
// The user can check disabled items before searching for another copy.
export function useComponentFilter(instanceId: string, items: ComponentRecord[]) {
  const empty = { instanceId, query: "", filter: "all" as Filter };
  const [selection, setSelection] = useState(empty);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    setSelection(previous => previous.instanceId === instanceId ? previous : { instanceId, query: "", filter: "all" });
  }, [instanceId]);
  const { query, filter } = selection.instanceId === instanceId ? selection : empty;
  const needle = query.trim().toLowerCase();
  const disabled = items.filter(item => item.enabled === false && !item.removalPending).length;
  const active = filter !== "all" || !!query;
  // Keep a pending removal reachable while any other operation is blocked.
  const pending = items.some(item => item.removalPending);
  const filtering = active && !pending;
  const visible = filtering ? items.filter(item =>
    (filter === "all" || (filter === "disabled") === (item.enabled === false)) &&
    (!needle || matches(item, needle))) : items;
  const review = disabled ? {
    count: disabled,
    show() {
      setSelection({ ...empty, filter: "disabled" });
      input.current?.focus({ preventScroll: true });
      input.current?.scrollIntoView?.({ block: "center" });
    },
  } : undefined;
  const controls = (items.length > 1 || disabled > 0 || active) && items.length > 0 && !pending ? (
    <div className="component-filter" role="search" aria-label="在已安装组件中筛选">
      <input type="search" ref={input} className="field__input" aria-label="筛选已安装组件" maxLength={128}
        placeholder="文件名、项目、版本或编号" value={query}
        onChange={event => setSelection({ instanceId, filter, query: event.target.value })} />
      <select className="field__input" aria-label="组件启用状态" value={filter}
        onChange={event => setSelection({ instanceId, query, filter: event.target.value as Filter })}>
        <option value="all">全部状态</option>
        <option value="enabled">已启用</option>
        <option value="disabled">已禁用（{disabled}）</option>
      </select>
      {filtering && <>
        <span className="field-hint" role="status">{visible.length ? `显示 ${visible.length} / ${items.length} 项` : "没有匹配的组件"}</span>
        <Button variant="ghost" onClick={() => { setSelection(empty); input.current?.focus(); }}>显示全部组件</Button>
      </>}
    </div>
  ) : null;
  return { visible, review, controls };
}
