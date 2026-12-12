import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ApiClient } from "../../api/client";
import type {
  CustomSource, CustomSourceConfiguration, CustomSourceInstall, CustomSourceKind, CustomSourceLoader,
  CustomSourceSearch, CustomSourceSelection,
} from "../../api/custom-sources";
import { ApiError } from "../../api/errors";
import type { InstanceSummary } from "../../api/types";
import { useAsync } from "../../app/hooks";
import { routeToHash } from "../../app/router";
import { Dialog } from "../../components/dialog";
import { Banner, Button, EmptyState, ErrorState, Spinner, formatBytes } from "../../components/primitives";
import type { MarketplaceInstallLookup } from "./types";

const labels = { core: "服务端核心", mod: "模组", plugin: "插件", modpack: "整合包" } as const;
const kinds = Object.keys(labels) as CustomSourceKind[];
const loaders: CustomSourceLoader[] = ["fabric", "forge", "neoforge", "vanilla"];

export interface CustomSourceMarketTarget {
  kind: CustomSourceKind;
  instanceId?: string;
}

type Search = { sourceId: string; input: CustomSourceSearch };
type Review = { sourceId: string; selection: CustomSourceSelection };
type Attempt = { key: string; sourceId: string; input: CustomSourceInstall };

export function CustomSourcesPanel({ api, target, active, instances, onInstalled, onOpen }: {
  api: ApiClient;
  target?: CustomSourceMarketTarget;
  active: boolean;
  instances: InstanceSummary[];
  onInstalled: () => void;
  onOpen: (id: string, tab: "overview" | "components") => void;
}) {
  const [catalog, reload] = useAsync(() => api.listCustomSources(), [api]);
  const [kind, setKind] = useState<CustomSourceKind>(target?.kind ?? "modpack");
  const [instanceId, setInstanceId] = useState(target?.instanceId ?? "");
  const [sourceId, setSourceId] = useState("");
  const [query, setQuery] = useState("");
  const [gameVersion, setGameVersion] = useState("");
  const [loader, setLoader] = useState<CustomSourceLoader | "">("");
  const [search, setSearch] = useState<Search | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [management, setManagement] = useState(false);
  const closeReview = useCallback(() => setReview(null), []);
  const closeManagement = useCallback(() => setManagement(false), []);
  const deepKind = target?.kind;
  const deepId = target?.instanceId;
  function clearSearch() {
    setSearch(null);
    closeReview();
  }
  useEffect(() => {
    if (!deepKind) return;
    setKind(deepKind);
    setInstanceId(deepId ?? "");
    setSearch(null);
    closeReview();
  }, [closeReview, deepId, deepKind]);

  const [results, retrySearch] = useAsync(async () => search ? {
    search, response: await api.searchCustomSource(search.sourceId, search.input),
  } : null, [api, search]);
  const response = results.data?.search === search ? results.data?.response : null;
  const sources = catalog.data?.sources.filter(source => source.enabled && source.kinds.includes(kind)) ?? [];
  const selected = sources.find(source => source.id === sourceId) ?? sources[0];
  const pack = kind === "modpack";
  const version = gameVersion.trim();
  const validVersion = !pack || !version || /^\d+\.\d+(?:\.\d+)?$/.test(version);
  const accessibleTarget = instances.some(instance => instance.id === instanceId);
  const result = selected?.id === search?.sourceId && (pack || accessibleTarget) ? response : null;

  function submitSearch(event: FormEvent) {
    event.preventDefault();
    if (!selected || (!pack && !accessibleTarget) || !validVersion) return;
    setSearch({
      sourceId: selected.id, input: { kind, q: query.trim(), ...(pack ? {
        gameVersion: version || undefined, loader: loader || undefined,
      } : { instanceId }) },
    });
  }

  function sourcesChanged() {
    clearSearch();
    reload();
  }

  if (catalog.status === "loading" && !catalog.data) return <Spinner label="加载自定义来源" />;
  if (catalog.status === "error") return <ErrorState error={catalog.error} onRetry={reload} />;
  if (!catalog.data) return null;

  return (
    <section className="custom-sources" aria-label="自定义来源">
      <header className="custom-sources__header">
        <p>使用管理员登记的公开 HTTPS 清单，按资源类型和目标实例筛选。</p>
        {catalog.data.canManage ? <Button onClick={() => setManagement(true)}>管理自定义来源</Button> : null}
      </header>
      <form onSubmit={submitSearch} className="form marketplace-search">
        <div className="marketplace-filters">
          <label className="field">
            <span className="field__label">自定义资源类型</span>
            <select className="field__input" value={kind} onChange={event => {
              setKind(event.target.value as CustomSourceKind); clearSearch();
            }}>
              {kinds.map(value => <option key={value} value={value}>{labels[value]}</option>)}
            </select>
          </label>
          <label className="field">
            <span className="field__label">自定义来源</span>
            <select className="field__input" disabled={sources.length === 0} value={selected?.id ?? ""} onChange={event => {
              setSourceId(event.target.value); clearSearch();
            }}>
              {!sources.length ? <option value="">此类资源暂无来源</option> : null}
              {sources.map(source => <option key={source.id} value={source.id}>{source.name} · {source.host}</option>)}
            </select>
          </label>
          {pack ? <>
            <label className="field">
              <span className="field__label">Minecraft 版本（选填）</span>
              <input className="field__input" value={gameVersion} maxLength={24} placeholder="不限，如 1.21.4"
                aria-invalid={!validVersion || undefined} onChange={event => { setGameVersion(event.target.value); clearSearch(); }} />
            </label>
            <label className="field">
              <span className="field__label">加载器（选填）</span>
              <select className="field__input" value={loader} onChange={event => { setLoader(event.target.value as CustomSourceLoader | ""); clearSearch(); }}>
                <option value="">全部加载器</option>
                {loaders.map(value => <option key={value} value={value}>{value}</option>)}
              </select>
            </label>
          </> : <label className="field">
            <span className="field__label">自定义安装目标</span>
            <select className="field__input" value={accessibleTarget ? instanceId : ""} onChange={event => {
              setInstanceId(event.target.value); clearSearch();
            }}>
              <option value="">选择实例</option>
              {instances.map(instance => (
                <option key={instance.id} value={instance.id}>{instance.name} · {instance.mcVersion} · {typeof instance.core === "string" ? instance.core : instance.core.type}</option>
              ))}
            </select>
          </label>}
          <label className="field">
            <span className="field__label">搜索自定义资源</span>
            <input className="field__input" value={query} maxLength={100} onChange={event => { setQuery(event.target.value); clearSearch(); }} placeholder="名称、ID 或版本" />
          </label>
        </div>
        <div className="custom-sources__actions">
          <Button type="submit" variant="primary" disabled={!selected || (!pack && !accessibleTarget) || !validVersion}>搜索所选来源</Button>
        </div>
      </form>
      {!sources.length ? <EmptyState title="暂无可用自定义来源" description={catalog.data.canManage ? "在管理中添加此类型的清单，或启用已有来源。" : "管理员启用此类来源后即可搜索。"} /> : null}
      {search && results.status === "loading" ? <Spinner label="搜索自定义来源" /> : null}
      {search && results.status === "error" ? <ErrorState error={results.error} onRetry={retrySearch} /> : null}
      {result && result.results.length === 0 ? <EmptyState title="没有符合条件的资源" description="可以更换来源、关键词或兼容性条件。" /> : null}
      {result && search && result.results.length ? (
        <ul className="custom-sources__list" aria-label="自定义搜索结果">
          {result.results.map(entry => (
            <li className="binding-card custom-sources__header" key={entry.id}>
              <div>
                <strong>{entry.name}</strong>
                <p className="field-hint">{entry.version} · Minecraft {entry.gameVersion} · {entry.loader ?? entry.provider ?? labels[entry.kind]}</p>
              </div>
              <Button onClick={() => setReview({
                sourceId: search.sourceId, selection: { kind: search.input.kind, entryId: entry.id, instanceId: search.input.instanceId },
              })}>安装预检</Button>
            </li>
          ))}
        </ul>
      ) : null}
      {active && management && catalog.data.canManage ? (
        <SourceManagement api={api} sources={catalog.data.sources} onChanged={sourcesChanged} onClose={closeManagement} />
      ) : null}
      {review && result ? <InstallReview key={`${review.sourceId}:${review.selection.entryId}:${review.selection.instanceId ?? ""}`}
        api={api} review={review} active={active} onClose={closeReview} onInstalled={onInstalled} onOpen={onOpen} /> : null}
    </section>
  );
}

