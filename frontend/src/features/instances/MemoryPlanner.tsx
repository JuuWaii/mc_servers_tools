import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ConsoleClient } from "../../api/console-client";
import type { InstanceSummary, MemoryPreview, MemoryPreviewItem } from "../../api/types";
import { ApiError } from "../../api/errors";
import { navigate } from "../../app/router";
import { IconArrow, MemoryBudget, MemoryLine } from "./MemoryResults";
import { IconCheck, IconRefresh, IconSearch, IconSliders, IconX } from "../../components/icons";
import { Button } from "../../components/primitives";
import { changeOrder, consistentPreview, MAX_SERVERS } from "./memory-preview";
import "./memory-planner.css";

type Props = {
  api: ConsoleClient;
  items: InstanceSummary[];
  selection: string[];
  select: (ids: string[] | null) => void;
  reload: () => void;
  refreshing: boolean;
};

const core = (item: InstanceSummary) => typeof item.core === "string" ? item.core : item.core.type;
const label = (item: InstanceSummary) => core(item) + " " + item.mcVersion + " · " + item.port;

function explain(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) return "当前会话无权预演。请重新确认全局管理和读取权限。";
    if (error.status === 404) return "实例已变化或后台不支持预演。请刷新列表后重新选择。";
    if (error.status === 429) return "请求过于频繁，请稍后再试。";
  }
  return "未能获取内存预演结果。请检查与后台的连接后再试。";
}

