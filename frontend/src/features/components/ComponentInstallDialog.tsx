// 组件安装/升级：来源搜索或本地 JAR → plan（展示 license/blockers/依赖，不自动装依赖）→ 202 Operation + 轮询。
// 升级 UI 固定同项目/本地路径与 plan versionId/path；后端会重新解析 versionId 或重读文件并下载/hash 校验，
// UI 不宣称文件字节不可变。本地 JAR 必须用户勾选“信任来源”；组件变更要求实例 stopped（不假装热更新）。
import { useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { ComponentPlan, ComponentRecord, InstanceDetail, Meta, OperationRecord } from "../../api/types";
import type { MarketplaceSearchResponse } from "../marketplace/types";
import { routeToHash } from "../../app/router";
import { Dialog } from "../../components/dialog";
import { Banner, Button, ErrorState, Spinner } from "../../components/primitives";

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
};

const PLUGIN_CORES = new Set(["paper", "purpur", "folia"]);
const MOD_CORES = new Set(["fabric", "forge", "neoforge", "quilt"]);
type SearchState = { status: "idle" | "loading" } |
  { status: "error"; error: unknown } | { status: "success"; data: MarketplaceSearchResponse };

export function ComponentInstallDialog(props: InstallDialogProps) {
  if (!props.open) return null;
  const { id, mcVersion, core } = props.instance;
  const target = JSON.stringify([id, mcVersion, core.type, core.loader, core.loaderVersion, props.mode, props.component?.id]);
  return <OpenComponentInstallDialog key={target} {...props} />;
}

