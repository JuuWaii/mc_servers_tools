import { useEffect, useState } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { InstanceDetail, OperationRecord } from "../../api/types";
import { Dialog } from "../../components/dialog";
import { Banner, Button, ErrorState } from "../../components/primitives";

const terminal = new Set(["succeeded", "failed", "cancelled"]);
const terminalLabels: Record<string, string> = { succeeded: "已发布", failed: "未完成", cancelled: "已取消" };
const phaseLabels: Record<string, string> = {
  resolve: "核对发布来源",
  "download-core": "下载目标核心",
  "download-bootstrap": "下载游戏依赖",
  "stage-candidate": "准备候选目录",
  trial: "试运行候选",
  published: "已发布",
};

type Review = { targetVersion: string; build: string; fileName: string; checksum: string };

export function MigrationPublishForm({ api, instance, targetVersions, onPublished }: {
  api: ApiClient;
  instance: InstanceDetail;
  targetVersions: string[];
  onPublished: () => void;
}) {
  const sourcePatch = /^1\.21\.([345])$/.exec(instance.mcVersion);
  const eligible = instance.state === "stopped" && instance.core?.type === "vanilla" && !instance.core.loader && Boolean(sourcePatch);
  const versions = targetVersions.filter(version => (version === "1.21.4" || version === "1.21.5")
    && sourcePatch && Number(version.at(-1)) >= Number(sourcePatch[1]));
  const [selection, setSelection] = useState("");
  const [requestedBuild, setRequestedBuild] = useState("");
  const [review, setReview] = useState<Review | null>(null);
  const [busy, setBusy] = useState(false);
  const [operation, setOperation] = useState<OperationRecord | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [pollError, setPollError] = useState(false);
  const [submissionUnknown, setSubmissionUnknown] = useState(false);
  const version = versions.includes(selection) ? selection : (versions[0] ?? "");
  const active = Boolean(operation && !terminal.has(operation.state));

  useEffect(() => {
    if (!operation || !active || pollError) return;
    let current = true;
    const timer = window.setTimeout(async () => {
      try {
        const next = (await api.getOperation(operation.id)).operation;
        if (next.id !== operation.id || next.instanceId !== instance.id) throw new Error("操作响应与当前实例不匹配");
        if (!current) return;
        setOperation(next);
        if (next.state === "succeeded") onPublished();
        if (next.state === "failed") setError(new Error(next.error?.message ?? "核心迁移失败"));
      } catch {
        if (current) setPollError(true);
      }
    }, 800);
    return () => { current = false; window.clearTimeout(timer); };
  }, [api, instance.id, operation, active, pollError, onPublished]);

  async function inspectBuild() {
    if (!version || busy || active || submissionUnknown) return;
    setBusy(true);
    setError(null);
    try {
      const { plan } = await api.planCore(instance.id, {
        source: "purpur", gameVersion: version, ...(requestedBuild ? { build: requestedBuild } : {}),
      });
      const build = plan.artifact.upstream?.build;
      const checksum = plan.artifact.hashes?.md5;
      if (plan.source !== "purpur" || plan.gameVersion !== version || typeof build !== "string" || !/^\d{1,9}$/.test(build) ||
          (requestedBuild && requestedBuild !== build) || !checksum || !/^[a-f0-9]{32}$/.test(checksum)) {
        throw new Error("无法确认目标构建及上游校验值");
      }
      setReview({ targetVersion: version, build, fileName: plan.artifact.fileName ?? "Purpur", checksum });
    } catch (caught) { setError(caught); } finally { setBusy(false); }
  }

  async function publish() {
    if (!review || !eligible || busy || active || submissionUnknown) return;
    setBusy(true);
    setError(null);
    try {
      const { operation: next } = await api.publishManagedMigration(instance.id, {
        targetCore: "purpur", targetMcVersion: review.targetVersion, build: review.build,
        expectedMd5: review.checksum, trustJar: true,
      });
      if (!next.id || next.instanceId !== instance.id) throw new Error("服务未返回当前实例的操作记录");
      setOperation(next);
      setPollError(false);
      setReview(null);
      if (next.state === "succeeded") onPublished();
    } catch (caught) {
      if (!(caught instanceof ApiError && caught.status < 500)) {
        setSubmissionUnknown(true);
        setReview(null);
      }
      setError(caught);
    } finally { setBusy(false); }
  }

  if (!eligible && !operation) return <p className="section-hint">受管发布适用于停服且无加载器的 Vanilla 1.21.3–1.21.5 实例。</p>;
  const disableForm = !eligible || busy || active || submissionUnknown;
  return (
    <section className="ai-pane" aria-label="迁移至 Purpur">
      <h2 className="section-title">迁移至 Purpur</h2>
      <div className="ai-plan-form">
        <label className="field">
          <span className="field__label">目标 Minecraft 版本</span>
          <select className="field__input" value={version} disabled={disableForm} onChange={event => setSelection(event.target.value)}>
            {versions.map(target => <option key={target} value={target}>{target}</option>)}
          </select>
        </label>
        <label className="field">
          <span className="field__label">Purpur 构建号</span>
          <input className="field__input" value={requestedBuild} disabled={disableForm}
            inputMode="numeric" placeholder="留空核对当前最新构建" onChange={event => setRequestedBuild(event.target.value.trim())} />
        </label>
      </div>
      <Button variant="secondary" onClick={() => void inspectBuild()}
        disabled={disableForm || !version || Boolean(requestedBuild && !/^\d{1,9}$/.test(requestedBuild))}>
        核对官方工件
      </Button>
      {operation ? <p role="status">迁移 {terminalLabels[operation.state] ?? phaseLabels[operation.progress?.phase ?? ""] ?? "执行中"}</p> : null}
      {pollError ? <Button variant="ghost" onClick={() => setPollError(false)}>重新查询操作</Button> : null}
      {submissionUnknown ? <Banner tone="warning">提交结果未知。请检查该实例的迁移记录和操作状态。</Banner> : null}
      {error && !review ? <ErrorState error={error} compact /> : null}
      <Dialog open={review !== null} destructive title="确认试运行并发布"
        description="后台会试运行隔离候选。试运行成功后保留原目录并切换实例，之后可手动启动目标核心。"
        onClose={() => { if (!busy) setReview(null); }}
        footer={<>
          <Button variant="secondary" onClick={() => setReview(null)} data-cancel="true" disabled={busy}>取消</Button>
          <Button variant="danger" onClick={() => void publish()} disabled={disableForm}>信任此工件并发布</Button>
        </>}>
        {review ? <dl className="facts-grid">
          <div className="fact"><dt>实例</dt><dd>{instance.name}</dd></div>
          <div className="fact"><dt>目标</dt><dd>Purpur {review.targetVersion} build {review.build}</dd></div>
          <div className="fact"><dt>官方文件</dt><dd>{review.fileName}</dd></div>
          <div className="fact"><dt>上游 MD5</dt><dd className="mono">{review.checksum}</dd></div>
        </dl> : null}
        {error ? <ErrorState error={error} compact /> : null}
      </Dialog>
    </section>
  );
}
