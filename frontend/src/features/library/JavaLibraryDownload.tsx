import { CatalogRecovery } from "../transfers/CatalogRecovery";
import { useState } from "react";
import type { ApiClient } from "../../api/client";
import type { JavaLibraryPlan, LibraryJavaArchitecture } from "../../api/types";
import { useAsync } from "../../app/hooks";
import { Button, ErrorState, Spinner } from "../../components/primitives";
import { downloadSize } from "./downloadTracking";
import { useLibraryDownload } from "./LibraryDownloadTask";

export function JavaLibraryDownload({ api, reload }: { api: ApiClient; reload: () => void }) {
  const [options, retryOptions] = useAsync(() => api.javaLibraryOptions(), [api]);
  const [major, setMajor] = useState("");
  const [architecture, setArchitecture] = useState<LibraryJavaArchitecture | "">("");
  const [plan, setPlan] = useState<JavaLibraryPlan | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const task = useLibraryDownload(api, "runtime.library.install", options.data?.operationId, reload);
  const selectedArch = architecture || options.data?.preferredArchitecture || "";
  const locked = reviewing || task.busy;

  async function review() {
    if (!selectedArch || !major) return;
    setPlan(null);
    setError(null);
    task.clearFeedback();
    setReviewing(true);
    try { setPlan((await api.planJavaLibrary(Number(major), selectedArch)).plan); }
    catch (caught) { setError(caught); }
    finally { setReviewing(false); }
  }

  return <section className="library-section" aria-labelledby="library-java-download">
    <h2 className="section-title" id="library-java-download">下载官方 Java</h2>
    {options.status === "loading" ? <Spinner label="正在读取 Java 下载选项" /> : null}
    {options.status === "error" ? <ErrorState error={options.error} onRetry={retryOptions} compact /> : null}
    {options.data && !options.data.architectures.length ? <p>当前平台没有受支持的官方 Java 下载包。</p> : null}
    {options.data?.architectures.length ? <>
      <p className="field-hint">从 Eclipse Adoptium 下载，建议使用本机原生架构。安装后到实例中绑定。</p>
      <div className="ai-plan-form">
        <label className="field" htmlFor="java-library-major"><span className="field__label">Java 主版本</span>
          <select id="java-library-major" className="field__input" value={major} disabled={locked} onChange={event => { setMajor(event.target.value); setPlan(null); setError(null); }}>
            <option value="">请选择</option>{options.data.majors.map(value => <option key={value}>{value}</option>)}
          </select>
        </label>
        <label className="field" htmlFor="java-library-architecture"><span className="field__label">macOS 架构</span>
          <select id="java-library-architecture" className="field__input" value={selectedArch} disabled={locked} onChange={event => { setArchitecture(event.target.value as LibraryJavaArchitecture); setPlan(null); setError(null); }}>
            {options.data.architectures.map(value => <option key={value} value={value}>{value}{value === options.data?.preferredArchitecture ? "（本机推荐）" : ""}</option>)}
          </select>
        </label>
      </div>
      {selectedArch !== options.data.preferredArchitecture ? <p className="field-hint">所选架构与本机推荐值不同，可能无法安装或绑定。安装时会执行 Java 校验。</p> : null}
      <CatalogRecovery api={api} error={error} retry={review} action="重新核对 Java" disabled={!major || !selectedArch || locked}>
        <Button variant="primary" disabled={!major || !selectedArch || locked} onClick={() => void review()}>核对 Java 发行包</Button>
      </CatalogRecovery>
      {plan ? <div className="form">
        <p>{plan.provider} · {plan.version} · {plan.architecture} · {downloadSize(plan.size)}</p>
        <details className="library-details">
          <summary>文件与 SHA-256</summary>
          <p className="mono">{plan.fileName}</p>
          <p>SHA-256 <code className="mono">{plan.sha256}</code></p>
        </details>
        <Button variant="primary" disabled={locked} onClick={() => { setPlan(null); void task.start(() => api.installJavaLibrary(plan)); }}>下载并安装 Java</Button>
      </div> : null}
    </> : null}
    {task.feedback}
  </section>;
}