function SourceManagement({ api, sources, onChanged, onClose }: {
  api: ApiClient;
  sources: CustomSource[];
  onChanged: () => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [selectedKinds, setSelectedKinds] = useState<CustomSourceKind[]>([]);
  const [trusted, setTrusted] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [removeId, setRemoveId] = useState<string | null>(null);
  const [editId, setEditId] = useState<string | null>(null);
  const locked = useRef(false);
  const nameField = useRef<HTMLInputElement>(null);

  async function mutate(action: () => Promise<unknown>, after?: () => void) {
    if (locked.current) return;
    locked.current = true;
    setWorking(true);
    setError(null);
    try {
      await action();
      after?.();
      onChanged();
    } catch (failure) {
      setError(failure);
    } finally {
      locked.current = false;
      setWorking(false);
    }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || !url.trim() || !selectedKinds.length || !trusted) return;
    const input: CustomSourceConfiguration = { name: name.trim(), manifestUrl: url.trim(), kinds: selectedKinds, trustConfirmed: true };
    void mutate(() => editId ? api.updateCustomSource(editId, input) : api.addCustomSource(input), reset);
  }

  function edit(source: CustomSource) {
    setEditId(source.id);
    setName(source.name);
    setUrl(source.manifestUrl ?? "");
    setSelectedKinds(source.kinds);
    setTrusted(false);
    nameField.current?.focus();
  }

  function reset() {
    setEditId(null); setName(""); setUrl(""); setSelectedKinds([]); setTrusted(false);
  }

  return (
    <div className="marketplace-review">
      <Dialog open title="管理自定义来源" onClose={onClose} footer={<Button onClick={onClose}>关闭</Button>}>
        <details className="marketplace-source">
          <summary>支持的来源清单格式</summary>
          <p>MC-001 JSON v1，最多 512 KiB、256 条资源。清单和文件须使用同一公开 HTTPS 主机，地址不可带凭据、查询参数或片段。</p>
          <p>核心接受能匹配官方 SHA-256 的 Paper／Folia 精确构建。模组与插件使用 JAR，整合包使用 Modrinth .mrpack，包内依赖仍通过既有 Modrinth 下载规则校验。</p>
          <pre className="custom-sources__example">{JSON.stringify({
            schemaVersion: 1,
            entries: [{ id: "example", name: "示例插件", kind: "plugin", version: "1.0.0", gameVersion: "1.21.4",
              url: "https://files.example.org/example.jar", fileName: "example.jar", size: 1024, sha256: "<64 位十六进制>" }],
          }, null, 2)}</pre>
          <p>模组另填 loader（fabric、forge 或 neoforge），整合包可另用 vanilla；核心另填 provider 与数字字符串 build。Folia 插件需提供 foliaCompatible=true。license 可选。</p>
        </details>
        {sources.length ? <ul className="custom-sources__list" aria-label="已登记的来源">
          {sources.map(source => (
            <li className="binding-card" key={source.id}>
              <strong>{source.name} · {source.enabled ? "已启用" : "已停用"}</strong>
              <p className="field-hint">{source.manifestUrl ?? source.host}</p>
              <p className="field-hint">{source.kinds.map(kind => labels[kind]).join("、")}</p>
              {removeId === source.id ? (
                <div className="custom-sources__actions">
                  <span role="status">删除登记的来源？已有实例和安装记录会保留。</span>
                  <Button disabled={working} onClick={() => setRemoveId(null)}>取消</Button>
                  <Button disabled={working} variant="danger" onClick={() => void mutate(() => api.deleteCustomSource(source.id), () => setRemoveId(null))}>确认删除来源</Button>
                </div>
              ) : <div className="custom-sources__actions">
                <Button disabled={working} onClick={() => void mutate(() => api.setCustomSourceEnabled(source.id, !source.enabled))}>{source.enabled ? "停用" : "启用"}</Button>
                <Button disabled={working} onClick={() => edit(source)}>编辑来源</Button>
                <Button disabled={working} variant="ghost" onClick={() => setRemoveId(source.id)}>删除来源</Button>
              </div>}
            </li>
          ))}
        </ul> : null}
        <form className="form" onSubmit={save}>
          <label className="field">
            <span className="field__label">来源名称</span>
            <input ref={nameField} className="field__input" required maxLength={80} value={name} onChange={event => setName(event.target.value)} />
          </label>
          <label className="field">
            <span className="field__label">HTTPS 清单地址</span>
            <input className="field__input" type="url" required maxLength={2048} value={url} onChange={event => setUrl(event.target.value)} />
          </label>
          <fieldset className="custom-sources__choices">
            <legend>启用的资源类型</legend>
            {kinds.map(kind => <label key={kind}>
              <input type="checkbox" checked={selectedKinds.includes(kind)} onChange={event => setSelectedKinds(values =>
                event.target.checked ? [...values, kind] : values.filter(value => value !== kind))} /> {labels[kind]}
            </label>)}
          </fieldset>
          <label><input type="checkbox" checked={trusted} onChange={event => setTrusted(event.target.checked)} /> 我信任该清单发布者并允许读取清单</label>
          {error ? <ErrorState error={error} compact /> : null}
          <div className="custom-sources__actions">
            {editId ? <Button onClick={reset} disabled={working}>取消编辑</Button> : null}
            <Button type="submit" variant="primary" disabled={working || !name.trim() || !url.trim() || !selectedKinds.length || !trusted}>
              {editId ? "验证并保存来源" : "验证并添加来源"}
            </Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}

function InstallReview({ api, review, active, onClose, onInstalled, onOpen }: {
  api: ApiClient;
  review: Review;
  active: boolean;
  onClose: () => void;
  onInstalled: () => void;
  onOpen: (id: string, tab: "overview" | "components") => void;
}) {
  const [planState, replan] = useAsync(() => api.planCustomSourceInstall(review.sourceId, review.selection), [api, review]);
  const [trusted, setTrusted] = useState(false);
  const [name, setName] = useState("");
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [status, setStatus] = useState<MarketplaceInstallLookup | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const pending = useRef(false);
  const notified = useRef("");
  const plan = planState.data?.plan;
  const operation = status?.operation;
  const settling = status?.operation && status.settling;
  const terminal = operation?.state === "succeeded" || operation?.state === "failed" || operation?.state === "cancelled";
  const pack = review.selection.kind === "modpack";

  useEffect(() => {
    if (!attempt || !status || (terminal && !settling) || error) return;
    let disposed = false;
    const timeout = setTimeout(() => {
      void api.getMarketplaceInstallAttempt(attempt.key).then(value => {
        if (!disposed) setStatus(value);
      }, failure => {
        if (!disposed) setError(failure);
      });
    }, 600);
    return () => { disposed = true; clearTimeout(timeout); };
  }, [api, attempt, error, settling, status, terminal]);

  useEffect(() => {
    if (operation?.state === "succeeded" && notified.current !== operation.id) {
      notified.current = operation.id;
      onInstalled();
    }
  }, [onInstalled, operation]);

  async function submit(retry: Attempt | null = null) {
    if (pending.current) return;
    if (!retry && (!plan?.installable || !trusted || (pack && !name.trim()))) return;
    const current: Attempt = retry ?? {
      key: crypto.randomUUID(),
      sourceId: review.sourceId,
      input: { ...review.selection, reviewId: plan!.reviewId, expectedSha256: plan!.file.sha256,
        confirm: true, trustConfirmed: true, ...(pack ? { name: name.trim() } : {}) },
    };
    pending.current = true;
    setAttempt(current);
    setWorking(true);
    setError(null);
    try {
      setStatus(await api.installFromCustomSource(current.sourceId, current.input, current.key));
    } catch (failure) {
      setError(failure);
    } finally {
      pending.current = false;
      setWorking(false);
    }
  }

  async function recover() {
    if (!attempt || pending.current) return;
    pending.current = true;
    setWorking(true);
    setError(null);
    try {
      setStatus(await api.getMarketplaceInstallAttempt(attempt.key));
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 404 && !status) {
        pending.current = false;
        await submit(attempt);
      } else {
        setError(failure);
      }
    } finally {
      pending.current = false;
      setWorking(false);
    }
  }

  function reviewAgain() {
    setAttempt(null);
    setStatus(null);
    setError(null);
    setTrusted(false);
    replan();
  }

  const close = useCallback(() => {
    if (!pending.current) onClose();
  }, [onClose]);
  const instanceId = operation?.state === "succeeded" && (plan?.target?.id ?? operation.result?.instanceId);
  const uncertainRequest = error && !(error instanceof ApiError && error.status >= 400 && error.status < 500 &&
    ![408, 429].includes(error.status) && error.code !== "MARKETPLACE_ATTEMPT_UNRESOLVED");
  const closeDisabled = working || Boolean(attempt && ((!status && uncertainRequest) || (status && (!terminal || settling))));
  const closeReview = useCallback(() => {
    if (!closeDisabled) close();
  }, [close, closeDisabled]);

  return (
    <div className="marketplace-review">
      <Dialog open={active} title="自定义来源安装预检" onClose={closeReview} footer={<>
        <Button data-cancel="true" onClick={closeReview} disabled={closeDisabled}>关闭</Button>
        {!attempt ? <Button variant="primary" disabled={planState.status !== "success" || !plan?.installable || !trusted || (pack && !name.trim())}
          onClick={() => void submit()}>{pack ? "确认并创建新实例" : "确认下载安装"}</Button> : null}
      </>}>
        {planState.status === "loading" ? <Spinner label="读取安装预检" /> : null}
        {planState.status === "error" ? <ErrorState error={planState.error} onRetry={replan} /> : null}
        {plan && planState.status === "success" ? <>
          <p><strong>{plan.name} · {plan.version}</strong></p>
          <dl className="facts-grid">
            <div className="fact"><dt>来源</dt><dd>{plan.sourceName} · {plan.host}</dd></div>
            <div className="fact"><dt>资源版本</dt><dd>Minecraft {plan.gameVersion}{plan.loader ? ` · ${plan.loader}` : ""}{plan.provider ? ` · ${plan.provider} #${plan.build}` : ""}</dd></div>
            <div className="fact"><dt>安装目标</dt><dd>{plan.target?.name ?? "新实例"}</dd></div>
            <div className="fact"><dt>文件</dt><dd>{plan.file.fileName} · {formatBytes(plan.file.size)}</dd></div>
            <div className="fact"><dt>许可证</dt><dd>{plan.license ?? "来源未声明"}</dd></div>
            <div className="fact"><dt>SHA-256</dt><dd className="mono custom-sources__hash">{plan.file.sha256}</dd></div>
          </dl>
          <p className="field-hint">{plan.verification === "official-sha256-matched"
            ? "SHA-256 已与官方精确构建核对。下载完成后会校验文件字节。"
            : "SHA-256 由自定义来源提供，下载完成后会校验文件字节。"}</p>
          {plan.blockers.map(item => <Banner key={item.code} tone="danger">{item.message}</Banner>)}
          {plan.warnings.map(item => <Banner key={item.code} tone="warning">{item.message}</Banner>)}
          {plan.installable && !attempt ? <>
            {pack ? <label className="field">
              <span className="field__label">新实例名称</span>
              <input className="field__input" maxLength={80} value={name} onChange={event => setName(event.target.value)} />
            </label> : null}
            <p className="field-hint">{pack ? "导入会自动分配端口并使用本机回环，安装后可到实例配置 Java 和核心。"
              : "安装完成后可在目标实例检查文件；首次启动仍需明确确认 EULA 和核心信任。"}</p>
            <label><input type="checkbox" checked={trusted} onChange={event => setTrusted(event.target.checked)} /> 我信任该来源并确认上述安装内容</label>
          </> : null}
        </> : null}
        {attempt ? <div className="custom-sources__status" aria-live="polite">
          {working ? <p>正在确认安装任务……</p> : null}
          {settling ? <p>正在清理安装任务……</p> : null}
          {status && !terminal && !settling ? <p>正在验证并安装{operation?.progress?.bytes ? `（已下载 ${formatBytes(operation.progress.bytes)}）` : "……"}</p> : null}
          {instanceId ? <Banner tone="success">安装成功 <Button onClick={() => {
            onOpen(instanceId, pack || review.selection.kind === "core" ? "overview" : "components");
            onClose();
          }}>打开实例</Button>{" "}
            <a href={routeToHash({ kind: "library", section: "sources", instanceId })} onClick={onClose}>查看安装文件与校验记录</a>
          </Banner> : null}
          {operation && (operation.state === "failed" || operation.state === "cancelled") && !settling ? (
            <Banner tone="danger">{operation.error?.message ?? (operation.state === "cancelled" ? "安装已取消" : "安装失败")}{operation.error?.code ? `（${operation.error.code}）` : ""}</Banner>
          ) : null}
          {status?.retryable ? <Button onClick={reviewAgain}>重新预检</Button> : null}
          {error ? <>
            <ErrorState error={error} compact />
            <Button disabled={working} onClick={() => void recover()}>恢复安装任务</Button>
          </> : null}
        </div> : null}
      </Dialog>
    </div>
  );
}
