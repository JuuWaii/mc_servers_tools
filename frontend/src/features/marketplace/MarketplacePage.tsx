import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ApiClient } from "../../api/client";
import { isUnauthorized } from "../../api/errors";
import type { ComponentPlan, InstanceSummary } from "../../api/types";
import { useAsync } from "../../app/hooks";
import { routeToHash } from "../../app/router";
import { MarketArt, ServerIsland } from "../../components/WorldArt";
import { IconSearch, IconStore, IconX } from "../../components/icons";
import { Dialog } from "../../components/dialog";
import { Banner, Button, CapabilityNotice, EmptyState, ErrorState, Spinner, formatBytes } from "../../components/primitives";
import { checkCatalogPlan, cooldown, rememberWait, useMarketplaceWait, WaitingForCatalog } from "./catalogWait";
import { PlanRecovery } from "./PlanRecovery";
import { PartialFeedback, SearchFeedback, useMarketplaceSearch } from "./useMarketplaceSearch";
import { ReleasePicker, UnlistedWarning } from "./ReleasePicker";
import { checkSelection, releaseRequest, selectRelease, type Selection } from "./releaseSelection";
import type { MarketplaceHit, MarketplaceKind, MarketplacePackLoader, MarketplacePackPlan, MarketplaceSearch, MarketplaceSearchResponse, MarketplaceTarget } from "./types";
import { canRetry, installedInstance, matchingAttempt, useMarketplaceInstalls } from "./useMarketplaceInstalls";
import type { InstallAttempt, InstallIntent, MarketplaceInstalls } from "./useMarketplaceInstalls";
import { installFailure, installProgress } from "./installProgress";
import { CustomSourcesPanel } from "./CustomSourcesPanel";
import type { CustomSourceMarketTarget } from "./CustomSourcesPanel";
import "./marketplace.css";

const KIND_LABEL = { modpack: "整合包", mod: "模组", plugin: "插件" };
const SHA512 = /^[a-f0-9]{128}$/i;
const GAME_VERSION = /^\d+\.\d+(?:\.\d+)?$/;
const LOADER_LABELS: Record<string, string> = {
  fabric: "Fabric", forge: "Forge", neoforge: "NeoForge", quilt: "Quilt",
  paper: "Paper", purpur: "Purpur", folia: "Folia", bukkit: "Bukkit", spigot: "Spigot", vanilla: "Vanilla",
};

type Choice = { item: MarketplaceHit; search: MarketplaceSearchResponse; request: MarketplaceSearch; client: ApiClient };
type Review = { mode: "pack"; plan: MarketplacePackPlan } |
  { mode: "component"; selection: Selection; target: MarketplaceTarget; kind: "mod" | "plugin"; plan: ComponentPlan & { gameVersions?: string[]; loaders?: string[] } };

function loaderName(value: string): string {
  const key = value.toLowerCase().replace(/-loader$/, "");
  return Object.hasOwn(LOADER_LABELS, key) ? LOADER_LABELS[key]! : value;
}

