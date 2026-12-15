import { CatalogRecovery } from "../transfers/CatalogRecovery";
import { useState } from "react";
import type { ApiClient } from "../../api/client";
import type { CoreSource, CoreType, InstanceListResponse, Meta } from "../../api/types";
import { useAsync, type AsyncState } from "../../app/hooks";
import { routeToHash } from "../../app/router";
import { CoreLibraryDownload } from "./CoreLibraryDownload";
import { Button, EmptyState, ErrorState, Spinner, StatusPill } from "../../components/primitives";

const CORE_FAMILIES = [
  {
    name: "原版服务器",
    entries: [
      { id: "vanilla", name: "Vanilla", detail: "Mojang 原版，适合保留原版玩法及使用数据包。", url: "https://www.minecraft.net/en-us/download/server" },
    ],
  },
  {
    name: "插件服务器",
    entries: [
      { id: "paper", name: "Paper", detail: "支持 Bukkit 和 Paper 插件，适合用插件添加管理与玩法功能。", url: "https://docs.papermc.io/paper/getting-started/" },
      { id: "purpur", name: "Purpur", detail: "基于 Paper，提供更多服务端玩法和规则设置。", url: "https://purpurmc.org/download/purpur" },
      { id: "folia", name: "Folia", detail: "基于 Paper 的区域多线程服务端，插件需要明确支持 Folia。", url: "https://docs.papermc.io/folia/" },
    ],
  },
  {
    name: "模组加载器",
    entries: [
      { id: "fabric", name: "Fabric", detail: "用于 Fabric 模组和整合包。Minecraft 版本及加载器版本需与模组匹配。", url: "https://fabricmc.net/use/server/" },
      { id: "forge", name: "Forge", detail: "用于 Forge 模组和整合包。安装计划会显示所选构建能否在此设备受管安装。", url: "https://files.minecraftforge.net/net/minecraftforge/forge/" },
      { id: "neoforge", name: "NeoForge", detail: "用于 NeoForge 模组和整合包。安装计划会显示所选构建能否在此设备受管安装。", url: "https://docs.neoforged.net/user/docs/server/" },
    ],
  },
] as const;
const CORES = CORE_FAMILIES.flatMap<(typeof CORE_FAMILIES)[number]["entries"][number]>(family => [...family.entries]);

