import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import type { LogLine } from "../../api/types";
import { IconChevronRight, IconRefresh, IconSearch, IconX } from "../../components/icons";
import { Button, EmptyState } from "../../components/primitives";
import { afterPosition, logLevel } from "./logBuffer";
import { LogRow } from "./LogRow";
import { logMatches, logWindow, nextLogMatch } from "./logWindow";

function centerRow(node: HTMLDivElement, target: HTMLDivElement) {
  // Move the log pane, never the surrounding document or the search field.
  const bounds = node.getBoundingClientRect();
  const hit = target.getBoundingClientRect();
  node.scrollTop += hit.top - bounds.top - Math.max(0, (node.clientHeight - hit.height) / 2);
}

type Props = {
  logs: readonly LogLine[];
  loading: boolean;
  search: RefObject<HTMLInputElement | null>;
  level: string;
  setLevel: (level: string) => void;
  clear: () => void;
  reload: () => void;
};

export function LogReader({ logs, search, loading, level, setLevel, clear, reload }: Props) {
  const [paused, setPaused] = useState<readonly LogLine[] | null>(null);
  const [query, setQuery] = useState("");
  const [pick, setPick] = useState<number | null>(null);
  const [page, setPage] = useState(0);
  const container = useRef<HTMLDivElement>(null);
  const followedSize = useRef({ width: 0, height: 0, content: 0 });

  function followTail(node: HTMLDivElement) {
    const size = followedSize.current;
    size.width = node.clientWidth;
    size.height = node.clientHeight;
    size.content = node.scrollHeight;
    node.scrollTop = size.content;
  }
  const target = useRef<HTMLDivElement>(null);
  const movement = useRef<"older" | "newer" | null>(null);

  // While paused, incoming batches only update the waiting count. Keep the
  // visible row objects, text search and page independent of those batches.
  const source = paused ?? logs;
  const rows = useMemo(() => level === "all" ? source : source.filter(line => logLevel(line) === level), [source, level]);
  const matches = useMemo(() => logMatches(rows, query), [rows, query]);
  const index = Math.max(0, pick === null ? 0 : matches.indexOf(pick));
  const current = matches[index] ?? null;
  const anchor = query ? current : pick;
  const view = useMemo(() => logWindow(rows, anchor, page), [rows, anchor, page]);
  const waiting = paused ? logs.length - afterPosition(logs, paused.at(-1)?.seq ?? 0) : 0;
  const needle = query.toLowerCase();

  useLayoutEffect(() => {
    const node = container.current;
    if (!node) return;
    const edge = movement.current;
    movement.current = null;
    if (!paused || edge === "older") followTail(node);
    else if (edge === "newer") node.scrollTop = 0;
    else if (current !== null && target.current) centerRow(node, target.current);
  }, [view, current, paused]);

  useLayoutEffect(() => {
    const node = container.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    // A sidebar or device rotation can wrap the lines above the selection
    // without changing any row IDs. Restore the active hit or follow the tail.
    let width = node.clientWidth, height = node.clientHeight;
    const resize = new ResizeObserver(() => {
      if (width === node.clientWidth && height === node.clientHeight) return;
      width = node.clientWidth;
      height = node.clientHeight;
      if (!paused) followTail(node);
      else if (target.current) centerRow(node, target.current);
    });
    resize.observe(node);
    return () => resize.disconnect();
  }, [paused]);

  useLayoutEffect(() => {
    // A user may start typing before the initial history has arrived.
    if (query && !paused && logs.length) setPaused(logs);
  }, [logs, paused, query]);

  function follow() {
    setPaused(null);
    setPick(null);
    setQuery("");
    setPage(0);
  }
  function find(value: string) {
    if (value && !paused && logs.length) setPaused(logs);
    setQuery(value);
    if (value) { setPage(0); setPick(null); }
    else setPick(current);
  }
  function step(direction: 1 | -1) {
    if (!matches.length) return;
    if (matches.length === 1 && target.current && container.current) {
      centerRow(container.current, target.current);
      return;
    }
    setPage(0);
    setPick(nextLogMatch(matches, current, direction));
  }
  function turn(next: number | null) {
    if (next === null) return;
    movement.current = next < page ? "older" : "newer";
    if (!paused) setPaused(logs);
    setPage(next);
  }
  function searchKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape" && query) {
      event.preventDefault();
      event.stopPropagation();
      find("");
    }
  }

  return <div className="log-reader">
    <div className="log-reader__controls">
      <div className="log-find" role="search" aria-label="在日志中查找">
        <IconSearch size={15} />
        <input ref={search} type="text" autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={256}
          aria-label="搜索日志正文" aria-keyshortcuts="Meta+F Control+F" placeholder="搜索日志正文" value={query}
          title="搜索当前级别的日志。按回车查看下一处，Shift + 回车查看上一处，Esc 清空。"
          onChange={event => find(event.target.value)} onKeyDown={searchKey} />
        {query && <>
          <span role="status" aria-label="匹配行数">{matches.length ? (index + 1) + " / " + matches.length : "无匹配"}</span>
          <button type="button" aria-label="上一处匹配" aria-keyshortcuts="Shift+Enter" title="上一处匹配 · Shift + Enter"
            disabled={!matches.length} onClick={() => step(-1)}><IconChevronRight size={15} /></button>
          <button type="button" aria-label="下一处匹配" aria-keyshortcuts="Enter" title="下一处匹配 · Enter"
            disabled={!matches.length} onClick={() => step(1)}><IconChevronRight size={15} /></button>
          <button type="button" aria-label="清空搜索" title="清空搜索 · Esc" onClick={() => { find(""); search.current?.focus(); }}>
            <IconX size={14} />
          </button>
        </>}
      </div>
      <label className="console__filter">级别
        <select value={level} onChange={event => { setLevel(event.target.value); setPage(0); setPick(null); }}>
          <option value="all">全部</option>
          <option value="info">info</option>
          <option value="warn">warn</option>
          <option value="error">error</option>
          <option value="debug">debug</option>
        </select>
      </label>
      <div className="log-reader__actions">
        <Button variant="ghost" onClick={() => { follow(); reload(); }} title="重新读取历史日志">
          <IconRefresh size={14} /> 刷新历史
        </Button>
        <Button variant="ghost" onClick={() => { follow(); clear(); }} title="仅清空本页视图，不影响服务器日志">
          清空视图
        </Button>
      </div>
    </div>
    <div className="console__log" ref={container} role="log" aria-label="实例日志" aria-live={paused ? "off" : "polite"}
      aria-relevant="additions" tabIndex={0}
      onKeyDown={event => {
        const node = event.currentTarget;
        if (event.key === "PageUp" && node.scrollTop <= 1 && view.previousPage !== null) {
          event.preventDefault(); turn(view.previousPage);
        } else if (event.key === "PageDown" && node.scrollTop + node.clientHeight >= node.scrollHeight - 1 && view.nextPage !== null) {
          event.preventDefault(); turn(view.nextPage);
        }
      }}
      onScroll={event => {
        const node = event.currentTarget;
        if (paused || node.scrollHeight - node.scrollTop - node.clientHeight <= 32) return;
        // Layout can dispatch a scroll before ResizeObserver sees a narrower
        // pane. Only a scroll within the same layout should suspend following.
        const size = followedSize.current;
        if (node.clientWidth !== size.width || node.clientHeight !== size.height || node.scrollHeight !== size.content) {
          followTail(node);
        } else {
          setPaused(logs);
        }
      }}>
      {!rows.length && !loading && <EmptyState title="暂无日志" description={level === "all"
        ? "当前视图没有日志。可刷新历史，或等待新的日志。" : "这个级别暂时没有日志。可切换级别或刷新历史。"} />}
      {view.lines.map(line => <LogRow key={line.seq} line={line} current={line.seq === current} needle={needle} target={target} />)}
    </div>
    <div className="log-reader__footer">
      <div className="log-pages">
        {view.previousPage !== null || view.nextPage !== null ? <>
          <Button variant="ghost" onClick={() => turn(view.previousPage)} disabled={view.previousPage === null}
            title="上一页，显示更早的日志">更早</Button>
          <span title="当前页在所选级别中的位置">{view.start + 1}–{view.end} / {view.total}</span>
          <Button variant="ghost" onClick={() => turn(view.nextPage)} disabled={view.nextPage === null}
            title="下一页，显示较新的日志">更晚</Button>
        </> : <span>{view.total} 行</span>}
      </div>
      <div className="log-follow">
        {paused && <span>已暂停跟随</span>}
        <Button variant={paused ? "secondary" : "ghost"} onClick={() => paused ? follow() : setPaused(logs)}>
          {paused ? "回到底部" : "暂停跟随"}{waiting ? ` · ${waiting} 条新日志` : ""}
        </Button>
      </div>
    </div>
  </div>;
}
