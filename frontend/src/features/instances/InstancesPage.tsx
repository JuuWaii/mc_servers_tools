import { useState } from "react";
import type { ApiClient } from "../../api/client";
import type { InstanceListResponse, InstanceSummary, Meta } from "../../api/types";
import type { AsyncState } from "../../app/hooks";
import { useVisibleRead } from "../../app/useVisibleRead";
import { anticipate } from "../../app/pages";
import { navigate } from "../../app/router";
import { Button, ErrorState, StatusPill, Spinner } from "../../components/primitives";
import { IconCoffee, IconCube, IconShield, IconPlay, IconChevronRight, IconImport, IconPlus, IconRefresh, IconTerminal, IconTasks, IconSliders } from "../../components/icons";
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

function compare(a: InstanceSummary, b: InstanceSummary, order: Exclude<SortMode, "default">) {
  if (order === "name") return a.name.localeCompare(b.name, "zh-CN", { numeric: true });
  if (order === "port") return (a.port ?? 65536) - (b.port ?? 65536);
  return Number(matches(b, order)) - Number(matches(a, order));
}

function Players({ api, instance, enabled }: { api: ApiClient; instance: InstanceSummary; enabled: boolean }) {
  const shouldSample = enabled && instance.state === "running" && !instance.players;
  const [{ data }] = useVisibleRead(signal => api.getInstanceMetrics(instance.id, signal),
    [api, instance.id], { enabled: shouldSample, interval: 15_000 });
  const players = instance.players ?? (data?.metrics.instanceId === instance.id ? data.metrics.players : null);
  const ratio = players?.online != null && players.max != null && players.max > 0
    ? Math.min(1, Math.max(0, players.online / players.max)) : null;
  return <span className="fleet-players" title="在线玩家 / 人数上限">
    <span className="fleet-mobile-label">玩家 </span>
    {players?.online == null ? "—" : `${players.online} / ${players.max ?? "—"}`}
    {ratio != null && <span className="fleet-meter" aria-hidden="true">
      <span style={{ width: (ratio * 100) + "%" }} />
    </span>}
  </span>;
}

export function InstancesPage({ api, meta, instances, reload, onOpen, onCreate, canCreate }: {
  api: ApiClient;
  meta: Meta;
  instances: AsyncState<InstanceListResponse>;
  reload: () => void;
  onOpen: (id: string) => void;
  onCreate: () => void;
  canCreate: boolean;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const [order, setOrder] = useState<SortMode>("default");
  const items = instances.data?.items ?? [];
  const visible = items.filter(item => matches(item, filter));
  if (order !== "default") visible.sort((a, b) => compare(a, b, order));
  const openImport = () => navigate({ kind: "library", section: "imports" });

  if (instances.status === "error") return <ErrorState error={instances.error} onRetry={reload} />;
  if (!instances.data) return <div className="center-block"><Spinner label="正在加载实例列表" /></div>;

  if (!items.length) return (
    <section className="fleet-empty" aria-labelledby="page-title">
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
    <section className="page fleet" aria-labelledby="page-title">
      <header className="page__header">
        <h1 id="page-title" className="page__title">实例概览</h1>
        <div className="page__actions">
          <Button variant="ghost" onClick={reload} disabled={instances.status === "loading"}>
            <IconRefresh size={15} /> 刷新
          </Button>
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
          {visible.map(item => {
            const core = typeof item.core === "string" ? item.core : item.core.type;
            const label = core === "neoforge" ? "NeoForge" : core.charAt(0).toUpperCase() + core.slice(1);
            return <li className="fleet-row" data-state={item.state} key={item.id}>
              <button className="fleet-open" {...anticipate("instance")} type="button" onClick={() => onOpen(item.id)} title={item.name}>
                <ServerIsland id={item.id} /><span className="fleet-name">{item.name}</span>
              </button>
              <StatusPill state={item.state} reason={item.stateReason} />
              <span className="fleet-core">{label} <span>{item.mcVersion}</span></span>
              <span className="fleet-port"><span className="fleet-mobile-label">端口 </span>{item.port ?? "—"}</span>
              <Players key={`${item.state}-${item.isolation?.pid ?? ""}`} api={api} instance={item} enabled={meta.capabilities.metrics === true} />
              <div className="fleet-actions">
                {meta.capabilities.console || meta.capabilities.logs ? <button className="icon-btn" type="button"
                  title="玩家与终端" aria-label={`打开 ${item.name} 的玩家与终端`}
                  onClick={() => navigate({ kind: "instance", id: item.id, tab: "console" })}>
                  <IconTerminal size={18} />
                </button> : null}
                {meta.capabilities.instanceTasks ? <button className="icon-btn" type="button"
                  title="任务记录" aria-label={`打开 ${item.name} 的任务记录`}
                  onClick={() => navigate({ kind: "instance", id: item.id, tab: "tasks" })}>
                  <IconTasks size={18} />
                </button> : null}
                <IconChevronRight size={15} />
              </div>
            </li>;
          })}
        </ul>
      </div> : <div className="fleet-no-match">
        <p>没有符合当前筛选条件的实例。</p>
        <Button variant="ghost" onClick={() => setFilter("all")}>查看全部实例</Button>
      </div>}
    </section>
  );
}