export function CoreLibraryPanel({ api, meta, instances, reloadInstances }: {
  api: ApiClient;
  meta: Meta | null;
  instances?: AsyncState<InstanceListResponse>;
  reloadInstances?: () => void;
}) {
  const [type, setType] = useState<CoreType>("vanilla");
  const [catalogSource, setCatalogSource] = useState<CoreSource | null>(null);
  const [version, setVersion] = useState("");
  const [instanceId, setInstanceId] = useState("");
  const [more, setMore] = useState<InstanceListResponse>();
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<unknown>(null);
  const selectedCore = CORES.find(core => core.id === type) ?? CORES[0]!;
  const source: CoreSource = type === "vanilla" ? "mojang" : type;
  const [versions, retryVersions] = useAsync(() => catalogSource === source ? api.listCoreVersions(source) : Promise.resolve(null), [api, source, catalogSource]);
  const advertised = versions.data?.source === source ? versions.data.versions : [];
  const firstPage = instances?.data?.items ?? [];
  const firstIds = new Set(firstPage.map(item => item.id));
  const listed = [...firstPage, ...(more?.items.filter(item => !firstIds.has(item.id)) ?? [])];
  const cursor = more ? more.nextCursor : instances?.data?.nextCursor;
  const matches = listed.filter(instance =>
    (typeof instance.core === "string" ? instance.core : instance.core.type) === type &&
    (!version || instance.mcVersion === version));
  const selectedInstance = matches.find(instance => instance.id === instanceId);
  const canPrepare = meta?.canPrepareCore === true && meta.capabilities.core?.plan === true;

  async function loadMore() {
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const next = await api.listInstances({ cursor });
      setMore({ items: [...(more?.items ?? []), ...next.items], nextCursor: next.nextCursor });
    } catch (error) {
      setMoreError(error);
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div className="library-panels library-cores">
      <section className="library-section" aria-labelledby="library-core-picker">
        <div className="library-section__heading">
          <h2 id="library-core-picker" className="section-title">获取服务端核心</h2>
          {meta?.canDownloadCore && <button className="linkish" type="button"
            onClick={() => document.getElementById("downloaded-cores")?.focus()}>查看已下载核心</button>}
        </div>
        <div className="ai-plan-form">
          <label className="field" htmlFor="library-core"><span className="field__label">服务端核心</span>
            <select id="library-core" className="field__input" value={type} onChange={event => {
              setType(event.target.value as CoreType);
              setCatalogSource(null);
              setVersion("");
              setInstanceId("");
            }}>
              {CORE_FAMILIES.map(family => <optgroup key={family.name} label={family.name}>
                {family.entries.map(core => <option key={core.id} value={core.id}>{core.name}</option>)}
              </optgroup>)}
            </select>
          </label>
          <label className="field" htmlFor="library-core-version"><span className="field__label">Minecraft 版本</span>
            <select id="library-core-version" className="field__input" value={version} disabled={!advertised.length} onChange={event => {
              setVersion(event.target.value);
              setInstanceId("");
            }}>
              <option value="">全部实例版本</option>
              {advertised.map(item => <option key={item}>{item}</option>)}
            </select>
          </label>
        </div>
        <p className="section-hint">{selectedCore.detail} <a href={selectedCore.url} target="_blank" rel="noreferrer">{selectedCore.name} 官方页面</a></p>
        {catalogSource !== source ? <div>
          <Button variant="primary" onClick={() => setCatalogSource(source)}>读取官方版本</Button>
        </div> : null}
        {catalogSource === source && versions.status === "loading" ? <Spinner label="正在读取官方版本" /> : null}
        {catalogSource === source && versions.status === "error" ? <CatalogRecovery api={api} error={versions.error} retry={retryVersions} action="重新读取版本" fallbackRetry /> : null}
        {catalogSource === source && versions.status === "success" && !advertised.length ? <p className="field-hint">官方目录暂未列出可用版本。</p> : null}
      </section>

      {meta?.canDownloadCore ? <CoreLibraryDownload api={api} reloadInstances={reloadInstances} source={source} version={version} manage={meta.canInspectDownloadResources} /> : null}

      <section className="library-section" aria-labelledby="library-core-target">
        <h2 id="library-core-target" className="section-title">匹配的实例</h2>
        {instances?.status === "loading" && !instances.data ? <Spinner label="读取实例" /> : null}
        {instances?.status === "error" ? <ErrorState error={instances.error} onRetry={reloadInstances} compact /> : null}
        {instances?.status === "success" && matches.length === 0 ? <EmptyState title="没有匹配的实例"
          description={cursor ? "已加载的实例中没有符合筛选的结果。" : `当前会话下没有 ${selectedCore.name}${version ? ` · Minecraft ${version}` : ""} 实例。可以切换筛选，有创建权限时也可使用「新建实例」。`} /> : null}
        {matches.length ? <>
          <label htmlFor="library-core-instance" className="field"><span className="field__label">选择实例</span>
            <select id="library-core-instance" className="field__input" value={selectedInstance?.id ?? ""} onChange={event => setInstanceId(event.target.value)}>
              <option value="">请选择</option>
              {matches.map(instance => <option key={instance.id} value={instance.id}>{instance.name} · {instance.mcVersion}</option>)}
            </select>
          </label>
          {selectedInstance ? <div className="components__toolbar library-target-actions">
            <StatusPill state={selectedInstance.state} reason={selectedInstance.stateReason} />
            <a href={routeToHash({ kind: "instance", id: selectedInstance.id, tab: "overview", focus: { kind: "core" } })} className="btn btn--primary">
              {canPrepare && selectedInstance.state === "stopped" ? "前往实例准备核心" : "查看实例核心"}
            </a>
            {canPrepare && selectedInstance.state !== "stopped" ? <p className="field-hint">准备核心前需要停止实例。</p> : null}
          </div> : null}
        </> : null}
        {cursor ? <div><Button onClick={() => void loadMore()} disabled={loadingMore}>{loadingMore ? "加载中…" : "加载更多实例"}</Button></div> : null}
        {moreError ? <ErrorState error={moreError} compact /> : null}
        {meta?.canPrepareCore === false ? <p className="field-hint">当前会话可查看核心。准备或安装需要实例操作权限。</p> : null}
      </section>
    </div>
  );
}
