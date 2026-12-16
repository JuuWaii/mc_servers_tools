import { useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { ComponentPlan, InstanceDetail, Meta, OperationRecord } from "../../api/types";
import { routeToHash } from "../../app/router";
import { Dialog } from "../../components/dialog";
import { IconChevronRight, IconCube } from "../../components/icons";
import { Banner, Button, formatBytes, Spinner } from "../../components/primitives";
import { installFailure, installProgress } from "../marketplace/installProgress";
import { checkCatalogPlan, cooldown, rememberWait, useMarketplaceWait, WaitingForCatalog } from "../marketplace/catalogWait";
import { PlanRecovery } from "../marketplace/PlanRecovery";
import { useInstallTask } from "../useInstallTask";
import { missingProjects, planRequest, projectLabel, verifyPrerequisite, type PinnedFile, type RequiredProject } from "./prerequisites";
import "./prerequisites.css";

export function PrerequisiteChoices({ plan, path, onReview }: {
  plan: ComponentPlan; path: string[]; onReview: (target: RequiredProject) => void;
}) {
  const choices = missingProjects(plan);
  if (!choices.length) return null;
  return <section className="prereqs" aria-label="缺少的必需前置">
    <strong>需要 {choices.length} 项前置</strong>
    <p>点击项目查看名称、版本和下载大小。逐项确认后会重新检查原计划。</p>
    <ul>{choices.map(item => {
      const reason = path.includes(item.projectId) ? "前置关系循环，请核对作者说明。"
        : path.length >= 6 ? "前置层数较多，请单独核对后再安装。" : null;
      return <li key={item.projectId + "/" + item.versionId}>
        <div><code>{item.projectId}</code><span>{item.versionId ? "指定版本 " + item.versionId : "匹配兼容的正式版"}</span></div>
        {reason ? <span>{reason}</span> : <button type="button" className="btn btn--secondary" aria-label={"查看前置 " + item.projectId + (item.versionId ? " " + item.versionId : "")}
          onClick={() => onReview(item)}>查看前置 <IconChevronRight size={14} /></button>}
      </li>;
    })}</ul>
  </section>;
}

type Step = { target: RequiredProject; file: PinnedFile | null; title?: string };
type Review = { plan: ComponentPlan; file: PinnedFile };
type Props = {
  api: ApiClient; meta: Meta | null; instance: InstanceDetail;
  original: PinnedFile; parentName: string; target: RequiredProject;
  onClose: () => void; onBack: (installed: number) => void; onSubmitting?: () => void;
  onChanged: () => void;
};

export function PrerequisiteDialog({ api, meta, instance, original, parentName, target, onClose, onBack, onSubmitting, onChanged }: Props) {
  // Retain only the path and pinned identities. Never leave a previously
  // actionable plan on screen while switching steps or checking a parent.
  const [steps, setSteps] = useState<Step[]>([{ target, file: null }]);
  const active = steps[steps.length - 1]!; // The last step exits via onBack without emptying this stack.
  const [review, setReview] = useState<Review | null>(null);
  const [problem, setProblem] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  const until = useMarketplaceWait(api);
  const total = useRef(0);
  const submitted = useRef(false);
  const task = useInstallTask(api, "components.install", instance.id);
  const allowed = instance.state === "stopped" && meta?.canOperateInstances === true && meta.capabilities.components?.install === true;
  const { operation } = task;
  const parent = steps[steps.length - 2]?.title || parentName;

  useEffect(() => {
    if (!allowed || task.started) { setReview(null); return; }
    if (cooldown(api)) { setProblem(new WaitingForCatalog()); return; }
    setProblem(null);
    const abort = new AbortController();
    const body = { ...planRequest(active.file ?? active.target), newProjectOnly: true };
    api.planComponent(instance.id, body, abort.signal).then(({ plan }) => {
      if (abort.signal.aborted) return;
      checkCatalogPlan(plan);
      const file = verifyPrerequisite(plan, active.target, active.file);
      setReview({ plan, file });
    }).catch(error => {
      if (abort.signal.aborted) return;
      rememberWait(api, error);
      setProblem(error);
    });
    return () => abort.abort();
  }, [api, instance.id, active, attempt, allowed, task.started]);

  function back() {
    if (steps.length === 1) { onBack(total.current); return; }
    setReview(null);
    setProblem(null);
    setSteps(steps.slice(0, -1));
  }
  useEffect(() => {
    if (!submitted.current || operation?.state !== "succeeded") return;
    submitted.current = false;
    total.current++;
    onChanged();
    task.reset();
    back();
  });

  function open(next: RequiredProject) {
    if (!review || !allowed || task.started) return;
    setSteps([...steps.slice(0, -1), { ...active, file: review.file, title: projectLabel(review.plan) }, { target: next, file: null }]);
    setReview(null);
    setProblem(null);
  }

  function submit() {
    if (!allowed || task.started || !review?.plan.installable || submitted.current) return;
    const { file } = review;
    task.submit(async () => {
      submitted.current = true;
      onSubmitting?.();
      const result = await api.installComponent(instance.id, { ...planRequest(file), newProjectOnly: true, confirm: true, expectedSha512: file.sha512 }, crypto.randomUUID());
      return result.operation as OperationRecord;
    });
  }

  if (task.started) {
    const href = routeToHash({ kind: "instance", id: instance.id, tab: "tasks",
      focus: operation ? { kind: "task", id: operation.id } : undefined });
    return <Dialog open title="安装前置" onClose={onClose} footer={<>
      <Button onClick={onClose}>关闭</Button>
      {meta?.capabilities.instanceTasks && <a className="btn btn--secondary" onClick={onClose} href={href}>查看实例任务</a>}
      {task.unavailable && <Button onClick={task.retry}>重新查询进度</Button>}
    </>}>
      {task.problem || !submitted.current ? <Banner tone="warning">请在任务中核对已有安装结果，再检查组件列表。</Banner>
        : task.unavailable ? <Banner tone="warning">暂时查不到任务，请重新查询进度。无需再次提交。</Banner>
        : task.done && operation?.state !== "succeeded" ? <Banner tone="warning">{operation?.state === "cancelled" ? "已取消安装。" : installFailure(operation?.error?.code)} 请重新核对组件列表。</Banner>
        : <p role="status">{operation ? installProgress(operation) : "正在提交，请稍候…"}</p>}
      <p className="field-hint">关闭窗口不会取消已有任务。原组件仍需单独确认。</p>
    </Dialog>;
  }
  const plan = review?.plan;
  const version = plan?.version?.versionNumber;
  const license = (plan?.project?.license as { id?: unknown } | undefined)?.id;
  return <Dialog open key={steps.length} title="核对前置" onClose={onClose} footer={<>
    <Button variant="secondary" onClick={back}>{steps.length > 1 ? "返回上一级" : "返回原计划"}</Button>
    <Button variant="primary" disabled={!allowed || !plan?.installable} onClick={submit}>确认安装此前置</Button>
  </>}>
    <div className="prereq-review">
      <p className="prereq-review__from">{instance.name} · {instance.core.type} {instance.mcVersion}</p>
      <p><bdi>{parent}</bdi> 需要 {active.target.kind === "plugin" ? "插件" : "模组"} <code>{active.target.projectId}</code>
        {active.target.versionId && <> · 作者指定版本 <code>{active.target.versionId}</code></>}</p>
      {!allowed ? <Banner tone="warning">请确认服务器已停止，且当前会话有安装权限。</Banner>
        : problem ? <PlanRecovery error={problem} until={until} action="重新核对前置"
          retry={() => { setProblem(null); setAttempt(value => value + 1); }} />
        : !plan || !review ? <Spinner label="正在核对前置版本" /> : <>
          <div className="prereq-review__file">
            <IconCube size={22} />
            <div><strong><bdi>{projectLabel(plan)}</bdi></strong>
              <span>Modrinth · {typeof version === "string" ? version : review.file.versionId}
                {typeof plan.file?.size === "number" && " · " + formatBytes(plan.file.size)}
                {typeof license === "string" && " · " + license}</span>
              {typeof plan.file?.fileName === "string" && <span><bdi>{plan.file.fileName}</bdi></span>}
            </div>
          </div>
          <details className="component-updates__files"><summary>版本与 SHA-512 校验值</summary>
            <p>版本 ID <code>{review.file.versionId}</code></p><code>{review.file.sha512}</code>
          </details>
          {plan.blockers.map((b, i) => b.code !== "DEPENDENCY_MISSING" || !missingProjects(plan).length || missingProjects(plan).length !== plan.dependencies?.missing?.length
            ? <Banner key={i} tone="warning">{b.message || b.code}</Banner> : null)}
          {plan.warnings.some(w => w.code === "DEPENDENCY_OPTIONAL") && <details className="component-updates__files">
            <summary>另有可选依赖，无需一并安装</summary>
            {plan.warnings.map((w, i) => w.code === "DEPENDENCY_OPTIONAL" && <p key={i}>{w.message}</p>)}
          </details>}
          {plan.warnings.map((w, i) => w.code !== "DEPENDENCY_OPTIONAL" &&
            <p className="field-hint" key={i}>{w.code === "SERVER_OPTIONAL" ? "作者将服务端支持标为可选，请确认这台服务器需要它。" : w.message || w.code}</p>)}
          <PrerequisiteChoices plan={plan} path={[original.projectId, ...steps.map(s => s.target.projectId)]} onReview={open} />
          {plan.installable && <p className="field-hint">只安装这一项。请确认信任该项目，下次开服时才会加载。</p>}
        </>}
    </div>
  </Dialog>;
}
