import { CatalogRecovery } from "./CatalogRecovery";
import { catalogFeedback } from "./catalogFeedback";
import { useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { JavaLibraryPlan } from "../../api/types";
import { useVisibleRead } from "../../app/useVisibleRead";
import { Dialog } from "../../components/dialog";
import { Button } from "../../components/primitives";
import { measured, size } from "./transferSummary";
import type { SavedTransfer } from "./types";

type Selection = NonNullable<SavedTransfer["selection"]>;
type Review = {
  title: string;
  size?: number | null;
  algorithm: string;
  digest: string;
} & ({ java: JavaLibraryPlan } | { key: string });
type Outcome = { error: boolean; message: string };

function javaVersion(major: number, version: string) {
  if (typeof version !== "string") return false;
  if (major === 8) return /^(?:1\.8\.0_|8u)\d{1,4}-b\d{1,3}$/.test(version);
  return [11, 17, 21, 25].includes(major) &&
    /^(?:11|17|21|25)(?:\.\d{1,3}){0,3}\+\d{1,4}(?:-LTS)?$/.test(version) &&
    parseInt(version, 10) === major;
}

// Only the structured choice can start a lookup. Never pass the record, its
// label or an arbitrary object through to the download API.
export function repeatSelection(item: SavedTransfer): Selection | undefined {
  const value = item.selection;
  if (item.instanceId !== null || !value || typeof value !== "object" || Object.keys(value).length !== 3) return;
  if (item.kind === "runtime.library.install" && "major" in value) {
    const { major, architecture, version } = value;
    if ((architecture === "x86_64" || architecture === "arm64") && javaVersion(major, version)) {
      return { major, architecture, version };
    }
  }
  if (item.kind === "core.library.download" && "source" in value) {
    const { source, gameVersion, build } = value;
    if (typeof gameVersion !== "string" || !/^\d{1,4}\.\d{1,4}(?:\.\d{1,4})?$/.test(gameVersion) ||
        typeof build !== "string") return;
    if (source === "mojang" ? build === gameVersion : (source === "paper" || source === "folia") && /^\d{1,10}$/.test(build)) {
      return { source, gameVersion, build };
    }
  }
}

const sha256 = (digest: unknown): digest is string => typeof digest === "string" && /^[a-f0-9]{64}$/i.test(digest);

async function review(client: ApiClient, selection: Selection, signal: AbortSignal): Promise<Review> {
  if ("major" in selection) {
    const { plan } = await client.planJavaLibrary(selection.major, selection.architecture, signal);
    if (plan.major !== selection.major || plan.architecture !== selection.architecture ||
        plan.provider !== "Eclipse Adoptium" || !javaVersion(plan.major, plan.version) || !sha256(plan.sha256) ||
        !measured(plan.size) || !plan.size) throw new Error();
    return { java: plan, title: "Temurin " + plan.version + " · " + plan.architecture,
      algorithm: "SHA-256", digest: plan.sha256, size: plan.size };
  }
  const { plan } = await client.planCoreLibrary(selection, signal);
  const vanilla = selection.source === "mojang";
  const hash = plan.artifact.hashes?.[vanilla ? "sha1" : "sha256"];
  if (plan.source !== selection.source || plan.gameVersion !== selection.gameVersion ||
      plan.build !== selection.build || !sha256(plan.key) || typeof hash !== "string" ||
      !(vanilla ? /^[a-f0-9]{40}$/i.test(hash) : sha256(hash)) ||
      (plan.artifact.size != null && (!measured(plan.artifact.size) || !plan.artifact.size))) throw new Error();
  const title = vanilla ? "Mojang 原版 " + plan.gameVersion :
    (plan.source === "paper" ? "Paper " : "Folia ") + plan.gameVersion + " · 构建 " + plan.build;
  return { key: plan.key, title, size: plan.artifact.size, algorithm: vanilla ? "SHA-1" : "SHA-256", digest: hash };
}

export function RepeatDownload({ client, selection, onClose, onResult }: {
  client: ApiClient;
  selection: Selection;
  onClose: () => void;
  onResult: (outcome: Outcome) => void;
}) {
  const [state, retry] = useVisibleRead(signal => review(client, selection, signal), [client, selection]);
  const [submitting, setSubmitting] = useState(false);
  const lock = useRef(false);
  const plan = state.status === "success" ? state.data : null;
  const changed = plan && "java" in plan && "major" in selection && plan.java.version !== selection.version;
  const issue = catalogFeedback(state.error);
  const forbidden = state.error instanceof ApiError && [401, 403].includes(state.error.status);
  useEffect(() => {
    function onHide() {
      if (document.hidden && !lock.current) onClose();
    }
    document.addEventListener("visibilitychange", onHide);
    return () => document.removeEventListener("visibilitychange", onHide);
  }, [onClose]);

  async function confirm() {
    if (lock.current || !plan || document.hidden) return;
    lock.current = true;
    setSubmitting(true);
    const java = "java" in plan;
    try {
      const submitted = java ? await client.installJavaLibrary(plan.java)
        : "source" in selection && await client.downloadCoreLibrary(selection, plan.key);
      const job = submitted && submitted.operation;
      if (!job || !job.id || job.instanceId !== null ||
          job.kind !== (java ? "runtime.library.install" : "core.library.download")) throw new Error();
      onResult({ error: false, message: "已提交到下载队列。可在上方查看进度，结束后点「刷新记录」核对结果。" });
    } catch (error) {
      const rejected = error instanceof ApiError && error.status < 500;
      onResult({ error: true, message: rejected
        ? "未能提交下载，请检查当前权限、队列和版本信息，重新核对后再试。"
        : "无法确认提交结果。请先查看下载队列和资源库，避免重复提交。" });
    }
  }

  return <Dialog open destructive title="重新核对下载" onClose={() => { if (!lock.current) onClose(); }} footer={<>
    <Button data-cancel="true" disabled={submitting} onClick={onClose}>取消</Button>
    {state.status === "error" && !forbidden && !issue && <Button onClick={retry}>重新核对</Button>}
    {plan && <Button variant="primary" disabled={submitting} onClick={() => void confirm()}>
      {submitting ? "正在提交…" : "java" in plan ? "确认下载并安装 Java" : "确认下载核心"}
    </Button>}
  </>}>
    {state.status === "error" && issue ? <CatalogRecovery api={client} error={state.error} retry={retry} action="重新核对" />
      : state.status === "error" ? <p role="alert">{forbidden ? "当前会话已无权核对该下载。" :
      "暂时无法核对官方版本，请检查网络，或到资源库选择其他版本。未提交下载。"}</p>
      : !plan ? <p role="status">正在联网核对官方版本，尚未开始下载…</p>
      : <div className="resume-review">
        <div><strong>{plan.title}</strong>
          <p>{"java" in plan ? "Eclipse Adoptium" : "服务端核心"} · {plan.size ? size(plan.size) : "大小待确认"}</p></div>
        {changed && "major" in selection && <p role="alert">原记录为 Temurin {selection.version}。官方当前提供的补丁版本已变更，请核对上方版本。</p>}
        <p>{"java" in plan ? "确认后将安装到全局 Java 库。" : "确认后将下载到全局核心库。"}方屿会重新检查可用缓存和断点，不会修改实例绑定。</p>
        <details>
          <summary tabIndex={0}>查看本次校验值 · {plan.algorithm}</summary>
          <code className="mono">{plan.digest}</code>
        </details>
      </div>}
  </Dialog>;
}
