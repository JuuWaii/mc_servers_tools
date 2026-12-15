import { CatalogRecovery } from "../transfers/CatalogRecovery";
import { useState } from "react";
import type { ApiClient } from "../../api/client";
import type { CoreLibraryEntry, CoreLibraryPlan, CoreSource } from "../../api/types";
import { useAsync } from "../../app/hooks";
import { Button, EmptyState, ErrorState, Spinner } from "../../components/primitives";
import { downloadSize } from "./downloadTracking";
import { useLibraryDownload } from "./LibraryDownloadTask";
import { OfflineCoreDialog, ReviewCachedSource, offlineStatus } from "./OfflineCoreDialog";
import { ResourceFileActions } from "./ResourceFileActions";

export function CoreLibraryDownload({ api, source, version, manage, reloadInstances }: {
  api: ApiClient; source: CoreSource; version: string; manage?: boolean; reloadInstances?: () => void;
}) {
  const [records, reload] = useAsync(() => api.listCoreLibrary(), [api]);
  const task = useLibraryDownload(api, "core.library.download", records.data?.operationId, reload);
  const [installing, setInstalling] = useState<CoreLibraryEntry | null>(null);
  const [review, setReview] = useState<CoreLibraryEntry | null>(null);
  const [verifying, setVerifying] = useState("");
  const [verified, setVerified] = useState("");
  const [error, setError] = useState<unknown>(null);
  async function verify(key: string) {
    setVerifying(key);
    setVerified("");
    setError(null);
    try {
      const result = await api.verifyCoreLibrary(key);
      if (!result.verified) throw new Error("缓存文件未能通过校验");
      setVerified(key);
    } catch (caught) { setError(caught); }
    finally { setVerifying(""); }
  }
  return <>
    <section className="library-section" aria-labelledby="download-core-library">
      <h2 className="section-title" id="download-core-library">下载到核心缓存</h2>
      {source === "fabric" ? <p className="field-hint">Fabric 生成的启动器缺少官方校验值，此处只能下载可核验的文件。</p>
        : !version ? <p className="field-hint">先选择 Minecraft 版本，再核对具体构建。</p>
        : records.status !== "success" ? <p className="field-hint">需要先读取核心缓存，确认是否已有下载任务。</p>
        : <CoreBuildPicker key={`${source}:${version}`} source={source} version={version} api={api} task={task} />}
      {task.feedback}
    </section>
    <section className="library-section" aria-labelledby="downloaded-cores">
      <h2 className="section-title" id="downloaded-cores" tabIndex={-1}>已下载核心</h2>
      {records.status === "loading" ? <Spinner label="读取核心缓存" /> : null}
      {records.status === "error" ? <ErrorState error={records.error} onRetry={reload} compact /> : null}
      {records.status === "success" && !records.data?.items.length ? <EmptyState title="暂无已下载核心" /> : null}
      <ul className="library-file-list">
        {records.data?.items.map(item => <li className="library-file-row" key={item.key}>
          <div><strong>{item.source === "mojang" ? "Vanilla" : item.source} · Minecraft {item.gameVersion} · 构建 {item.build}</strong>
          <p className="field-hint">{item.fileName} · {downloadSize(item.size)}{item.available ? "" : " · 文件缺失或状态异常"}</p>
          {records.data?.canInstallOffline === true && offlineStatus(item) === "unconfirmed" &&
            <p className="field-hint">要离线安装，请先联网核对官方来源。</p>}
          <details className="library-details"><summary>文件校验</summary>
            <p>SHA-256 <code className="mono">{item.sha256}</code></p>
          </details></div>
          <div className="library-actions">
          {records.data?.canInstallOffline === true && offlineStatus(item) === "unconfirmed" &&
            <Button variant="secondary" disabled={Boolean(verifying) || task.busy}
              onClick={() => setReview(item)}>联网核对来源</Button>}
          {records.data?.canInstallOffline === true && offlineStatus(item) === "ready" &&
            <Button variant="secondary" disabled={Boolean(verifying) || task.busy}
              onClick={() => setInstalling(item)}>安装到实例</Button>}
          <Button variant="secondary" disabled={!item.available || Boolean(verifying)} onClick={() => void verify(item.key)}>重新校验</Button>
          {manage ? <ResourceFileActions api={api} resource={{ kind: "core-cache", id: item.key }} onRemoved={reload} /> : null}
          {verified === item.key ? <span role="status">校验通过</span> : null}
          </div>
        </li>)}
      </ul>
      {error ? <ErrorState error={error} compact /> : null}
      {review && records.data?.canInstallOffline === true && (
        <ReviewCachedSource api={api} entry={review} busy={task.busy} onClose={() => setReview(null)}
          onConfirm={() => {
            const { source, gameVersion, build, key } = review;
            setReview(null);
            void task.start(() => api.downloadCoreLibrary({ source, gameVersion, build }, key));
          }} />
      )}
      {installing && records.data?.canInstallOffline === true &&
        <OfflineCoreDialog api={api} entry={installing} reloadInstances={reloadInstances} onClose={() => { setInstalling(null); reload(); }} />}
    </section>
  </>;
}

