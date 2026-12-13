import { useState } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { DownloadRecord, DownloadSourceList, Meta } from "../../api/types";
import type { DownloadResourceRef } from "../../api/download-resources";
import { useAsync } from "../../app/hooks";
import { routeToHash } from "../../app/router";
import { Banner, Button, CapabilityNotice, EmptyState, ErrorState, Spinner, formatBytes, formatRelative } from "../../components/primitives";
import { ResourceFileActions } from "./ResourceFileActions";
import "./download-sources.css";

const ARTIFACT_KIND = { core: "核心", component: "组件", archive: "导入归档", installer: "加载器安装器" };
const VERIFICATION = {
  publisher: "已记录发布方校验",
  recorded: "仅记录文件摘要",
  unverified: "来源未核实",
};
const SOURCE_KIND: Record<string, string> = {
  vanilla: "原版核心", paper: "Paper 核心", purpur: "Purpur 核心", folia: "Folia 核心",
  fabric: "Fabric", forge: "Forge", neoforge: "NeoForge", "java-runtime": "Java 运行时",
  modpack: "整合包", mod: "模组", plugin: "插件", datapack: "数据包",
};
const HASH = { md5: "MD5", sha1: "SHA-1", sha256: "SHA-256", sha512: "SHA-512" };

function hashLabel(algorithm: string) {
  return HASH[algorithm as keyof typeof HASH] ?? algorithm.toUpperCase();
}

export function DownloadSourcesPanel({ api, meta, downloadInstanceId }: { api: ApiClient; meta: Meta; downloadInstanceId?: string }) {
  const enabled = meta.capabilities.downloadSources !== false;
  const [filter, setFilter] = useState("");
  const [picked, setPicked] = useState<{ meta: Meta; id: string } | null>(() => downloadInstanceId ? { meta, id: downloadInstanceId } : null);
  const [extra, setExtra] = useState<{ meta: Meta; instances: DownloadSourceList["instances"]; cursor: string | null } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<unknown>(null);
  const [catalog, reloadCatalog] = useAsync(async () => enabled
    ? { meta, value: await api.listDownloadSources() } : null, [api, enabled, meta]);
  const selection = enabled && picked?.meta === meta ? picked.id : "";
  const [downloads, reloadDownloads] = useAsync(async () => selection
    ? { meta, value: await api.getInstanceDownloads(selection) } : null, [api, selection, meta]);
  const listed = catalog.data?.meta === meta ? catalog.data.value : null;
  const additional = extra?.meta === meta ? extra : null;
  const instances = [...(listed?.instances ?? []), ...(additional?.instances ?? [])];
  const cursor = additional ? additional.cursor : listed?.nextCursor;
  const files = downloads.status === "success" && downloads.data?.meta === meta &&
      downloads.data.value.instanceId === selection ? downloads.data.value : null;

  async function loadMore() {
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const next = await api.listDownloadSources(cursor);
      const ids = new Set(instances.map(instance => instance.id));
      setExtra({ meta, instances: [...(additional?.instances ?? []), ...next.instances.filter(instance => !ids.has(instance.id))], cursor: next.nextCursor });
    } catch (error) {
      setMoreError(error);
    } finally {
      setLoadingMore(false);
    }
  }

  if (!enabled || (catalog.error instanceof ApiError && catalog.error.status === 404)) {
    return <CapabilityNotice title="下载来源与文件不可用" detail="当前后端未提供下载记录接口。" />;
  }
  if (catalog.status === "error") return <ErrorState error={catalog.error} onRetry={reloadCatalog} />;
  if (!listed) return <Spinner label="正在读取下载来源" />;
  const query = filter.trim().toLowerCase();
  const sources = listed.sources.filter(source =>
    [source.name, ...source.kinds.map(kind => SOURCE_KIND[kind] ?? kind)].join(" ").toLowerCase().includes(query));
  const sourceNames = new Map(listed.sources.map(source => [source.id, source.name]));

  return (
    <div className="download-sources">
      <section aria-labelledby="download-files-title" className="download-sources__section library-section">
        <h2 className="section-title" id="download-files-title">已下载的实例文件</h2>
        {instances.length === 0 ? (
          <EmptyState title="没有可查看的实例" description="此会话有权访问的实例会显示在这里。" />
        ) : (
          <>
            <label className="field">
              <span className="field__label">实例</span>
              <select className="field__input" value={selection} onChange={event => setPicked({ meta, id: event.target.value })}>
                <option value="">选择实例</option>
                {instances.map(instance => <option value={instance.id} key={instance.id}>{instance.name}</option>)}
              </select>
            </label>
            {cursor ? <div><Button onClick={() => void loadMore()} disabled={loadingMore}>{loadingMore ? "加载中…" : "加载更多实例"}</Button></div> : null}
            {moreError ? <ErrorState error={moreError} compact /> : null}
            {!selection ? <p className="field-hint">选择实例以查看它的文件记录。</p> : null}
          </>
        )}
        {selection && downloads.status === "loading" ? <Spinner label="正在读取实例文件记录" /> : null}
        {selection && downloads.status === "error" ? <ErrorState error={downloads.error} onRetry={reloadDownloads} /> : null}
        {files ? (
          <>
            {files.incomplete ? <Banner tone="warning">部分实例记录暂时不可读取。</Banner> : null}
            {files.records.length === 0 ? (
              <EmptyState title="没有文件记录" description="安装核心、组件或导入归档后，有回执的文件会在这里显示。" />
            ) : (
              <>

                <ul className="download-sources__records">
                  {files.records.map((record, index) => (
                    <li key={`${record.kind}-${record.name}-${record.hashes.sha256}-${index}`}>
                      <RecordDetails record={record} sourceNames={sourceNames} api={api}
                        instanceId={files.instanceId} manage={meta.canInspectDownloadResources} onRemoved={reloadDownloads} />
                    </li>
                  ))}
                </ul>
              </>
            )}
            {files.truncated ? <p className="field-hint">仅显示此实例最近的 200 条文件记录。</p> : null}
          </>
        ) : null}
      </section>
      <section className="download-sources__section library-section" aria-labelledby="download-source-title">
        <div className="library-section__heading">
          <h2 className="section-title" id="download-source-title">下载来源</h2>
          <input type="search" aria-label="筛选下载来源" placeholder="按来源或资源类型筛选"
            className="field__input" value={filter} onChange={event => setFilter(event.target.value)} />
        </div>
        {meta.capabilities.marketplace ? <p className="field-hint">搜索整合包、模组或插件可前往<a href={routeToHash({ kind: "marketplace" })}>资源市场</a>。</p> : null}
        <ul className="download-sources__catalog">
          {sources.map(source => (
            <li key={source.id}>
              <strong>{source.name}</strong>
              <span>{source.official ? "官方发布源" : "社区发布平台"}</span>
              <span>{source.kinds.map(kind => SOURCE_KIND[kind] ?? kind).join(" · ")}</span>
              <details className="library-details"><summary>校验算法</summary>
                <span>{source.hashAlgos.map(hashLabel).join(" / ") || "未提供"}</span>
              </details>
            </li>
          ))}
        </ul>
        {!sources.length && <EmptyState title={query ? "没有匹配的来源" : "暂无下载来源"}
          action={query && <Button variant="ghost" onClick={() => setFilter("")}>清空筛选</Button>} />}
      </section>
    </div>
  );
}