export function MemoryPlanner({ api, items, selection, select, reload, refreshing }: Props) {
  const [search, setSearch] = useState("");
  const [data, setData] = useState<MemoryPreview>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(false);
  const [balanced, setBalanced] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const controls = useRef<HTMLDivElement>(null);
  const summary = useRef<HTMLDivElement>(null);
  const queue = useRef<HTMLOListElement>(null);
  const active = useRef<AbortController | null>(null);
  const stopped = items.filter(item => item.state === "stopped");
  const byId = new Map(stopped.map(item => [item.id, item]));
  const chosen = selection.flatMap(id => byId.get(id) ?? []);
  const key = search.trim().toLowerCase();
  const matches = stopped.filter(item => !key || (item.name + " " + label(item)).toLowerCase().includes(key));
  const removable = matches.every(it => selection.includes(it.id));
  const eligible = matches.filter(item => !selection.includes(item.id));
  const room = MAX_SERVERS - chosen.length;
  const revision = useMemo(() => JSON.stringify(items.map(it => [
    it.id, it.name, it.state, label(it), it.updatedAtMs, it.javaBindingId, it.isolation?.pid,
  ])), [items]);
  const previousRevision = useRef(revision);
  const order = JSON.stringify(selection);

  useLayoutEffect(() => { heading.current?.focus(); }, []);
  useLayoutEffect(() => {
    setData(undefined);
    setLoading(false);
    setBalanced(false);
    setError("");
    if (selection.length !== chosen.length) {
      setNotice("已从队列移除状态变化或不再可见的实例，请核对顺序。");
      select(chosen.map(it => it.id));
    } else if (revision !== previousRevision.current && (loading || data)) {
      setNotice("实例信息已变化，请核对开服顺序并重新预演。");
    }
    previousRevision.current = revision;
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [api, order, revision]);

  // The summary grows after the response. Scroll only after it has laid out,
  // and don't steal focus if someone is already editing the queue or search.
  useLayoutEffect(() => {
    if (!data && !error) return;
    const target = summary.current;
    if (!target || (document.activeElement !== document.body && !controls.current?.contains(document.activeElement))) return;
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: "nearest" });
  }, [data, error]);

  function locate(index: number) {
    const line = queue.current?.children.item(index);
    if (line instanceof HTMLElement) {
      line.focus({ preventScroll: true });
      line.scrollIntoView?.({ block: "center" });
    }
  }

  function update(next: string[], message = "") {
    setNotice(message);
    select(next);
  }
  function toggle(id: string) {
    if (selection.includes(id)) update(selection.filter(value => value !== id));
    else if (room > 0 && byId.has(id)) update([...selection, id]);
  }
  function shift(name: string, id: string, offset: -1 | 1) {
    const next = changeOrder(selection, id, offset);
    if (next !== selection) update(next, name + " 已移到第 " + (next.indexOf(id) + 1) + " 位，请重新预演。");
  }
  function cancel() {
    active.current?.abort();
    active.current = null;
    setLoading(false);
  }
  function refresh() {
    cancel();
    setData(undefined);
    setError("");
    setNotice("已请求刷新实例列表。请重新预演以获取最新内存。");
    reload();
  }

  async function sample() {
    // A background list refresh can coincide with Enter. The preview endpoint
    // reads live state. A changed list or order invalidates the sample above.
    if (active.current || !chosen.length || chosen.length !== selection.length) return;
    const current = active.current = new AbortController();
    setLoading(true);
    setNotice("");
    setError("");
    setData(undefined);
    setBalanced(false);
    try {
      const result = await api.previewMemory([...selection], current.signal);
      if (current.signal.aborted) return;
      if (consistentPreview(result, selection)) setData(result);
      else setError("返回的内存明细和选择不一致，请重新预演。");
    } catch (err) {
      if (!current.signal.aborted) setError(explain(err));
    } finally {
      if (active.current === current) {
        active.current = null;
        setLoading(false);
      }
    }
  }

  function open(id: string, row: MemoryPreviewItem) {
    navigate({ kind: "instance", tab: "overview", id, focus: { kind: row.status === "java-binding" ? "java" : "memory" } });
  }

  return <section className="page mp" aria-labelledby="page-title">
    <header className="mp-head">
      <div>
        <button className="mp-back" type="button" onClick={() => select(null)}>
          <IconArrow direction="left" /> 返回实例列表
        </button>
        <h1 ref={heading} tabIndex={-1} id="page-title" className="page__title">多服内存预演</h1>
      </div>
      <Button onClick={refresh} disabled={refreshing}><IconRefresh size={15} /> 刷新列表</Button>
    </header>
    <p className="mp-caption">按开服顺序估算可用内存。预演不会启动实例、预占内存或保存设置。</p>
    <div className="mp-grid">
      <section className="mp-picker" aria-label="选择实例">
        <div className="mp-row">
          <h2>已停服的实例</h2>
          <span className="mp-count">{chosen.length} / {MAX_SERVERS}</span>
        </div>
        <label className="mp-search"><IconSearch size={16} />
          <input type="search" aria-label="搜索已停服的实例" placeholder="搜索名称、核心或端口"
            value={search} onChange={e => setSearch(e.currentTarget.value)} maxLength={256} />
        </label>
        {!matches.length && <p className="mp-note">{!stopped.length ? "暂无已停服的实例。" : "没有符合条件的实例。"}</p>}
        <ul className="mp-choices">
          {matches.map(item => {
            const checked = selection.includes(item.id);
            return <li key={item.id}>
              <label data-chosen={checked}>
                <input type="checkbox" checked={checked} disabled={!checked && !room}
                  onChange={() => toggle(item.id)} />
                <span><b>{item.name}</b>{" "}<small>{label(item)}</small></span>
              </label>
            </li>;
          })}
        </ul>
        <div className="mp-row">
          <button type="button" className="mp-link" disabled={!matches.length || (!room && !removable)}
            onClick={() => update(removable ? selection.filter(id => !matches.some(item => item.id === id))
              : [...selection, ...eligible.slice(0, room).map(item => item.id)])}>
            {removable && matches.length ? (key ? "取消选择搜索结果" : "取消全选") :
              eligible.length > room ? (room ? "添加前 " + room + " 台" : "已达上限") : (key ? "全选搜索结果" : "全部添加")}
          </button>
          <small>{key ? "找到 " + matches.length : "可选 " + stopped.length} 台</small>
        </div>
        <p className="mp-note">运行中的实例已计入预算。一次最多选择 {MAX_SERVERS} 台。</p>
      </section>
      <section className="mp-plan" aria-labelledby="mp-order-title">
        <div className="mp-row" ref={controls}>
          <h2 id="mp-order-title">开服顺序 <span>{chosen.length} 台</span></h2>
          {loading ? <Button onClick={cancel}>取消预演</Button> :
            <Button variant="primary" onClick={() => void sample()} disabled={!chosen.length}>
              <IconSliders size={16} /> {data ? "重新预演" : "预演内存"}
            </Button>}
        </div>
        <div ref={summary} tabIndex={-1} className="mp-outcome">
          {error && <p role="alert" className="mp-failed">{error}</p>}
          {notice && <p role="status" className="mp-note">{notice}</p>}
          {loading && <p role="status" className="mp-note">正在采样主机内存…</p>}
          {data && <MemoryBudget data={data} balanced={balanced} change={setBalanced} names={chosen.map(it => it.name)} locate={locate} />}
        </div>
        {!chosen.length && <div className="mp-empty">
          <IconSliders size={30} />
          <h3>先选择准备启动的实例</h3>
          <p>勾选后按计划的开服顺序排列。可以比较当前设置与均衡建议。</p>
        </div>}
        <ol ref={queue} className="mp-lines">
          {chosen.map((item, index) => {
            const row = data?.items[index];
            const suggestion = data?.balanced.items.find(target => target.instanceId === item.id);
            return <li tabIndex={-1} key={item.id}>
              <div className="mp-line-title">
                <span className="mp-number" aria-hidden="true">{index + 1}</span>
                <div><b>{item.name}</b>{" "}<small>{label(item)}</small></div>
                <div className="mp-nudge">
                  {([-1, 1] as const).map(delta => {
                    const text = (delta < 0 ? "上移 " : "下移 ") + item.name;
                    const edge = index + delta < 0 || index + delta >= chosen.length;
                    return <button key={delta} type="button" aria-disabled={edge} title={text} aria-label={text}
                      onClick={() => shift(item.name, item.id, delta)}>
                      <IconArrow direction={delta === -1 ? "up" : "down"} />
                    </button>;
                  })}
                  <button type="button" title="从预演中移除" aria-label={"移除 " + item.name} onClick={() => toggle(item.id)}>
                    <IconX size={15} />
                  </button>
                </div>
              </div>
              {row?.instanceId === item.id && <MemoryLine row={row} balanced={balanced} suggestion={suggestion}
                open={() => open(item.id, row)} />}
            </li>;
          })}
        </ol>
        {chosen.length > 0 && <div className="mp-help">
          <IconCheck size={16} />
          <p>{data ? "预算只反映采样时的负载，每次实际启动前会重新检查。打开单服设置再返回，这里的选择和顺序会保留。"
            : "自动堆会根据前面已分配的内存调整。试试把重要的实例放在前面。"}</p>
        </div>}
      </section>
    </div>
  </section>;
}
