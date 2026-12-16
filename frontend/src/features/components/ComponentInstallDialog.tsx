// 组件安装/升级：来源搜索或本地 JAR → plan（展示 license/blockers/依赖，不自动装依赖）→ 202 Operation + 轮询。
// 升级 UI 固定同项目/本地路径与 plan versionId/path；后端会重新解析 versionId 或重读文件并下载/hash 校验，
// UI 不宣称文件字节不可变。本地 JAR 必须用户勾选“信任来源”；组件变更要求实例 stopped（不假装热更新）。
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import { isUnauthorized } from "../../api/errors";
import type { ComponentPlan, ComponentRecord, InstanceDetail, Meta, OperationRecord } from "../../api/types";
import { checkSelection, releaseRequest, selectRelease, type Selection } from "../marketplace/releaseSelection";
import { ReleasePicker, UnlistedWarning } from "../marketplace/ReleasePicker";
import type { MarketplaceHit } from "../marketplace/types";
import { PartialFeedback, SearchFeedback, useMarketplaceSearch } from "../marketplace/useMarketplaceSearch";
import { checkCatalogPlan, cooldown, deniedCatalogRead, metadataProblem, rememberWait, retryTime, WaitingForCatalog } from "../marketplace/catalogWait";
import { PlanRecovery } from "../marketplace/PlanRecovery";
import { useInstallTask } from "../useInstallTask";
import { installFailure, installProgress } from "../marketplace/installProgress";
import { routeToHash } from "../../app/router";
import { installedVersion, matchesPlan, type UpdateReview } from "./updateReview";
import { PrerequisiteChoices, PrerequisiteDialog } from "./PrerequisiteDialog";
import { missingProjects, pinFile, planRequest, projectLabel, sameFile, type PinnedFile, type RequiredProject } from "./prerequisites";
import { Dialog } from "../../components/dialog";
import { Banner, Button, ErrorState, formatBytes, Spinner } from "../../components/primitives";

type ReviewedPlan = {
  source: "local" | "modrinth";
  versionId: string | null;
  projectId: string | null;
  sha512: string | null;
  path: string | null;
  kind: string | null;
  trust: boolean;
};

type InstallDialogProps = {
  open: boolean;
  api: ApiClient;
  meta: Meta | null;
  instance: InstanceDetail;
  onClose: () => void;
  onInstalled: (message: string) => void;
  mode?: "install" | "upgrade";
  component?: ComponentRecord | null;
  checkedUpgrade?: UpdateReview;
  initialDependency?: string;
  onSubmitting?: () => void;
};

export const PLUGIN_CORES = new Set(["paper", "purpur", "folia"]);
const MOD_CORES = new Set(["fabric", "forge", "neoforge", "quilt"]);

export function ComponentInstallDialog(props: InstallDialogProps) {
  if (!props.open) return null;
  const { id, mcVersion, core } = props.instance;
  const target = JSON.stringify([id, mcVersion, core.type, core.version, core.loader, core.loaderVersion, props.meta?.marketplaceRecoveryScope, props.mode, props.component?.id,
    props.checkedUpgrade?.update.currentSha256, props.checkedUpgrade?.update.candidate.versionId]);
  return <OpenComponentInstallDialog key={target} {...props} />;
}