function OpenComponentInstallDialog({ api, meta, instance, onClose, onInstalled, mode = "install", component = null }: InstallDialogProps) {
  const upgrading = mode === "upgrade" && component !== null;
  const core = instance.core.type;
  const loader = (instance.core.loader ?? core).replace(/-loader$/, "");
  const projectType = PLUGIN_CORES.has(core) ? "plugin" : MOD_CORES.has(core) && loader === core ? "mod" : null;
  const [tab, setTab] = useState<"search" | "local">("search");
  const [q, setQ] = useState("");
  const [lookup, setLookup] = useState<SearchState>({ status: "idle" });
  const [plan, setPlan] = useState<ComponentPlan | null>(null);
  const [planning, setPlanning] = useState(false);
  const [planError, setPlanError] = useState<unknown>(null);
  const [reviewedPlan, setReviewedPlan] = useState<ReviewedPlan | null>(null);
  const [installing, setInstalling] = useState(false);
  const [operation, setOperation] = useState<OperationRecord | null>(null);
  const [localPath, setLocalPath] = useState("");
  const [trustLocal, setTrustLocal] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const epoch = useRef(0);
  const readEpoch = useRef(0);
  useEffect(() => () => { ++epoch.current; ++readEpoch.current; }, []);

  function clearReview() {
    ++epoch.current;
    setReviewedPlan(null);
    setPlan(null);
    setPlanError(null);
    setPlanning(false);
    setNotice(null);
    setOperation(null);
  }
  function clearSearch() {
    ++readEpoch.current;
    setLookup({ status: "idle" });
    clearReview();
  }
  const close = () => { ++epoch.current; ++readEpoch.current; onClose(); };
  const stopped = instance.state === "stopped";
  const searching = lookup.status === "loading";
  const searchData = lookup.status === "success" ? lookup.data : null;

  async function search(offset = 0) {
    const query = q.trim();
    if (!query || !projectType || installing || searching) return;
    const current = ++readEpoch.current;
    const prior = offset === 0 ? [] : searchData?.results ?? [];
    clearReview();
    setLookup({ status: "loading" });
    try {
      const data = await api.searchMarketplace({ q: query, kind: projectType, instanceId: instance.id, offset, verifyRelease: true });
      if (current !== readEpoch.current) return;
      const target = data.target;
      if (target?.id !== instance.id || target.gameVersion !== instance.mcVersion || target.core !== core || target.loader !== loader || data.kind !== projectType) {
        throw new Error("实例的版本或加载器已变化，请重新打开安装窗口。");
      }
      const results = [...new Map([...prior, ...data.results].map(item => [item.id, item])).values()];
      setLookup({ status: "success", data: { ...data, results } });
    } catch (error) {
      if (current === readEpoch.current) setLookup({ status: "error", error });
    }
  }

  async function makePlan(body: Record<string, unknown>) {
    let effective = body;
    if (upgrading && component) {
      if (component.source === "local") {
        effective = { source: "local", path: localPath.trim(), kind: component.kind ?? undefined, trustConfirmed: true };
      } else {
        const projectIdOrSlug = component.project?.id ?? component.project?.slug;
        if (!projectIdOrSlug) { setPlanError(new Error("组件缺少 Modrinth project id/slug，不能升级；不会按文件名猜测。")); return; }
        effective = { source: "modrinth", projectIdOrSlug, kind: component.kind ?? undefined };
      }
    }
    const epochAtStart = ++epoch.current;
    const instanceIdAtStart = instance.id;
    setPlanning(true);
    setPlanError(null);
    setPlan(null);
    setReviewedPlan(null);
    setOperation(null);
    try {
      const response = await api.planComponent(instanceIdAtStart, effective);
      if (epochAtStart !== epoch.current) return;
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
      if (epochAtStart === epoch.current) setPlanError(error);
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
    if (reviewed.source === "local") {
      return reviewed.path === localPath.trim() && reviewed.trust && trustLocal;
    }
    if (component?.kind && reviewed.kind && reviewed.kind !== component.kind) return false;
    return Boolean(reviewed.versionId && (upgrading || (reviewed.kind === projectType && reviewed.projectId && /^[a-f0-9]{128}$/i.test(reviewed.sha512 ?? ""))));
  }

  async function submit() {
    if (!plan || !reviewedPlan || installing) return;
    if (!stopped) { setNotice("实例不是 stopped：组件变更会被后端拒绝；本界面不做热更新。"); return; }
    if (!reviewedInputMatches(reviewedPlan)) {
      setNotice("计划生成后输入/实例/组件已变化；已使旧计划失效，请重新生成计划，旧计划不会升级。");
      setPlan(null);
      setReviewedPlan(null);
      return;
    }
    let body: Record<string, unknown>;
    if (reviewedPlan.source === "local") {
      if (!reviewedPlan.path || reviewedPlan.trust !== true) {
        setNotice("本地升级计划缺少冻结的 path/trust，拒绝提交。");
        return;
      }
      body = { ...(upgrading ? {} : { source: "local" }), path: reviewedPlan.path, kind: reviewedPlan.kind ?? undefined, trustConfirmed: true };
    } else {
      if (!reviewedPlan.versionId) {
        setNotice("升级计划未冻结明确 versionId，拒绝提交；不会按文件名或 UI 猜测版本。");
        return;
      }
      body = upgrading ? { versionId: reviewedPlan.versionId } : {
        source: "modrinth", projectIdOrSlug: reviewedPlan.projectId, kind: reviewedPlan.kind,
        versionId: reviewedPlan.versionId, expectedSha512: reviewedPlan.sha512, confirm: true,
      };
    }
    const epochAtStart = ++epoch.current;
    const instanceIdAtStart = instance.id;
    setInstalling(true);
    setPlanError(null);
    try {
      const created = upgrading && component
        ? await api.upgradeComponent(instanceIdAtStart, component.id, body)
        : await api.installComponent(instanceIdAtStart, body);
      // Gate 202 itself: a late response after close/switch must not create or poll an operation.
      if (epochAtStart !== epoch.current) return;
      const id = created.operation.id;
      if (!id || (created.operation.instanceId && created.operation.instanceId !== instanceIdAtStart)) throw new Error("安装响应与当前实例不匹配");
      setOperation(created.operation as OperationRecord);
      let terminal: string | null = null;
      for (let i = 0; i < 80; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 750));
        if (epochAtStart !== epoch.current) return;
        const polled = await api.getOperation(id);
        if (epochAtStart !== epoch.current) return;
        if (polled.operation.id !== id || (polled.operation.instanceId && polled.operation.instanceId !== instanceIdAtStart)) throw new Error("安装操作与当前实例不匹配");
        setOperation(polled.operation);
        terminal = polled.operation.state;
        if (terminal === "succeeded") {
          onInstalled(upgrading ? "组件升级完成（后端 Operation 成功）；未执行 JAR。" : "组件安装完成（后端 Operation 成功）；本界面不执行 JAR。");
          close();
          return;
        }
        if (terminal === "failed" || terminal === "cancelled") {
          setNotice(`${upgrading ? "升级" : "安装"}${terminal === "failed" ? "失败" : "已取消"}：${polled.operation.error?.message ?? `后端 Operation ${terminal}`}`);
          return;
        }
        // queued/running/unknown nonterminal: continue, never present success early.
      }
      setNotice(`${upgrading ? "升级" : "安装"}状态未知：Operation 仍在排队/运行或轮询窗口结束；不会把未知当成功。`);
    } catch (error) {
      if (epochAtStart === epoch.current) setPlanError(error);
    } finally {
      if (epochAtStart === epoch.current) setInstalling(false);
    }
  }

  const canSearch = meta?.capabilities.components?.install === true;
  const canUpgrade = meta?.capabilities.components?.upgrade === true;
  return (
    <Dialog
      open
      title={upgrading ? "升级组件" : "安装组件"}
      description={upgrading ? "升级前会核对同项目版本或指定的本地文件，并重新校验文件。" : "按当前实例筛选可用于服务端的文件。生成安装计划后可检查版本、校验值和依赖。"}
      onClose={close}
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={installing}>
            关闭
          </Button>
          <Button
            variant="primary"
            onClick={() => void submit()}
            disabled={!plan?.installable || !reviewedPlan || !reviewedInputMatches(reviewedPlan) || !stopped || installing || (upgrading && !canUpgrade)}
            disabledReason={!stopped ? "实例不是 stopped，需先停服" : !plan?.installable ? `${upgrading ? "升级" : "安装"}计划不可行（见 blockers）` : (upgrading && !canUpgrade ? "components.upgrade=false" : undefined)}
          >
            {installing ? (upgrading ? "升级中…" : "安装中…") : (upgrading ? "升级（202 Operation）" : "安装（202 Operation）")}
          </Button>
        </>
      }
    >
      {!upgrading && !canSearch ? (
        <Banner tone="warning">后端能力矩阵 components.install=false；当前版本不提供安装。</Banner>
      ) : (
        <div className="form">
          {upgrading ? (
            <div className="form">
              <Banner tone="info">
                仅升级当前组件 {component?.file ?? component?.fileName ?? component?.id}；计划固定同项目/本地路径，但后端会重新解析 versionId 或重读本地文件并下载/hash 校验；UI 不宣称文件字节不可变。
              </Banner>
              {!canUpgrade ? <Banner tone="warning">后端能力矩阵 components.upgrade=false；当前版本不提供升级。</Banner> : null}
              {component?.source === "local" ? (
                <>
                  <label className="field">
                    <span className="field__label">本地升级 JAR 路径（实例可访问路径）</span>
                    <input className="field__input mono" value={localPath} disabled={installing} onChange={(e) => { setLocalPath(e.target.value); clearReview(); }} placeholder="<data>/imports/foo-new.jar" />
                  </label>
                  <label className="checkline">
                    <input type="checkbox" checked={trustLocal} disabled={installing} onChange={(e) => { setTrustLocal(e.target.checked); clearReview(); }} />
                    <span>我确认信任该本地 JAR 的来源（不会执行 JAR；不勾选不能生成计划/升级）。</span>
                  </label>
                  <Button variant="secondary" disabled={!trustLocal || !localPath.trim() || planning || !canUpgrade} onClick={() => void makePlan({ source: "local", path: localPath.trim(), kind: component.kind ?? undefined, trustConfirmed: true })}>
                    生成升级计划
                  </Button>
                </>
              ) : (
                <Button variant="secondary" disabled={planning || !canUpgrade || !(component?.project?.id ?? component?.project?.slug)} onClick={() => void makePlan({ source: "modrinth", projectIdOrSlug: component?.project?.id ?? component?.project?.slug, kind: component?.kind ?? undefined })}>
                  生成同项目升级计划
                </Button>
              )}
            </div>
          ) : projectType === null ? (
            <Banner tone="info">{core === "vanilla" ? "原版实例不支持模组或插件。" : "当前核心与加载器没有可用的模组或插件安装方式。"}</Banner>
          ) : (
            <>
          <div className="segmented" role="tablist" aria-label="组件来源">
            <button type="button" role="tab" disabled={installing} aria-selected={tab === "search"} className={tab === "search" ? "segmented__item segmented__item--active" : "segmented__item"} onClick={() => { if (tab !== "search") { setTab("search"); clearSearch(); } }}>
              来源搜索
            </button>
            <button type="button" role="tab" disabled={installing} aria-selected={tab === "local"} className={tab === "local" ? "segmented__item segmented__item--active" : "segmented__item"} onClick={() => { if (tab !== "local") { setTab("local"); clearSearch(); } }}>
              本地 JAR
            </button>
          </div>

          {tab === "search" ? (
            <div className="form">
              <div className="search-row">
                <input className="field__input" value={q} maxLength={120} disabled={installing} onChange={(e) => { setQ(e.target.value); clearSearch(); }} placeholder="搜索项目（如 spark）" aria-label="搜索项目" onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) void search(); }} />
                <Button variant="secondary" onClick={() => void search()} disabled={searching || installing || !q.trim()}>
                  {searching ? "搜索中…" : "搜索"}
                </Button>
              </div>
              <p className="field-hint">{projectType === "plugin" ? "服务器插件" : "服务端模组"} · Minecraft {instance.mcVersion} · {projectType === "mod" ? `${loader}${instance.core.loaderVersion ? ` ${instance.core.loaderVersion}` : ""}` : core}{core === "folia" ? " · 要求明确发布 Folia 发行文件" : ""}</p>
              {meta?.capabilities.marketplace && !installing ? <div><a onClick={close} href={routeToHash({ kind: "marketplace", custom: { kind: projectType, instanceId: instance.id } })}>
                {projectType === "plugin" ? "从自定义来源查找插件" : "从自定义来源查找模组"}
              </a></div> : null}
              {lookup.status === "error" ? <ErrorState error={lookup.error} onRetry={() => void search()} compact /> : null}
              {searching ? <Spinner label="正在搜索来源" /> : null}
              {searchData?.incompatibility ? <Banner tone="warning">{searchData.incompatibility}</Banner> : null}
              {searchData?.incomplete ? <Banner tone="warning">部分项目的发行文件暂时无法核对。重新搜索可重试。</Banner> : null}
              {searchData && !searchData.incompatibility && !searchData.incomplete && searchData.results.length === 0 ? <p className="section-hint" role="status">{searchData.nextOffset ? "当前页没有匹配的发行文件，可以继续查看。" : "没有匹配的服务端发行文件。"}</p> : null}
              {searchData && searchData.results.length > 0 ? (
                <div className="search-results" role="list">
                  {searchData.results.map((item) => (
                    <div key={item.id} className="search-result" role="listitem">
                      <div>
                        <p className="cell-strong">{item.title} <span className="mono cell-sub">{item.slug}</span></p>
                        <p className="cell-sub">下载 {item.downloads ?? "—"} · 许可证 {item.license ?? "未提供"}</p>
                      </div>
                      <Button
                        variant="secondary"
                        onClick={() => {
                          void makePlan({ source: "modrinth", projectIdOrSlug: item.id, kind: projectType, ...(item.compatibleVersionId ? { versionId: item.compatibleVersionId } : {}) });
                        }}
                        disabled={planning || installing || !searchData.canInstall}
                        disabledReason={!searchData.canInstall ? "需要操作权限和已停止的实例" : undefined}
                      >
                        生成安装计划
                      </Button>
                    </div>
                  ))}
                </div>
              ) : null}
              {searchData?.nextOffset ? <div><Button onClick={() => void search(searchData.nextOffset ?? 0)} disabled={installing}>查看更多搜索结果</Button></div> : null}
            </div>
          ) : (
            <div className="form">
              <label className="field">
                <span className="field__label">本地 JAR 路径（实例可访问路径）</span>
                <input className="field__input mono" value={localPath} disabled={installing} onChange={(e) => { setLocalPath(e.target.value); clearReview(); }} placeholder="<data>/imports/foo.jar" />
              </label>
              <label className="checkline">
                <input type="checkbox" checked={trustLocal} disabled={installing} onChange={(e) => { setTrustLocal(e.target.checked); clearReview(); }} />
                <span>我确认信任该本地 JAR 的来源（不会执行 JAR；不勾选不能生成计划/安装）。</span>
              </label>
              <Button
                variant="secondary"
                disabled={!trustLocal || !localPath.trim() || planning || installing || !stopped}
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
          {planError ? <ErrorState error={planError} compact /> : null}
          {plan ? (
            <div className="plan">
              <p className="section-title">{upgrading ? "升级计划" : "安装计划"}：{plan.installable ? (upgrading ? "可升级" : "可安装") : "不可安装"}</p>
              {typeof plan.file?.fileName === "string" ? <p className="field-hint">文件 <code>{plan.file.fileName}</code>{typeof plan.version?.versionNumber === "string" ? ` · ${plan.version.versionNumber}` : ""}</p> : null}
              {reviewedPlan?.sha512 ? <p className="field-hint component-plan-hash">SHA-512 <code>{reviewedPlan.sha512}</code></p> : null}
              {plan.blockers.length > 0 ? (
                <ul className="plan__blockers" role="alert">
                  {plan.blockers.map((b) => <li key={b.code}>{b.code}：{b.message}</li>)}
                </ul>
              ) : null}
              {plan.warnings.length > 0 ? (
                <ul className="plan__warnings">
                  {plan.warnings.map((w) => <li key={w.code}>{w.code}：{w.message}</li>)}
                </ul>
              ) : null}
              {plan.dependencies ? (
                <p className="field-hint">
                  依赖：必需 {plan.dependencies.required?.length ?? 0}、缺失 {plan.dependencies.missing?.length ?? 0}、不兼容 {plan.dependencies.incompatible?.length ?? 0}；自动装依赖={plan.dependencies.autoInstall === true ? "是" : "否（需你手动处理缺失依赖，再重新 plan）"}。
                </p>
              ) : null}
              {!stopped ? <Banner tone="warning">实例不是 stopped：安装会被后端拒绝（INSTANCE_MUST_BE_STOPPED），请先停服。</Banner> : null}
              {plan.installable && stopped ? <Banner tone="info">计划可行；点击「{upgrading ? "升级" : "安装"}」会创建 202 Operation，进度来自后端轮询，不执行 JAR。</Banner> : null}
            </div>
          ) : null}
          {operation ? (
            <p className="inline-note" role="status">
              Operation {operation.id}：{operation.state}
              {operation.progress?.phase ? ` · ${operation.progress.phase}` : ""}
              {operation.progress?.total ? ` ${operation.progress.done ?? 0}/${operation.progress.total}` : ""}
            </p>
          ) : null}
          {notice ? <Banner tone="warning">{notice}</Banner> : null}
        </div>
      )}
    </Dialog>
  );
}