function RecordDetails({ record, sourceNames, api, instanceId, manage, onRemoved }: {
  record: DownloadRecord; sourceNames: Map<string, string>; api: ApiClient; instanceId: string; manage?: boolean; onRemoved: () => void;
}) {
  const source = record.source === "local" ? "本地文件" : record.source ? sourceNames.get(record.source) ?? "未记录" : "未记录";
  const resource: DownloadResourceRef | null = record.kind === "core" ? { kind: "core", id: instanceId } :
    (record.kind === "archive" || record.kind === "installer") && record.hashes.sha256
      ? { kind: record.kind, instanceId, id: record.hashes.sha256 } :
    record.componentId ? { kind: "component", instanceId, id: record.componentId } : null;
  return (
    <details className="download-record">
      <summary>
        <strong>{record.name}</strong>
        <span>{ARTIFACT_KIND[record.kind]} · {source} · {VERIFICATION[record.verification]}</span>
      </summary>
      <dl className="facts-grid">
        <div className="fact"><dt>来源</dt><dd>{source}{record.host ? ` · ${record.host}` : ""}</dd></div>
        <div className="fact"><dt>版本</dt><dd>{record.version ?? "未记录"}</dd></div>
        <div className="fact"><dt>大小</dt><dd>{formatBytes(record.size)}</dd></div>
        {record.recordedAtMs !== null ? <div className="fact"><dt>记录时间</dt><dd>{formatRelative(record.recordedAtMs)}</dd></div> : null}
        {Object.entries(record.hashes).map(([algorithm, hash]) => (
          <div className="fact" key={algorithm}><dt>{hashLabel(algorithm)}</dt><dd className="mono">{hash}</dd></div>
        ))}
      </dl>
      {manage && resource ? <ResourceFileActions api={api} resource={resource} onRemoved={onRemoved} /> : null}
      {resource?.kind === "component" ? <a href={routeToHash({ kind: "instance", id: instanceId, tab: "components" })}>前往实例的组件与配置</a> : null}
    </details>
  );
}