function OpenComponentInstallDialog({ api, meta, instance, onClose, onInstalled, mode = "install", component = null, checkedUpgrade, initialDependency, onSubmitting }: InstallDialogProps) {
  const upgrading = mode === "upgrade" && component !== null;
  const core = instance.core.type;
  const loader = (instance.core.loader ?? core).replace(/-loader$/, "");
  const projectType = PLUGIN_CORES.has(core) ? "plugin" : MOD_CORES.has(core) && loader === core ? "mod" : null;
  const [tab, setTab] = useState<"search" | "local">("search");
  const [q, setQ] = useState(upgrading ? "" : initialDependency ?? "");
  const [release, setRelease] = useState<Selection | null>(null);
  const canSearch = meta?.capabilities.components?.install === true;
  const stopped = instance.state === "stopped";
  const lookup = useMarketplaceSearch(api, instance, tab, true);
  const searchData = lookup.page?.data;
  const [plan, setPlan] = useState<ComponentPlan | null>(checkedUpgrade?.plan ?? null);
  const [prerequisite, setPrerequisite] = useState<RequiredProject | null>(null);
  const additions = useRef(0);
  const reviewRef = useRef<HTMLDivElement>(null);
  const [planning, setPlanning] = useState(false);
  const [planError, setPlanError] = useState<unknown>(null);
  const [failedRead, setFailedRead] = useState<{ body: Record<string, unknown>; prior?: PinnedFile; choice?: Selection }>();
  const [reviewedPlan, setReviewedPlan] = useState<ReviewedPlan | null>(() => {
    if (!checkedUpgrade || !matchesPlan(checkedUpgrade)) return null;
    const { projectId, versionId, sha512 } = checkedUpgrade.update.candidate;
    return { source: "modrinth", versionId, projectId, sha512, path: null, kind: checkedUpgrade.plan.kind ?? null, trust: false };
  });
  const task = useInstallTask(api, upgrading ? "components.upgrade" : "components.install", instance.id, component?.id);
  const { operation } = task;
  const [localPath, setLocalPath] = useState("");
  const [trustLocal, setTrustLocal] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const epoch = useRef(0);
  useLayoutEffect(() => () => { ++epoch.current; }, []);
  useLayoutEffect(() => {
    if (!upgrading) clearSearch();
  }, [api, canSearch, meta?.canOperateInstances, upgrading]);
  useLayoutEffect(() => {
    // A prerequisite in progress owns its own disabled/accepted state. Keep
    // it visible while the server is up, but never reuse its parent plan.
    if (!upgrading && (stopped || !prerequisite)) clearSearch();
  }, [stopped]);

  useEffect(() => {
    if (plan && !prerequisite && additions.current) reviewRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [plan, prerequisite]);

  function clearReview() {
    ++epoch.current;
    setRelease(null);
    setReviewedPlan(null);
    setPlan(null);
    setPlanError(null);
    setFailedRead(undefined);
    setPlanning(false);
    setNotice(null);
  }
  function clearSearch() {
    lookup.clear();
    setTrustLocal(false);
    setPrerequisite(null);
    clearReview();
  }
  const close = () => {
    clearSearch();
    if (additions.current) onInstalled("已安装 " + additions.current + " 项前置，下次开服时生效。");
    onClose();
  };

  function search() {
    const query = q.trim();
    if (!query || !projectType || lookup.busy) return;
    clearReview();
    void lookup.search({ q: query, kind: projectType, instanceId: instance.id, offset: 0, verifyRelease: true });
  }

  function mayPlan(item: MarketplaceHit) {
    return canSearch && meta?.canOperateInstances !== false && stopped && !lookup.locked &&
      lookup.pages.some(({ data, verified }) => data.canInstall === true && verified.has(item));
  }

  function selectComponent(item: MarketplaceHit, requested?: string) {
    if (!projectType || !mayPlan(item)) return;
    clearReview();
    try {
      const choice = selectRelease(item, projectType, requested);
      setRelease(choice);
      void makePlan(releaseRequest(choice), undefined, choice);
    } catch (error) { setPlanError(error); }
  }

  async function makePlan(body: Record<string, unknown>, prior?: PinnedFile, choice?: Selection) {
    let effective = body;
    if (!prior && upgrading && component) {
      if (component.source === "local") {
        if (!trustLocal || !localPath.trim()) return;
        effective = { source: "local", path: localPath.trim(), kind: component.kind ?? undefined, trustConfirmed: true };
      } else {
        const projectIdOrSlug = component.project?.id ?? component.project?.slug;
        if (!projectIdOrSlug) { setPlanError(new Error("此组件未关联 Modrinth 项目，无法确认可升级的版本。")); return; }
        effective = { source: "modrinth", projectIdOrSlug, kind: component.kind ?? undefined };
      }
    }
    const epochAtStart = ++epoch.current;
    const instanceIdAtStart = instance.id;
    setPlanning(true);
    setPlanError(null);
    setFailedRead(undefined);
    setPlan(null);
    setReviewedPlan(null);
    try {
      if (effective.source === "modrinth" && cooldown(api)) throw new WaitingForCatalog();
      const response = await api.planComponent(instanceIdAtStart, effective);
      if (epochAtStart !== epoch.current) return;
      if (effective.source === "modrinth") checkCatalogPlan(response.plan);
      if (choice) checkSelection(response.plan, choice);
      if (prior && (!sameFile(response.plan, prior) || (checkedUpgrade && !matchesPlan({ ...checkedUpgrade, plan: response.plan })))) {
        throw new Error("原计划中的项目、版本或文件已变化。请关闭窗口并重新核对。");
      }
      const source = effective.source === "local" ? "local" : "modrinth";
      const versionId = source === "modrinth" ? planVersionId(response.plan) : null;
      if (response.plan.installable && effective.versionId && effective.versionId !== versionId) {
        throw new Error("安装计划与选中的发行文件不一致，请重新搜索。");
      }
      const path = source === "local" ? String(effective.path ?? "") : null;
      const kind = typeof effective.kind === "string" ? effective.kind : (response.plan.kind ?? null);
      const trust = source === "local" ? effective.trustConfirmed === true : false;
      setPlan(response.plan);
      setReviewedPlan({
        source,
        versionId,
        projectId: typeof response.plan.project?.id === "string" ? response.plan.project.id : null,
        sha512: typeof response.plan.file?.sha512 === "string" ? response.plan.file.sha512 : null,
        path,
        kind,
        trust,
      });
    } catch (error) {
      if (epochAtStart !== epoch.current) return;
      if (!upgrading && isUnauthorized(error)) {
        clearSearch();
        if (tab === "search") return lookup.denied();
      }
      if (effective.source === "modrinth" && !isUnauthorized(error)) {
        rememberWait(api, error);
        if (!deniedCatalogRead(error) && (metadataProblem(error) || error instanceof WaitingForCatalog || cooldown(api))) {
          setFailedRead({ body: effective, prior, choice });
        }
      }
      setPlanError(error);
    } finally {
      if (epochAtStart === epoch.current) setPlanning(false);
    }
  }

  function planVersionId(planValue: ComponentPlan | null): string | null {
    const v = planValue?.version;
    if (!v || typeof v !== "object") return null;
    const id = (v as Record<string, unknown>).id;
    return typeof id === "string" && id.length > 0 ? id : null;
  }

  function reviewedInputMatches(reviewed: ReviewedPlan): boolean {
    if (checkedUpgrade) {
      return upgrading && component === checkedUpgrade.component && !!plan && matchesPlan({ ...checkedUpgrade, plan }) &&
        meta?.canOperateInstances === true && meta.capabilities.componentUpdates === true &&
        matchesPlan(checkedUpgrade) && reviewed.versionId === checkedUpgrade.update.candidate.versionId &&
        reviewed.projectId === checkedUpgrade.update.candidate.projectId && reviewed.sha512 === checkedUpgrade.update.candidate.sha512;
    }
    if (reviewed.source === "local") {
      return reviewed.path === localPath.trim() && reviewed.trust && trustLocal;
    }
    if (!upgrading && (!release || !mayPlan(release.item) || release.versionId !== reviewed.versionId ||
      release.item.id !== reviewed.projectId)) return false;
    if (component?.kind && reviewed.kind && reviewed.kind !== component.kind) return false;
    return Boolean(reviewed.versionId && (upgrading || (reviewed.kind === projectType && reviewed.projectId && /^[a-f0-9]{128}$/i.test(reviewed.sha512 ?? ""))));
  }

  async function submit() {
    if (!plan?.installable || !reviewedPlan || task.started || !(upgrading ? canUpgrade : canSearch) || meta?.canOperateInstances === false) return;
    if (!stopped) { setNotice("请先停服再更改组件。"); return; }
    if (!reviewedInputMatches(reviewedPlan)) {
      setNotice("计划生成后输入/实例/组件已变化；已使旧计划失效，请重新生成计划，旧计划不会升级。");
      setPlan(null);
      setReviewedPlan(null);
      return;
    }
    let body: Record<string, unknown>;
    if (reviewedPlan.source === "local") {
      if (!reviewedPlan.path || reviewedPlan.trust !== true) {
        setNotice("请重新选择本地文件并确认信任来源。");
        return;
      }
      body = { ...(upgrading ? {} : { source: "local" }), path: reviewedPlan.path, kind: reviewedPlan.kind ?? undefined, trustConfirmed: true };
    } else {
      if (!reviewedPlan.versionId) {
        setNotice("未能确定组件版本，请重新选择版本。");
        return;
      }
      body = checkedUpgrade ? {
        versionId: reviewedPlan.versionId, expectedSha512: reviewedPlan.sha512,
        expectedCurrentSha256: checkedUpgrade.update.currentSha256, confirm: true,
      } : upgrading ? { versionId: reviewedPlan.versionId } : {
        source: "modrinth", projectIdOrSlug: reviewedPlan.projectId, kind: reviewedPlan.kind,
        versionId: reviewedPlan.versionId, expectedSha512: reviewedPlan.sha512, confirm: true,
      };
    }
    ++epoch.current;
    lookup.clear();
    task.submit(async () => {
      onSubmitting?.();
      const created = upgrading && component
        ? await api.upgradeComponent(instance.id, component.id, body)
        : await api.installComponent(instance.id, body);
      return created.operation as OperationRecord;
    });
  }

  const notified = useRef(false);
  useEffect(() => {
    if (operation?.state !== "succeeded" || notified.current) return;
    notified.current = true;
    onInstalled(upgrading ? "组件升级完成，下次开服时生效。" : "组件安装完成，下次开服时生效。");
    onClose();
  }, [operation, upgrading, onInstalled, onClose]);

  if (task.started) {
    const action = upgrading ? "升级" : "安装";
    const href = routeToHash({ kind: "instance", id: instance.id, tab: "tasks",
      focus: operation ? { kind: "task", id: operation.id } : undefined });
    return <Dialog open title={action + "组件"} onClose={close} footer={<>
      <Button variant="secondary" onClick={close}>关闭</Button>
      {meta?.capabilities.instanceTasks && <a className="btn btn--secondary" href={href} onClick={close}>查看实例任务</a>}
      {task.unavailable && <Button variant="primary" onClick={task.retry}>重新查询进度</Button>}
    </>}>
      <div className="form">
        <p className="cell-strong">{instance.name} · {action}组件</p>
        {task.problem ? <Banner tone="warning">{task.problem === "rejected"
          ? checkedUpgrade ? "升级未通过，请核对停服状态和权限，刷新组件列表并重新检查版本与文件。" : "提交未通过，请检查操作权限、停服状态和所选文件。"
          : "无法确认提交结果。请先查看该实例的任务和已安装组件，避免重复操作。"}</Banner>
        : task.unavailable ? <Banner tone="warning">暂时查不到原任务。请重新查询进度，无需再次提交。</Banner>
        : task.done ? <Banner tone={operation?.state === "succeeded" ? "success" : "warning"}>
          {operation?.state === "succeeded" ? action + "完成，下次开服时生效。"
            : operation?.state === "cancelled" ? action + "已取消。" : action + "失败。" + installFailure(operation?.error?.code)}
        </Banner>
        : <p role="status">{operation ? installProgress(operation) : "正在提交，请稍候…"}</p>}
        {task.unavailable && operation && <p className="field-hint">上次进度 · {installProgress(operation)}</p>}
        {!task.done && !task.problem && <p className="field-hint">关闭窗口不会取消任务。{meta?.capabilities.instanceTasks ? "可在本实例的「任务」中查看结果。" : "可重新打开窗口查看进度。"}</p>}
      </div>
    </Dialog>;
  }

  const canUpgrade = meta?.capabilities.components?.upgrade === true;
  const original = plan && reviewedPlan?.source === "modrinth" ? pinFile(plan) : null;
  const reviewingSearch = !upgrading && tab === "search" && searchData && !!release;
  const prerequisites = original && original.kind === projectType && canSearch && stopped && meta?.canOperateInstances === true
    ? original : null;
  const explainMissing = !!prerequisites && !!plan && !!missingProjects(plan).length &&
    missingProjects(plan).length === plan.dependencies?.missing?.length;
  const blockers = plan?.blockers.filter(b => !explainMissing || b.code !== "DEPENDENCY_MISSING") ?? [];
  if (prerequisite && plan && original) {
    return <PrerequisiteDialog api={api} meta={meta} instance={instance}
      original={original} parentName={projectLabel(plan)} target={prerequisite}
      onSubmitting={onSubmitting} onClose={close} onChanged={() => { additions.current++; }}
      onBack={installed => {
        setPrerequisite(null);
        if (!upgrading && !searchData) { clearReview(); return; }
        if (installed) void makePlan(planRequest(original), original, release ?? undefined);
      }} />;
  }
  return (
    <Dialog
      open
      title={upgrading ? "升级组件" : "安装组件"}
      description={reviewingSearch ? instance.name + " · " + core + " · Minecraft " + instance.mcVersion : checkedUpgrade ? "只更新选中的组件，下次开服时生效。" : upgrading ? "升级前会核对同项目版本或指定的本地文件，并重新校验文件。" : "按当前实例筛选可用于服务端的文件。生成安装计划后可检查版本、校验值和依赖。"}
      onClose={close}
      footer={
        <>
          <Button variant="secondary" onClick={close}>
            关闭
          </Button>
          <Button
            variant="primary"
            onClick={() => void submit()}
            disabled={meta?.canOperateInstances === false || !plan?.installable || !reviewedPlan || !reviewedInputMatches(reviewedPlan) || !stopped || (upgrading && !canUpgrade)}
            disabledReason={!stopped ? "请先停服" : !plan?.installable ? `${upgrading ? "升级" : "安装"}前请完成检查` : (upgrading && !canUpgrade ? "当前会话无法升级" : undefined)}
          >
            {upgrading ? "确认升级" : "确认安装"}
          </Button>
        </>
      }
    >
      {!upgrading && !canSearch ? (
        <Banner tone="warning">当前管理器不支持安装组件。</Banner>
      ) : (
        <div className="form">
          {upgrading ? (
            <div className="form">
              {!checkedUpgrade && <Banner tone="info">
                仅升级当前组件 {component?.file ?? component?.fileName ?? component?.id}。提交时将重新读取并校验所选文件。
              </Banner>}
              {!canUpgrade ? <Banner tone="warning">当前管理器不支持升级组件。</Banner> : null}
              {component.source !== "local" && !!lookup.until && !failedRead && <Banner tone="warning">{retryTime(lookup.until)}</Banner>}
              {checkedUpgrade ? (
                <div className="component-updates__review">
                  <strong>{component?.project?.title || component?.project?.slug || checkedUpgrade.update.candidate.projectId}</strong>
                  <div className="component-updates__versions">
                    <div><span>当前版本</span>{installedVersion(checkedUpgrade.component)}</div>
                    <div><span>新版本 · {formatBytes(checkedUpgrade.update.candidate.size)}</span><strong>{checkedUpgrade.update.candidate.version}</strong></div>
                  </div>
                </div>
              ) : component?.source === "local" ? (
                <>
                  <label className="field">
                    <span className="field__label">本地升级 JAR 路径（实例可访问路径）</span>
                    <input className="field__input mono" value={localPath} onChange={(e) => { setLocalPath(e.target.value); setTrustLocal(false); clearReview(); }} placeholder="<data>/imports/foo-new.jar" />
                  </label>
                  <label className="checkline">
                    <input type="checkbox" checked={trustLocal} onChange={(e) => { setTrustLocal(e.target.checked); clearReview(); }} />
                    <span>我确认信任该本地 JAR 的来源。</span>
                  </label>
                  <Button variant="secondary" disabled={!trustLocal || !localPath.trim() || planning || !canUpgrade} onClick={() => void makePlan({ source: "local", path: localPath.trim(), kind: component.kind ?? undefined, trustConfirmed: true })}>
                    生成升级计划
                  </Button>
                </>
              ) : (
                <Button variant="secondary" disabled={planning || !!lookup.until || !canUpgrade || !stopped || meta?.canOperateInstances === false || !(component?.project?.id ?? component?.project?.slug)} onClick={() => void makePlan({ source: "modrinth", projectIdOrSlug: component?.project?.id ?? component?.project?.slug, kind: component?.kind ?? undefined })}>
                  生成同项目升级计划
                </Button>
              )}
            </div>
          ) : projectType === null ? (
            <Banner tone="info">{core === "vanilla" ? "原版实例不支持模组或插件。" : "当前核心与加载器没有可用的模组或插件安装方式。"}</Banner>
          ) : (
            <>
          <div className="segmented" role="tablist" aria-label="组件来源">
            <button type="button" role="tab" aria-selected={tab === "search"} className={tab === "search" ? "segmented__item segmented__item--active" : "segmented__item"} onClick={() => { if (tab !== "search") { setTab("search"); clearSearch(); } }}>
              来源搜索
            </button>
            <button type="button" role="tab" aria-selected={tab === "local"} className={tab === "local" ? "segmented__item segmented__item--active" : "segmented__item"} onClick={() => { if (tab !== "local") { setTab("local"); clearSearch(); } }}>
              本地 JAR
            </button>
          </div>

          {reviewingSearch ? (
            <>
              <div><Button variant="ghost" onClick={clearReview}>返回搜索结果</Button></div>
              {release && <ReleasePicker selection={release} disabled={!!lookup.until} onPick={id => selectComponent(release.item, id)} />}
            </>
          ) : tab === "search" ? (
            <div className="form">
              {initialDependency && <p id="dependency-search-hint" className="field-hint">
                {projectType === "plugin" ? "前置插件名仅供搜索，可修改。" : "前置 ID 仅供搜索，可修改。"}点击「搜索」或按回车才会将关键词发送至 Modrinth。请核对项目来源、版本和服务端适用环境。
              </p>}
              <div className="search-row">
                <input className="field__input" value={q} data-initial-focus={!!initialDependency}
                  aria-describedby={initialDependency ? "dependency-search-hint" : undefined}
                  autoComplete="off" autoCorrect="off" spellCheck={false} maxLength={120} onChange={(e) => { setQ(e.target.value); clearSearch(); }} placeholder="搜索项目（如 spark）" aria-label="搜索项目" onKeyDown={(e) => { if (e.key === "Enter" && !e.repeat && !e.nativeEvent.isComposing) void search(); }} />
                <Button variant="secondary" onClick={() => void search()} disabled={lookup.busy || !q.trim()}>
                  {lookup.pending?.action === "search" ? "搜索中…" : "搜索"}
                </Button>
              </div>
              <p className="field-hint">{projectType === "plugin" ? "服务器插件" : "服务端模组"} · Minecraft {instance.mcVersion} · {projectType === "mod" ? `${loader}${instance.core.loaderVersion ? ` ${instance.core.loaderVersion}` : ""}` : core}{core === "folia" ? " · 要求明确发布 Folia 发行文件" : ""}</p>
              {meta?.capabilities.marketplace ? <div><a onClick={close} href={routeToHash({ kind: "marketplace", custom: { kind: projectType, instanceId: instance.id } })}>
                {projectType === "plugin" ? "从自定义来源查找插件" : "从自定义来源查找模组"}
              </a></div> : null}
              {searchData?.incompatibility ? <Banner tone="warning">{searchData.incompatibility}</Banner> : null}
              {searchData && !searchData.incompatibility && !lookup.busy && !lookup.failure &&
                !lookup.pages.some(page => page.data.incomplete) && searchData.results.length === 0 ?
                <p className="section-hint" role="status">{lookup.next ? "当前页没有匹配的发行文件，可以继续查看。"
                  : lookup.pages.length > 1 ? "没有更多匹配的服务端发行文件。" : "没有匹配的服务端发行文件。"}</p> : null}
              {lookup.failure?.read?.action !== "check" && lookup.pages.map(({ request, data }, index) =>
                data.incomplete && <Banner key={data.offset} tone="warning">
                  <span>{lookup.pages.length > 1 ? "第 " + (index + 1) + " 页" : ""}部分项目的发行文件暂时无法核对。<PartialFeedback data={data} request={request} /></span>
                  <Button disabled={lookup.busy} onClick={() => void lookup.check(request)}>重试本页</Button>
                </Banner>)}
              {lookup.pages.some(page => page.data.results.length > 0) && <div className="search-results" role="list">
                {lookup.pages.flatMap(({ data, verified }) => data.results.map(item => {
                  const checked = verified.has(item);
                  const canInstall = data.canInstall && stopped && meta?.canOperateInstances !== false;
                  return <div key={item.id} className="search-result" role="listitem">
                    <div>
                      <p className="cell-strong">{item.title} <span className="mono cell-sub">{item.slug}</span></p>
                      <p className="cell-sub">下载 {item.downloads ?? "—"} · 许可证 {item.license ?? "未提供"}</p>
                      {!checked && <span className="cell-sub">尚未核对兼容版本</span>}
                    </div>
                    <Button
                      variant="secondary"
                      onClick={() => selectComponent(item)}
                      disabled={lookup.locked || !checked || !canInstall}
                      disabledReason={!checked ? "请重试本页" : !canInstall ? "需要操作权限和已停止的实例" : undefined}
                    >
                      生成安装计划
                    </Button>
                  </div>;
                }))}
              </div>}
              <SearchFeedback search={lookup} label="正在搜索来源" />
              {lookup.next && <div><Button disabled={lookup.locked || planning || lookup.failure?.read?.action === "next"}
                onClick={() => { clearReview(); void lookup.next?.(); }}>查看更多搜索结果</Button></div>}
            </div>
          ) : (
            <div className="form">
              <label className="field">
                <span className="field__label">本地 JAR 路径（实例可访问路径）</span>
                <input className="field__input mono" value={localPath} onChange={(e) => { setLocalPath(e.target.value); setTrustLocal(false); clearReview(); }} placeholder="<data>/imports/foo.jar" />
              </label>
              <label className="checkline">
                <input type="checkbox" checked={trustLocal} onChange={(e) => { setTrustLocal(e.target.checked); clearReview(); }} />
                <span>我确认信任该本地 JAR 的来源（不会执行 JAR；不勾选不能生成计划/安装）。</span>
              </label>
              <Button
                variant="secondary"
                disabled={!trustLocal || !localPath.trim() || planning || !stopped || meta?.canOperateInstances === false}
                disabledReason={!trustLocal ? "必须先勾选信任来源" : undefined}
                onClick={() => void makePlan({ source: "local", path: localPath.trim(), kind: projectType, trustConfirmed: true })}
              >
                生成安装计划
              </Button>
            </div>
          )}
            </>
          )}

          {planning ? <Spinner label={upgrading ? "正在生成升级计划" : "正在生成安装计划"} /> : null}
          {planError && failedRead ? <PlanRecovery error={planError} until={lookup.until}
            action={upgrading ? "重新核对升级计划" : "重新核对安装计划"}
            disabled={planning || task.started || !stopped || meta?.canOperateInstances === false ||
              !(upgrading ? canUpgrade : canSearch) || (!!failedRead.choice && !mayPlan(failedRead.choice.item))}
            retry={() => void makePlan(failedRead.body, failedRead.prior, failedRead.choice)} />
            : planError ? <ErrorState error={planError} compact /> : null}
          {plan ? (
            <div className="plan" ref={reviewRef}>
              {additions.current > 0 && <Banner tone="success">已安装 {additions.current} 项前置。请核对原计划，确认后再{upgrading ? "升级" : "安装"}。</Banner>}
              {reviewingSearch && original ? <div className="component-choice" role="status">
                <strong><bdi>{projectLabel(plan)}</bdi></strong>
                <span>{plan.installable ? "可安装" : explainMissing && !blockers.length ? "需安装前置" : "暂不可安装"}</span>
              </div> : <p className="section-title">{upgrading ? "升级计划" : "安装计划"}：{plan.installable ? (upgrading ? "可升级" : "可安装") : (upgrading ? "暂不可升级" : "不可安装")}</p>}
              {!checkedUpgrade && typeof plan.file?.fileName === "string" ? <p className="field-hint">文件 <code>{plan.file.fileName}</code>{typeof plan.version?.versionNumber === "string" ? ` · ${plan.version.versionNumber}` : ""}</p> : null}
              {!release?.selected && <UnlistedWarning channel={plan.version?.channel} />}
              {blockers.length > 0 ? (
                <ul className="plan__blockers" role="alert">
                  {blockers.map((b, i) => <li key={b.code + i}>{b.message || b.code}</li>)}
                </ul>
              ) : null}
              {plan.warnings.length > 0 ? (
                <ul className="plan__warnings">
                  {plan.warnings.map((w, index) => <li key={w.code + index}>{w.code === "SERVER_OPTIONAL"
                    ? "这个组件在服务端可选，请确认服务器需要它。"
                    : w.message || w.code}</li>)}
                </ul>
              ) : null}
              {plan.dependencies && !explainMissing ? (
                <p className="field-hint">
                  {plan.dependencies.missing?.length || plan.dependencies.incompatible?.length
                    ? <>缺少 {plan.dependencies.missing?.length ?? 0} 项依赖，有 {plan.dependencies.incompatible?.length ?? 0} 项不兼容。{plan.dependencies.autoInstall ? "将自动安装缺失的依赖。" : "请先处理依赖，再重新检查。"}</>
                    : plan.dependencies.required?.length ? "已满足声明的必需依赖。" : "没有声明必需的依赖。"}
                </p>
              ) : null}
              {prerequisites &&
                <PrerequisiteChoices plan={plan} path={[prerequisites.projectId]} onReview={setPrerequisite} />}
              {reviewedPlan?.sha512 ? (
                <details className="component-updates__files" key={reviewedPlan.sha512}>
                  <summary>文件与 SHA-512 校验值</summary>
                  {original && !checkedUpgrade && <p className="field-hint">Modrinth 项目 <code>{original.projectId}</code> · 版本 <code>{original.versionId}</code></p>}
                  {checkedUpgrade && <>
                    <p className="field-hint">项目 ID <code>{checkedUpgrade.update.candidate.projectId}</code> · 版本 ID <code>{checkedUpgrade.update.candidate.versionId}</code></p>
                    {typeof plan.file?.fileName === "string" && <p className="field-hint">新文件 <code>{plan.file.fileName}</code></p>}
                    <p className="field-hint component-plan-hash">当前文件 SHA-256 <code>{checkedUpgrade.update.currentSha256}</code></p>
                  </>}
                  <p className="field-hint component-plan-hash">目标文件 SHA-512 <code>{reviewedPlan.sha512}</code></p>
                </details>
              ) : null}
              {checkedUpgrade && <p className="field-hint">确认时会重新核对新旧文件。文件有变动时将停止升级。</p>}
              {!stopped ? <Banner tone="warning">请先停服再安装组件。</Banner> : null}
              {plan.installable && stopped && !checkedUpgrade ? <Banner tone="info">检查通过。请确认文件来源，下次开服时将加载组件。</Banner> : null}
            </div>
          ) : null}
          {notice ? <Banner tone="warning">{notice}</Banner> : null}
        </div>
      )}
    </Dialog>
  );
}