function instancePlatform(instance: InstanceSummary): string {
  const core = typeof instance.core === "string" ? instance.core : instance.core.type;
  const loader = instance.loader ?? (typeof instance.core === "string" ? null : instance.core.loader);
  return loaderName(loader || core);
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function projectLicense(license: unknown): string {
  if (license && typeof license === "object") {
    return asText("id" in license ? license.id : null) || asText("name" in license ? license.name : null);
  }
  return asText(license);
}

export function MarketplacePage({ api, active = true, available, recoveryScope, customTarget, instances, onInstalled, onOpen }: {
  api: ApiClient;
  active?: boolean;
  available: boolean;
  recoveryScope?: string;
  customTarget?: CustomSourceMarketTarget;
  instances: InstanceSummary[];
  onInstalled: () => void;
  onOpen: (id: string, tab: "overview" | "components") => void;
}) {
  const [kind, setKind] = useState<MarketplaceKind>("modpack");
  const [instanceId, setInstanceId] = useState("");
  const [gameVersion, setGameVersion] = useState("");
  const [loader, setLoader] = useState<MarketplacePackLoader | "">("");
  const [verifyRelease, setVerifyRelease] = useState(false);
  const queryField = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [choice, setChoice] = useState<Choice | null>(null);
  const [sourceMode, setSourceMode] = useState<"official" | "custom">(customTarget ? "custom" : "official");
  const deepKind = customTarget?.kind;
  const deepId = customTarget?.instanceId;
  useEffect(() => {
    if (!deepKind) return;
    setSourceMode("custom");
  }, [deepKind, deepId]);
  const installs = useMarketplaceInstalls(api, recoveryScope, available && active, onInstalled);
  const wrapper = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const scrollTop = useRef(0);
  const selectedInstance = instances.find(instance => instance.id === instanceId);
  const targetMissing = Boolean(instanceId && !selectedInstance);
  const browsePack = kind === "modpack" && !instanceId;
  const browseVersion = gameVersion.trim();
  const invalidVersion = browsePack && browseVersion.length > 0 && !GAME_VERSION.test(browseVersion);
  const selectedReview = useRef(false);
  selectedReview.current = choice !== null;
  useLayoutEffect(() => {
    if (!active) return;
    const scroller = wrapper.current?.closest<HTMLElement>("main");
    if (scroller) scroller.scrollTop = scrollTop.current;
    if (!selectedReview.current) heading.current?.focus({ preventScroll: true });
    function saveScroll() {
      if (scroller) scrollTop.current = scroller.scrollTop;
    }
    scroller?.addEventListener("scroll", saveScroll);
    return () => scroller?.removeEventListener("scroll", saveScroll);
  }, [active]);
  const closeReview = useCallback(() => {
    setChoice(null);
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  }, []);
  const lookup = useMarketplaceSearch(api, selectedInstance, JSON.stringify([available, sourceMode, recoveryScope]));
  const result = lookup.page?.data;
  const search = lookup.page?.request;
  const canContinue = !!lookup.next;
  const action = lookup.pending?.action ?? lookup.failure?.read?.action;
  const paging = action === "previous" || action === "next";
  useLayoutEffect(() => {
    if (choice && choice.search !== result) setChoice(null);
  }, [choice, result]);
  const searchUnavailable = (kind !== "modpack" && !selectedInstance) || targetMissing || invalidVersion;

  function clearSearch() {
    lookup.clear();
    setChoice(null);
  }

  function resetFilters() {
    clearSearch();
    setQuery("");
    setInstanceId("");
    setGameVersion("");
    setLoader("");
    queryField.current?.focus();
  }

  function requestSearch(event: FormEvent) {
    event.preventDefault();
    if (searchUnavailable || lookup.busy) return;
    setChoice(null);
    void lookup.search({
      kind, q: query.trim(), instanceId: instanceId || undefined,
      ...(kind !== "modpack" && verifyRelease ? { verifyRelease: true } : {}),
      ...(browsePack && browseVersion ? { gameVersion: browseVersion } : {}),
      ...(browsePack && loader ? { loader } : {}),
    });
  }

  if (!available) return active ? <CapabilityNotice title="资源市场不可用" detail="当前后端未启用资源市场。" /> : null;

  return (
    <section ref={wrapper} hidden={!active} className="page marketplace-page" aria-labelledby="marketplace-title">
      <header className="page__header">
        <h1 className="page__title" id="marketplace-title" ref={heading} tabIndex={-1}><IconStore size={22} />资源市场</h1>
        <div className="marketplace-modes" role="group" aria-label="市场来源">
          <button type="button" className="marketplace-mode"
            aria-pressed={sourceMode === "official"} onClick={() => setSourceMode("official")}>Modrinth</button>
          <button type="button" className="marketplace-mode"
            aria-pressed={sourceMode === "custom"} onClick={() => setSourceMode("custom")}>自定义来源</button>
        </div>
      </header>
      {sourceMode === "custom" && <CustomSourcesPanel api={api} target={customTarget} active={active}
        instances={instances} onInstalled={onInstalled} onOpen={onOpen} />}
      <div className="marketplace-official" hidden={sourceMode !== "official"}>
        {!choice && installs.attempts.length ? (
          <section className="marketplace-attempts" aria-labelledby="marketplace-attempts-title">
            <h2 className="section-title" id="marketplace-attempts-title">安装任务</h2>
            {installs.storageError ? <ErrorState error={installs.storageError} compact /> : null}
            <ul>
              {installs.attempts.map(attempt => (
                <li key={attempt.key} className="binding-card">
                  <strong>{attempt.intent.title}</strong>
                  <p className="field-hint">{attempt.intent.mode === "pack" ? attempt.intent.body.name : attempt.intent.targetName}</p>
                  <InstallResult attempt={attempt} installs={installs} onOpen={onOpen} />
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        <form onSubmit={requestSearch} className="marketplace-search form">
          <div className="marketplace-searchbar">
            <div className="marketplace-query">
              <IconSearch size={18} />
              <label htmlFor="marketplace-name" className="sr-only">搜索名称</label>
              <input id="marketplace-name" ref={queryField} value={query} maxLength={120} onChange={event => { setQuery(event.target.value); clearSearch(); }} placeholder="输入资源名称，或留空浏览" />
              {query && <button type="button" className="icon-btn" aria-label="清空搜索词"
                onClick={() => { setQuery(""); clearSearch(); queryField.current?.focus(); }}><IconX /></button>}
            </div>
            <Button type="submit" variant="primary" disabled={searchUnavailable || lookup.busy}>搜索 Modrinth</Button>
          </div>
          <div className="marketplace-filters">
            <label className="field">
              <span className="field__label">资源类型</span>
              <select className="field__input" value={kind} onChange={event => { setKind(event.target.value as MarketplaceKind); clearSearch(); }}>
                <optgroup label="新建实例"><option value="modpack">整合包</option></optgroup>
                <optgroup label="安装到已有实例">
                  <option value="mod">模组</option>
                  <option value="plugin">插件</option>
                </optgroup>
              </select>
            </label>
            <label className="field">
              <span className="field__label">{kind === "modpack" ? "按实例兼容性筛选" : "安装目标实例"}</span>
              <select className="field__input" value={instanceId} onChange={event => { setInstanceId(event.target.value); clearSearch(); }}>
                <option value="">{kind === "modpack" ? "全部 Minecraft 版本" : "选择实例"}</option>
                {targetMissing ? <option value={instanceId} disabled>先前选择的实例已不可用</option> : null}
                {instances.map(instance => <option key={instance.id} value={instance.id}>{instance.name} · {instance.mcVersion} · {instancePlatform(instance)}</option>)}
              </select>
            </label>
            {browsePack ? (
              <>
                <label className="field">
                  <span className="field__label">Minecraft 版本（选填）</span>
                  <input className="field__input" value={gameVersion} onChange={event => { setGameVersion(event.target.value); clearSearch(); }}
                    placeholder="不限，如 1.21.4" maxLength={20} aria-invalid={invalidVersion || undefined}
                    aria-describedby={invalidVersion ? "marketplace-mcversion-hint" : undefined} />
                </label>
                <label className="field">
                  <span className="field__label">加载器</span>
                  <select className="field__input" value={loader} onChange={event => { setLoader(event.target.value as MarketplacePackLoader | ""); clearSearch(); }}>
                    <option value="">不限</option>
                    <option value="fabric">Fabric</option>
                    <option value="forge">Forge</option>
                    <option value="neoforge">NeoForge</option>
                  </select>
                </label>
              </>
            ) : null}
          </div>
          <div className="marketplace-context">
            <p className="field-hint">
              {selectedInstance
                ? `按 Minecraft ${selectedInstance.mcVersion} · ${instancePlatform(selectedInstance)} 筛选。`
                : browsePack ? "" : "选择目标实例后按 Minecraft 版本和加载器筛选。"}
              {kind === "modpack" ? " 整合包导入为独立新实例。" : " 安装时目标实例须已停止。"}
            </p>
            {(query || instanceId || gameVersion || loader) &&
              <button type="button" className="linkish" onClick={resetFilters}>清空搜索和筛选</button>}
          </div>
          {invalidVersion ? <p className="form-error" id="marketplace-mcversion-hint">Minecraft 版本格式如 1.21.4。</p> : null}
          {kind !== "modpack" ? <label className="checkline marketplace-verify">
            <input type="checkbox" checked={verifyRelease} onChange={event => { setVerifyRelease(event.target.checked); clearSearch(); }} />
            核对兼容发行文件
          </label> : null}
          {kind !== "modpack" && <p className="field-hint">勾选后可在安装计划中切换兼容版本。</p>}
        </form>
        {!search && !lookup.pending && !lookup.failure && !installs.attempts.length ? (
          <div className="marketplace-idle">
            <MarketArt />
            <h2>{kind === "modpack" ? "查找整合包" : `查找服务端${KIND_LABEL[kind]}`}</h2>
            {selectedInstance ? <p>已选「{selectedInstance.name}」。点击搜索后查询 Modrinth，安装前可核对版本与来源。</p>
              : <p>{kind === "modpack" ? "可按实例筛选兼容版本，也可留空搜索，浏览全部整合包。"
                : instances.length ? "先选择要安装到的实例，再按版本和加载器查找。" : "请先创建实例，或向管理员申请已有实例的访问权限。"}</p>}
            {!instanceId && instances.length > 0 && <div className="marketplace-targets" role="group" aria-label="快速选择实例">
              {instances.slice(0, 3).map(item => <button type="button" key={item.id} title={item.name}
                aria-label={`${kind === "modpack" ? "按实例筛选" : "选为安装目标"} ${item.name}`}
                onClick={() => { setInstanceId(item.id); clearSearch(); queryField.current?.focus(); }}>
                <ServerIsland id={item.id} />
                <span><strong>{item.name}</strong>{instancePlatform(item)} · {item.mcVersion}</span>
              </button>)}
            </div>}
          </div>
        ) : null}
        {!paging && <SearchFeedback search={lookup} label="正在查询 Modrinth" />}
        {result && search ? (
          <>
            {result.incompatibility ? <Banner tone="warning">{result.incompatibility}</Banner> : null}
            {result.incomplete && lookup.failure?.read?.action !== "check" ? <Banner tone="warning">
              部分发行文件暂时无法核对。<PartialFeedback data={result} request={search} />
              {!lookup.until && <>可重试本页{canContinue ? "或继续浏览" : ""}。</>}
              <Button disabled={lookup.busy} onClick={() => void lookup.check(search)}>重试本页</Button>
            </Banner> : null}
            {!result.incompatibility && !lookup.pending && !lookup.failure && result.results.length === 0 ? <EmptyState
              title={result.incomplete ? "本页尚未确认匹配项" : canContinue ? "本页没有符合条件的资源" : "没有匹配的服务端资源"}
              description={result.incomplete ? "有项目尚未核对，暂时无法确定是否匹配。" : canContinue ? "下一页仍可能有匹配项。" : "试试其他名称或筛选条件。"} /> : null}
            {result.results.length > 0 ? (
              <>
                <p className="section-hint marketplace-result-summary" role="status">
                  {KIND_LABEL[result.kind]}{search.q ? ` · “${search.q}”` : ""} · {search.verifyRelease
                    ? `本页 ${lookup.page?.verified.size} 个兼容结果`
                    : `显示第 ${result.offset + 1}–${result.offset + result.results.length} 项，共 ${result.totalHits} 项`}
                </p>
                <div className="table-wrap marketplace-results">
                  <table className="table" role="table">
                    <caption className="sr-only">Modrinth 搜索结果</caption>
                    <thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">资源</th><th scope="col" role="columnheader">服务端支持</th><th scope="col" role="columnheader">许可证</th><th scope="col" role="columnheader">操作</th></tr></thead>
                    <tbody role="rowgroup">{result.results.map(item => (
                      <tr key={item.id} role="row">
                        <td role="cell" className="marketplace-result-title">
                          <strong>{item.title}</strong>
                          {item.description ? <span className="cell-sub">{item.description}</span> : null}
                          {item.categories?.some(category => Object.hasOwn(LOADER_LABELS, category)) ? (
                            <span className="cell-sub">加载器 {item.categories.filter(category => Object.hasOwn(LOADER_LABELS, category)).map(loaderName).join(" · ")}</span>
                          ) : null}
                        </td>
                        <td role="cell"><span className="marketplace-small-label" aria-hidden="true">服务端支持</span>{item.serverSide === "required" ? "必需" : item.serverSide === "optional" ? "可选" : "未知"}</td>
                        <td role="cell"><span className="marketplace-small-label" aria-hidden="true">许可证</span>{item.license || "以版本计划为准"}</td>
                        <td role="cell" className="marketplace-result-action">
                          {!lookup.page?.verified.has(item) && <span className="cell-sub">尚未核对兼容版本</span>}
                          <button className="btn btn--secondary" type="button" disabled={lookup.locked || !lookup.page?.verified.has(item)} aria-label={`查看安装计划 ${item.title}`} onClick={event => {
                            trigger.current = event.currentTarget;
                            setChoice({ item, search: result, request: search, client: api });
                          }}>查看安装计划</button>
                        </td>
                      </tr>
                    ))}</tbody>
                  </table>
                </div>
              </>
            ) : null}
            {paging && <SearchFeedback search={lookup} label="正在查询 Modrinth" />}
            {lookup.back || canContinue ? <nav className="marketplace-pages" aria-label="搜索结果翻页">
              <Button disabled={!lookup.back || lookup.locked || lookup.failure?.read?.action === "previous"}
                onClick={() => void lookup.back?.()}>上一页</Button>
              <span>第 {lookup.previous.length + 1} 页</span>
              <Button disabled={!canContinue || lookup.locked || lookup.failure?.read?.action === "next"}
                onClick={() => void lookup.next?.()}>下一页</Button>
            </nav> : null}
          </>
        ) : null}
        {choice && choice.client === api && choice.search === result && !lookup.invalidated && sourceMode === "official" ?
          <MarketplaceReview api={api} visible={active} choice={choice} targetReady={kind === "modpack" || selectedInstance?.state === "stopped"}
            onDenied={lookup.denied} onClose={closeReview} installs={installs} onOpen={onOpen} /> : null}
      </div>
    </section>
  );
}

function MarketplaceReview({ api, visible, choice, targetReady, onDenied, onClose, installs, onOpen }: {
  api: ApiClient;
  visible: boolean;
  choice: Choice;
  targetReady: boolean;
  onDenied: () => void;
  onClose: () => void;
  installs: MarketplaceInstalls;
  onOpen: (id: string, tab: "overview" | "components") => void;
}) {
  const { item, search, request } = choice;
  const [selection, setSelection] = useState<Selection | null>(() => {
    if (search.kind === "modpack") return null;
    try { return selectRelease(item, search.kind); } catch { return null; }
  });
  const until = useMarketplaceWait(api);
  const [review, reloadReview] = useAsync<Review>(async () => {
    if (cooldown(api)) throw new WaitingForCatalog();
    if (search.kind === "modpack") {
      const { plan } = await api.planMarketplacePack(item.id, search.target?.id, request.gameVersion, request.loader);
      return { mode: "pack", plan };
    }
    if (!search.target) throw new Error("请先选择目标实例。");
    if (!selection) throw new Error("无法核对兼容版本列表，请重新搜索。");
    const { plan } = await api.planComponent(search.target.id, releaseRequest(selection));
    checkCatalogPlan(plan);
    checkSelection(plan, selection);
    return { mode: "component", kind: search.kind, target: search.target, plan, selection };
  }, [api, choice, selection]);
  useEffect(() => {
    if (isUnauthorized(review.error)) onDenied();
    else if (review.error) rememberWait(api, review.error);
  }, [api, onDenied, review.error]);
  const [name, setName] = useState(() => item.title.slice(0, 80));
  const [confirmed, setConfirmed] = useState(false);
  const [selectedAttempt, setSelectedAttempt] = useState<string>();
  const details = review.status === "success" &&
    (review.data?.mode !== "component" || review.data.selection === selection) ? review.data : null;
  const file = details?.mode === "pack" ? details.plan.artifact : details?.plan.file;
  const hashes = details?.mode === "pack" ? details.plan.artifact.hashes : {
    sha1: details?.plan.file?.sha1, sha512: details?.plan.file?.sha512,
  };
  const version = details?.plan.version;
  const projectId = asText(details?.plan.project?.id);
  const versionId = asText(version?.id);
  const sha512 = asText(hashes?.sha512);
  const pack = details?.mode === "pack";
  const filterMismatch = details?.mode === "pack" && (
    (request.gameVersion && details.plan.gameVersion !== request.gameVersion) ||
    (request.loader && details.plan.loader !== request.loader)
  );
  const allowed = details?.mode === "pack" ? search.canInstall === true && details.plan.canImport && !filterMismatch && name.trim().length > 0
    : details?.mode === "component" && targetReady && search.canInstall && details.plan.installable;
  let intent: InstallIntent | undefined;
  if (details && projectId === item.id && versionId && SHA512.test(sha512)) {
    const common = { versionId, expectedSha512: sha512, confirm: true as const };
    intent = details.mode === "pack"
      ? { mode: "pack", title: item.title, body: { ...common, projectId, gameVersion: details.plan.gameVersion, loader: details.plan.loader, name: name.trim() } }
      : { mode: "component", title: item.title, targetName: details.target.name, instanceId: details.target.id,
          body: { ...common, source: "modrinth", projectIdOrSlug: projectId, kind: details.kind } };
  }
  const attempt = installs.attempts.find(item => item.key === selectedAttempt)
    ?? (intent ? matchingAttempt(installs.attempts, intent) : undefined);
  const installedInstanceId = attempt ? installedInstance(attempt) : undefined;
  const canSubmit = review.status === "success" && allowed && intent && confirmed && !attempt;

  const blockers = details?.mode === "component" ? details.plan.blockers : [];
  const publishedGameVersions = details?.mode === "pack" ? [details.plan.gameVersion] : details?.plan.gameVersions ?? [];
  const publishedLoaders = details?.plan.loaders ?? [];
  return (
    <div className="marketplace-review">
    <Dialog open={visible} title={item.title} description={`${KIND_LABEL[search.kind]} · Modrinth`} onClose={onClose} footer={<>
      <Button onClick={onClose}>关闭</Button>
      {installedInstanceId ? <Button variant="primary" onClick={() => onOpen(installedInstanceId, pack ? "overview" : "components")}>{pack ? "打开新实例" : "查看已安装组件"}</Button> :
        <Button variant="primary" disabled={!canSubmit} onClick={() => { if (canSubmit && intent) setSelectedAttempt(installs.start(intent)); }}>
          {search.kind === "modpack" ? "确认下载并创建实例" : "确认下载并安装组件"}
        </Button>}
    </>}>
      {selection && <ReleasePicker selection={selection} disabled={!!attempt || !!until} onPick={id => {
        if (attempt || cooldown(api)) return;
        setConfirmed(false);
        setSelectedAttempt(undefined);
        setSelection(selectRelease(item, selection.kind, id));
      }} />}
      {review.status === "loading" ? <Spinner label="正在核对官方版本" /> : null}
      {review.status === "error" ? <PlanRecovery error={review.error} retry={reloadReview} action="重新核对安装计划" until={until} /> : null}
      {details ? (
        <div className="form">
          {details.mode === "component" && !selection?.selected && <UnlistedWarning channel={details.plan.version?.channel} />}
          {details.mode === "component" && selection?.selected ? (
            <div className="release-file">
              <strong><bdi>{details.target.name}</bdi></strong>
              <p>Minecraft {details.target.gameVersion} · {loaderName(details.target.loader)}</p>
              <p><bdi>{asText(file?.fileName)}</bdi></p>
              <p>许可证 {projectLicense(details.plan.project?.license ?? (file && "license" in file ? file.license : null)) || "未声明"}</p>
            </div>
          ) : <dl className="facts-grid">
            <div className="fact"><dt>安装目标</dt><dd>{details.mode === "pack" ? (name.trim() || "新实例") : details.target.name}</dd></div>
            <div className="fact"><dt>兼容版本</dt><dd>{publishedGameVersions.join(" · ") || (details.mode === "component" ? details.target.gameVersion : "未声明")}</dd></div>
            <div className="fact"><dt>发布版本的加载器</dt><dd>{publishedLoaders.map(loaderName).join(" · ") || "未声明"}</dd></div>
            <div className="fact"><dt>版本</dt><dd>{asText(version?.versionNumber) || "—"} {versionId ? `(${versionId})` : ""}</dd></div>
          </dl>}
          <details open={!selection?.selected} className="marketplace-source">
            <summary>来源与文件校验</summary>
          <dl className="facts-grid">
            {selection?.selected && <div className="fact"><dt>版本 ID</dt><dd className="mono">{versionId}</dd></div>}
            <div className="fact"><dt>来源</dt><dd><a href={`https://modrinth.com/project/${encodeURIComponent(item.id)}`} rel="noreferrer" target="_blank">Modrinth · {item.slug}</a></dd></div>
            <div className="fact"><dt>许可证</dt><dd>{projectLicense(details.plan.project?.license ?? (file && "license" in file ? file.license : null)) || "未声明"}</dd></div>
            <div className="fact"><dt>下载文件</dt><dd>{asText(file?.fileName) || "—"} · {formatBytes(typeof file?.size === "number" ? file.size : null)}</dd></div>
            <div className="fact"><dt>官方下载地址</dt><dd className="mono">{asText(file?.url) || "—"}</dd></div>
            <div className="fact"><dt>SHA-1</dt><dd className="mono">{asText(hashes?.sha1) || "—"}</dd></div>
            <div className="fact"><dt>SHA-512</dt><dd className="mono">{sha512 || "—"}</dd></div>
          </dl>
          </details>
          {blockers.length ? <Banner tone="warning">{blockers.map((entry, i) => <div key={i}>{entry.message}</div>)}</Banner> : null}
          {details.plan.warnings.map((entry, i) => <p className="field-hint" key={i}>
            {entry.code === "SERVER_OPTIONAL" ? "服务端可选，请确认这台服务器需要它。" : entry.message}
          </p>)}
          {details.mode === "pack" ? (
            <>
              <label className="field"><span className="field__label">新实例名称</span>
                <input className="field__input" value={name} maxLength={80} disabled={Boolean(attempt)}
                  onChange={event => { setName(event.target.value); setConfirmed(false); }} />
              </label>
              <p className="field-hint">新实例自动分配端口，绑定本机回环，禁用 RCON、查询和 JMX。其余整合包设置会保留。</p>
              <p className="field-hint">首次启动前请配置 Java、准备核心并确认 EULA。</p>
              {!details.plan.canImport || !search.canInstall ? <Banner tone="warning">创建新实例需要管理员权限。</Banner> : null}
              {filterMismatch ? <Banner tone="warning">官方计划与已选版本或加载器不一致，请重新搜索。</Banner> : null}
            </>
          ) : selection?.selected ? (
            !search.canInstall && <p className="field-hint">安装需要操作权限和停服实例。</p>
          ) : (
            <p className="field-hint">目标环境 Minecraft {details.target.gameVersion} · {loaderName(details.target.loader)}。{search.canInstall ? "" : "安装需要操作权限和停服实例。"}</p>
          )}
          <label className="checkline">
            <input type="checkbox" checked={confirmed} disabled={review.status !== "success" || Boolean(attempt)}
              onChange={event => setConfirmed(event.target.checked)} />
            <span>{pack ? "我已审查此版本，并确认导入为上述新实例。" : "我已审查此版本，并确认安装到所选实例。"}</span>
          </label>
        </div>
      ) : null}
      {installs.storageError ? <ErrorState error={installs.storageError} compact /> : null}
      {attempt ? <InstallResult attempt={attempt} installs={installs} onRetry={key => setSelectedAttempt(key)} /> : null}
    </Dialog>
    </div>
  );
}

function InstallResult({ attempt, installs, onOpen, onRetry }: {
  attempt: InstallAttempt;
  installs: MarketplaceInstalls;
  onOpen?: (id: string, tab: "overview" | "components") => void;
  onRetry?: (key: string | undefined) => void;
}) {
  const { intent, operation, state } = attempt;
  const pack = intent.mode === "pack";
  const target = installedInstance(attempt);
  let message: string;
  switch (state) {
    case "submitting": message = "正在提交安装。"; break;
    case "checking": message = "正在查找安装任务。"; break;
    case "pending": message = "服务端正在接收原提交。"; break;
    case "missing": message = "暂未查到安装任务。可继续原提交。"; break;
    case "rejected": message = "提交请求返回错误。请查询安装状态。"; break;
    case "unavailable": message = "暂时无法确认安装状态。"; break;
    case "operation":
      message = operation?.state === "succeeded"
        ? target ? pack ? "新实例已创建。" : "组件已安装。" : "安装已完成，结果缺少新实例 ID。"
        : operation?.state === "failed" || operation?.state === "cancelled"
          ? attempt.settling ? "正在清理已中断的安装。" : operation.state === "failed" ? "安装失败。" : "安装已取消。"
          : `安装进行中 · ${installProgress(operation)}`;
      break;
  }
  const stale = operation?.error?.code === "MARKETPLACE_PLAN_STALE";
  const completed = state === "operation" && operation?.state === "succeeded";
  return (
    <>
      <div role="status" className="inline-note marketplace-install-status">
        <p>{message}</p>
        {operation?.state === "failed" && !attempt.settling && !stale ? <p className="field-hint">{installFailure(operation.error?.code)}</p> : null}
        {operation?.state === "failed" && !attempt.settling && !attempt.retryable && !stale ?
          <p className="field-hint">请先核对{pack ? "实例列表" : "已安装组件"}，避免重复安装。</p> : null}
        {operation ? <p className="field-hint">任务 ID <span className="mono">{operation.id}</span></p> : null}
        {target && pack ? <p>打开实例，配置 Java 并准备核心，然后进行首次启动检查。</p> : null}
        {stale ? <p>官方版本校验已变化。请重新搜索并审查版本。</p> : null}
      </div>
      {attempt.error ? <ErrorState error={attempt.error} compact /> : null}
      <div className="table-actions">
        {!completed && state !== "submitting" && (installs.recoveryAvailable || operation) ?
          <Button onClick={() => void installs.refresh(attempt.key)}>查询安装状态</Button> : null}
        {state === "missing" ? <Button onClick={() => installs.resume(attempt.key)}>继续原提交</Button> : null}
        {canRetry(attempt) ? <Button onClick={() => {
          const key = installs.start(intent, attempt);
          onRetry?.(key);
        }}>重新发起安装</Button> : null}
        {target && onOpen ? <Button variant="primary" onClick={() => onOpen(target, pack ? "overview" : "components")}>
          {pack ? "打开新实例" : "查看已安装组件"}
        </Button> : null}
        {completed && target ? <a className="btn btn--secondary" href={routeToHash({ kind: "library", section: "sources", instanceId: target })}>
          查看安装文件与校验记录
        </a> : null}
      </div>
    </>
  );
}
