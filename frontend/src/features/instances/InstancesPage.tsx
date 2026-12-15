import { memo, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import type { ConsoleClient } from "../../api/console-client";
import type { InstanceListResponse, InstanceSummary, Meta } from "../../api/types";
import type { AsyncState } from "../../app/hooks";
import { useVisibleRead } from "../../app/useVisibleRead";
import { anticipate } from "../../app/pages";
import { deferredPanel } from "../../app/deferredPanel";
import { navigate } from "../../app/router";
import { Button, ErrorState, StatusPill, Spinner } from "../../components/primitives";
import { IconCoffee, IconCube, IconShield, IconPlay, IconImport, IconPlus, IconRefresh, IconSliders } from "../../components/icons";
import { ServerIsland, WorldArt } from "../../components/WorldArt";

const filters = [
  { key: "all", label: "全部" },
  { key: "running", label: "运行中" },
  { key: "stopped", label: "已停止" },
  { key: "attention", label: "异常" },
  { key: "busy", label: "处理中" },
] as const;

type Filter = typeof filters[number]["key"];

function matches(item: InstanceSummary, filter: Filter) {
  if (filter === "all") return true;
  if (filter === "attention") return item.state === "crashed" || item.state === "unknown";
  if (filter === "busy") return ["starting", "stopping", "installing", "restoring"].includes(item.state);
  return item.state === filter;
}

const sortModes = {
  default: "默认顺序",
  attention: "异常优先",
  running: "运行优先",
  name: "按名称",
  port: "按端口",
};
type SortMode = keyof typeof sortModes;

function selectRows(items: InstanceSummary[], filter: Filter, order: SortMode) {
  const visible = items.filter(item => matches(item, filter));
  if (order === "default") return visible;
  if (order === "name") {
    const names = new Intl.Collator("zh-CN", { numeric: true });
    return visible.sort((a, b) => names.compare(a.name, b.name));
  }
  if (order === "port") return visible.sort((a, b) => (a.port ?? 65536) - (b.port ?? 65536));
  return visible.sort((a, b) => Number(matches(b, order)) - Number(matches(a, order)));
}

function SampledPlayers({ api, id }: { api: ConsoleClient; id: string }) {
  // One backend process sample per running server. Observe only rows that
  // need that fallback and warm them a few rows before they scroll into view.
  const cell = useRef<HTMLSpanElement>(null);
  const [nearby, setNearby] = useState(typeof IntersectionObserver === "undefined");
  useLayoutEffect(() => {
    const target = cell.current;
    if (!target || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => {
      const latest = entries.at(-1);
      if (latest) setNearby(latest.isIntersecting);
    }, { root: target.closest("main"), rootMargin: "350px 0px" });
    observer.observe(target);
    return () => observer.disconnect();
  }, []);
  const [{ data }] = useVisibleRead(signal => api.getInstanceMetrics(id, signal), [api, id],
    { enabled: nearby, interval: 15_000 });
  const players = data?.metrics.instanceId === id ? data.metrics.players : null;
  return <Players ref={cell} online={players?.online} max={players?.max} />;
}

function Players({ ref, online, max }: { ref?: Ref<HTMLSpanElement>; online?: number | null; max?: number | null }) {
  const ratio = online != null && max != null && max > 0
    ? Math.min(1, Math.max(0, online / max)) : null;
  return <span ref={ref} className="fleet-players" title="在线玩家 / 人数上限">
    <span className="fleet-mobile-label">玩家 </span>
    {online == null ? "—" : `${online} / ${max ?? "—"}`}
    {ratio != null && <span className="fleet-meter" aria-hidden="true">
      <span style={{ width: (ratio * 100) + "%" }} />
    </span>}
  </span>;
}

// Each snapshot contains new objects. Pass only the values a row displays or
// acts on, so updates elsewhere don't rebuild unchanged rows or reset sampling.
const FleetRow = memo(function FleetRow({
  api, onOpen, id, name, state, stateReason, core, mcVersion, port, online, max, pid, sample, showConsole, showTasks,
}: Pick<InstanceSummary, "id" | "name" | "state" | "stateReason" | "mcVersion" | "port"> & {
  api: ConsoleClient;
  onOpen: (id: string) => void;
  core: string;
  online?: number;
  max?: number;
  pid?: number | null;
  sample: boolean;
  showConsole: boolean;
  showTasks: boolean;
}) {
  const label = core === "neoforge" ? "NeoForge" : core.charAt(0).toUpperCase() + core.slice(1);
  return <li className="fleet-row" data-state={state}>
    <button className="fleet-open" {...anticipate("instance")} type="button" onClick={() => onOpen(id)} title={name}>
      <ServerIsland id={id} /><span className="fleet-name">{name}</span>
    </button>
    <StatusPill state={state} reason={stateReason} />
    <span className="fleet-core">{label} <span>{mcVersion}</span></span>
    <span className="fleet-port"><span className="fleet-mobile-label">端口 </span>{port ?? "—"}</span>
    {sample ? <SampledPlayers key={pid} api={api} id={id} /> : <Players online={online} max={max} />}
    <div className="fleet-actions">
      {showConsole ? <button className="icon-btn fleet-console" type="button"
        title="玩家与终端" aria-label={`打开 ${name} 的玩家与终端`}
        onClick={() => navigate({ kind: "instance", id, tab: "console" })} /> : null}
      {showTasks ? <button className="icon-btn fleet-tasks" type="button"
        title="任务记录" aria-label={`打开 ${name} 的任务记录`}
        onClick={() => navigate({ kind: "instance", id, tab: "tasks" })} /> : null}
    </div>
  </li>;
});

const MemoryPlanner = deferredPanel(() => import("./MemoryPlanner").then(m => m.MemoryPlanner));

export function InstancesPage({ api, meta, instances, reload, onOpen, onCreate, canCreate, preview }: {
  api: ConsoleClient;
  meta: Meta;
  instances: AsyncState<InstanceListResponse>;
  reload: () => void;
  onOpen: (id: string) => void;
  onCreate: () => void;
  canCreate: boolean;
  preview?: { ids: string[] | null; select: (ids: string[] | null) => void };
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const [order, setOrder] = useState<SortMode>("default");
  // A launch behind the lock screen can defer the very first list read.
  // This placeholder holds no editable data. Never mark an error or refresh.
  const deferred = !instances.data && instances.status === "loading" && document.hidden;
  const idleList = filter === "all" && order === "default" && (instances.status === "success" || deferred)
    ? "ready" : undefined;
  const items = instances.data?.items ?? [];
  const visible = useMemo(() => selectRows(items, filter, order), [items, filter, order]);
  const openImport = () => navigate({ kind: "library", section: "imports" });

  if (instances.status === "error") return <ErrorState error={instances.error} onRetry={reload} />;
  if (!instances.data) return <div className="center-block" data-idle-list={idleList}><Spinner label="正在加载实例列表" /></div>;

  const available = meta.capabilities.memoryPreview === true && preview;
  if (available && preview.ids) {
    return <MemoryPlanner api={api} items={items} selection={preview.ids} select={preview.select}
      reload={reload} refreshing={instances.status === "loading"} />;
  }

  if (!items.length) return (
    <section className="fleet-empty" data-idle-list={idleList} aria-labelledby="page-title">
      <WorldArt />
      <h1 id="page-title" className="page__title">{canCreate ? "创建你的第一台服务器" : "还没有可查看的实例"}</h1>
      {canCreate ? <>
        <p>选好游戏版本和核心。创建后，方屿会检查还缺什么。</p>
        {meta.capabilities.startupEligibility && <ol className="fleet-start" aria-label="首次开服流程">
          <li><IconCoffee />配置 Java</li>
          <li><IconCube />安装核心</li>
          <li><IconShield />在 Mac 确认协议</li>
          <li><IconPlay />启动并加入</li>
        </ol>}
        <div className="fleet-empty__actions">
          <Button variant="primary" onClick={onCreate}><IconPlus /> 新建实例</Button>
          <Button onClick={openImport}><IconImport /> 导入整合包</Button>
        </div>
      </> : <p>可向管理员申请实例访问权限。</p>}
    </section>
  );

  return (
    <section className="page fleet" data-idle-list={idleList} aria-labelledby="page-title">
      <header className="page__header">
        <h1 id="page-title" className="page__title">实例概览</h1>
        <div className="page__actions">
          <Button variant="ghost" onClick={reload} disabled={instances.status === "loading"}>
            <IconRefresh size={15} /> 刷新
          </Button>
          {available && <Button onClick={() => preview.select([])}>
            <IconSliders size={15} /> 内存预演
          </Button>}
          {canCreate ? <Button onClick={openImport}><IconImport size={15} /> 导入整合包</Button> : null}
        </div>
      </header>
      <div className="fleet-tools">
        <div className="fleet-filters" role="group" aria-label="按状态筛选">
          {filters.map(({ key, label }) => {
            const count = items.filter(item => matches(item, key)).length;
            if (key === "busy" && !count && filter !== key) return null;
            return <button type="button" key={key} aria-pressed={filter === key} data-attention={key === "attention" && count > 0}
              onClick={() => setFilter(key)}>{label}<span>{count}</span></button>;
          })}
        </div>
        <label className="fleet-sort">
          <IconSliders />
          <select aria-label="实例排序" value={order} onChange={event => setOrder(event.target.value as SortMode)}>
            {Object.entries(sortModes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
      </div>
      {visible.length ? <div className="fleet-list">
        <div className="fleet-head" aria-hidden="true">
          <span>实例名称</span><span>状态</span><span>核心与版本</span><span>端口</span><span>在线玩家</span><span />
        </div>
        <ul>
          {visible.map(item => <FleetRow key={item.id} api={api} onOpen={onOpen}
            id={item.id} name={item.name} state={item.state} stateReason={item.stateReason}
            core={typeof item.core === "string" ? item.core : item.core.type} mcVersion={item.mcVersion} port={item.port}
            online={item.players?.online} max={item.players?.max} pid={item.isolation?.pid}
            sample={meta.capabilities.metrics === true && item.state === "running" && !item.players}
            showConsole={Boolean(meta.capabilities.console || meta.capabilities.logs)}
            showTasks={Boolean(meta.capabilities.instanceTasks)} />)}
        </ul>
      </div> : <div className="fleet-no-match">
        <p>没有符合当前筛选条件的实例。</p>
        <Button variant="ghost" onClick={() => setFilter("all")}>查看全部实例</Button>
      </div>}
    </section>
  );
}