function CoreBuildPicker({ api, source, version, task }: {
  api: ApiClient; source: CoreSource; version: string; task: ReturnType<typeof useLibraryDownload>;
}) {
  const [builds, retryBuilds] = useAsync(() => api.coreLibraryBuilds(source, version), [api, source, version]);
  const [selection, setSelection] = useState("");
  const [plan, setPlan] = useState<CoreLibraryPlan | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [reviewing, setReviewing] = useState(false);
  const catalog = builds.data?.builds ?? [];
  const build = selection || (catalog.length === 1 ? catalog[0] : "");
  const locked = reviewing || task.busy;
  async function review() {
    if (!build) return;
    setPlan(null);
    setError(null);
    task.clearFeedback();
    setReviewing(true);
    try { setPlan((await api.planCoreLibrary({ source, gameVersion: version, build })).plan); }
    catch (caught) { setError(caught); }
    finally { setReviewing(false); }
  }
  return <div className="form">
    {builds.status === "loading" ? <Spinner label="读取官方构建" /> : null}
    {builds.status === "error" ? <CatalogRecovery api={api} error={builds.error} retry={retryBuilds} action="重读构建列表" fallbackRetry /> : null}
    {builds.status === "success" && !catalog.length ? <p>此版本暂无可核验的构建。</p> : null}
    {catalog.length ? <>
      <label className="field"><span className="field__label">官方构建</span>
        <select className="field__input" value={build} disabled={locked} onChange={event => { setSelection(event.target.value); setPlan(null); setError(null); }}>
          <option value="">请选择</option>{catalog.map(value => <option key={value}>{value}</option>)}
        </select>
      </label>
      <CatalogRecovery api={api} error={error} retry={review} action="重新核对构建" disabled={!build || locked}>
        <Button variant="secondary" disabled={!build || locked} onClick={() => void review()}>核对核心构建</Button>
      </CatalogRecovery>
    </> : null}
    {plan ? <>
      <p>{plan.artifact.fileName}{plan.artifact.size ? ` · ${downloadSize(plan.artifact.size)}` : ""}</p>
      <details className="library-details"><summary>发行校验</summary>
        {Object.entries(plan.artifact.hashes ?? {}).map(([algorithm, digest]) => <p key={algorithm}>{algorithm.toUpperCase()} <code className="mono">{digest}</code></p>)}
      </details>
      {plan.source === "purpur" ? <p>上游提供 MD5，下载后会另外计算缓存的 SHA-256。</p> : null}
      {(plan.source === "forge" || plan.source === "neoforge") ? <p>缓存的是官方安装器。可在实例中确认运行。</p> : null}
      <Button variant="primary" disabled={locked} onClick={() => { setPlan(null); void task.start(() => api.downloadCoreLibrary({
        source: plan.source, gameVersion: plan.gameVersion, build: plan.build,
      }, plan.key)); }}>确认下载核心</Button>
    </> : null}
  </div>;
}
