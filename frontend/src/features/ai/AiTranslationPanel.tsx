// R7 AI 汉化：覆盖层（不改原文件）+ 文件计划预览 + 二次确认写入。
// 覆盖层和已应用计划的撤销可以离线使用。
import { useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { AiOverlayItem, AiPlanRequest, AiPlanResponse, InstanceSummary, Meta } from "../../api/types";
import { useAsync } from "../../app/hooks";
import { Banner, Button, EmptyState, ErrorState, Spinner, formatRelative } from "../../components/primitives";
import { ApiError } from "../../api/errors";

export type AiFileReceipt = {
  runId: string;
  beforeHash: string;
  afterHash: string;
  instanceId: string;
  relPath: string;
  expiresAtMs: number;
};

export function AiTranslationPanel({ api, meta, instances, onNotify, receipt, onReceiptChange }: {
  api: ApiClient; meta: Meta; instances: InstanceSummary[]; onNotify: (m: string) => void;
  receipt?: AiFileReceipt | null; onReceiptChange?: (receipt: AiFileReceipt | null) => void;
}) {
  const ai = meta.capabilities.ai;
  const fixture = meta.instances?.items ?? [];
  const choices = instances.length ? instances.map((i) => ({ id: i.id, name: i.name })) : fixture.map((i) => ({ id: i.id, name: i.name }));
  const initialReceipt = receipt && receipt.expiresAtMs > Date.now() && choices.some(choice => choice.id === receipt.instanceId) ? receipt : null;
  const [instanceId, setInstanceId] = useState(initialReceipt?.instanceId ?? choices[0]?.id ?? "");
  const [relPath, setRelPath] = useState(initialReceipt?.relPath ?? "config.json");
  const [keyPath, setKeyPath] = useState("motd");
  const [translated, setTranslated] = useState("");
  const overlaySupported = relPath.endsWith(".json");
  const [overlay, reload] = useAsync<{ items: AiOverlayItem[] }>(() => (instanceId && overlaySupported && ai?.overlay ? api.getAiOverlay(instanceId, relPath) : Promise.resolve({ items: [] })), [instanceId, relPath, ai?.overlay]);
  const [saving, setSaving] = useState(false); const [saveError, setSaveError] = useState<unknown>(null);
  const [planType, setPlanType] = useState<AiPlanRequest["type"]>("json");
  const [targetLang, setTargetLang] = useState("zh");
  const [outbound, setOutbound] = useState(false);
  const [planning, setPlanning] = useState(false); const [plan, setPlan] = useState<AiPlanResponse | null>(null); const [planError, setPlanError] = useState<unknown>(null);
  const [challenge, setChallenge] = useState<string | null>(null);
  const [applyConfirmed, setApplyConfirmed] = useState(false);
  const [applying, setApplying] = useState(false); const [applied, setApplied] = useState<AiFileReceipt | null>(initialReceipt); const [applyError, setApplyError] = useState<unknown>(null);
  const epoch = useRef(0);
  const instanceIdRef = useRef(instanceId);
  const relPathRef = useRef(relPath);
  const [rollbackConfirmed, setRollbackConfirmed] = useState(false); const [rollingBack, setRollingBack] = useState(false); const [rollbackError, setRollbackError] = useState<unknown>(null); const [, setClock] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setClock((n) => n + 1), 15_000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => {
    if (instanceIdRef.current === instanceId && relPathRef.current === relPath) return;
    instanceIdRef.current = instanceId;
    relPathRef.current = relPath;
    epoch.current += 1;
    // Undo/plan are only valid for the same successful application and current instance/path.
    setPlan(null); setChallenge(null); setApplied(null); onReceiptChange?.(null);
    setRollbackConfirmed(false); setRollbackError(null); setRollingBack(false); setPlanning(false); setApplying(false);
  }, [instanceId, relPath, onReceiptChange]);
  const canPlan = ai?.planFile === true && ai?.applyFile === true;
  if (!ai?.overlay && !ai?.rollbackFile && !canPlan) return <EmptyState title="汉化功能不可用" />;

  function recordReceipt(next: AiFileReceipt | null) {
    setApplied(next);
    onReceiptChange?.(next);
  }

  async function save() {
    if (!translated.trim()) return;
    setSaving(true); setSaveError(null);
    try { await api.putAiOverlay({ instanceId, relPath, keyPath, translated: translated.trim() }); setTranslated(""); onNotify("覆盖层已保存（不改原文件）"); reload(); }
    catch (e) { setSaveError(e); } finally { setSaving(false); }
  }
  async function runPlan() {
    const epochAtStart = ++epoch.current;
    const instanceIdAtStart = instanceId;
    const relPathAtStart = relPath;
    setPlanning(true); setPlanError(null); setPlan(null);
    try {
      const next = await api.planAiFile({ instanceId: instanceIdAtStart, relPath: relPathAtStart, type: planType, targetLang, confirmOutbound: true });
      if (epochAtStart !== epoch.current || instanceIdRef.current !== instanceIdAtStart || relPathRef.current !== relPathAtStart) return;
      if (next.instanceId !== instanceIdAtStart || next.relPath !== relPathAtStart) {
        setPlanError(new Error("计划身份与当前实例/路径不一致，拒绝使用该计划。"));
        return;
      }
      setPlan(next); setChallenge(next.consentChallenge ?? null);
    }
    catch (e) { if (epochAtStart === epoch.current && instanceIdRef.current === instanceIdAtStart && relPathRef.current === relPathAtStart) setPlanError(e); }
    finally { if (epochAtStart === epoch.current && instanceIdRef.current === instanceIdAtStart && relPathRef.current === relPathAtStart) setPlanning(false); }
  }
  async function apply() {
    const planAtStart = plan;
    if (!planAtStart || !challenge) { setApplyError(new Error("缺少一次性 consent challenge，请重新生成计划（旧 challenge 不可复用）")); return; }
    if (planAtStart.instanceId !== instanceId || planAtStart.relPath !== relPath) { setApplyError(new Error("计划身份与当前实例/路径不一致，拒绝写入。")); return; }
    const epochAtStart = ++epoch.current;
    const instanceIdAtStart = instanceId;
    const relPathAtStart = relPath;
    setApplying(true); setApplyError(null);
    try {
      const r = await api.applyAiPlan(planAtStart.planId, challenge);
      if (epochAtStart !== epoch.current || instanceIdRef.current !== instanceIdAtStart || relPathRef.current !== relPathAtStart) return;
      if (r.applied !== true || r.instanceId !== planAtStart.instanceId || r.relPath !== planAtStart.relPath
        || r.beforeHash !== planAtStart.baseHash || r.afterHash !== planAtStart.afterHash
        || typeof r.runId !== "string" || !r.runId) {
        setApplyError(new Error("写入响应身份/哈希与冻结计划不一致，未确认成功。"));
        return;
      }
      recordReceipt({ runId: r.runId, beforeHash: r.beforeHash, afterHash: r.afterHash, instanceId: r.instanceId, relPath: r.relPath, expiresAtMs: Date.now() + 10 * 60_000 });
      setChallenge(null); setRollbackConfirmed(false); setRollbackError(null);
      onNotify("汉化文件已写入（后端重校验，仅目标实例）");
    } catch (e) {
      if (epochAtStart === epoch.current && e instanceof ApiError && e.code === "CONSENT_CHALLENGE_INVALID") setChallenge(null);
      if (epochAtStart === epoch.current) setApplyError(e);
    } finally { if (epochAtStart === epoch.current) setApplying(false); }
  }

  async function rollbackApplied() {
    if (!applied || !ai?.rollbackFile || applied.instanceId !== instanceId || applied.relPath !== relPath) return;
    if (Date.now() >= applied.expiresAtMs) { setRollbackError(new Error("撤销窗口已过期（10 分钟）；请重新应用后再撤销。")); return; }
    const epochAtStart = ++epoch.current;
    const appliedAtStart = applied;
    setRollingBack(true); setRollbackError(null);
    try {
      const r = await api.rollbackAiFile(appliedAtStart.runId);
      if (epochAtStart !== epoch.current || instanceIdRef.current !== appliedAtStart.instanceId || relPathRef.current !== appliedAtStart.relPath) return;
      if (!r || r.rolledBack !== true || r.runId !== appliedAtStart.runId || r.instanceId !== appliedAtStart.instanceId || r.relPath !== appliedAtStart.relPath || typeof r.restoredHash !== "string" || r.restoredHash !== appliedAtStart.beforeHash) {
        throw new Error("撤销响应身份/内容不一致（restoredHash 必须等于 beforeHash），未确认成功。");
      }
      recordReceipt(null); setRollbackConfirmed(false);
      onNotify(`已撤销本次汉化文件写入（runId ${r.runId}，restoredHash ${r.restoredHash.slice(0, 16)}…）`);
    } catch (e) {
      if (epochAtStart === epoch.current) setRollbackError(e);
    } finally { if (epochAtStart === epoch.current) setRollingBack(false); }
  }

  const undoVisible = Boolean(applied && ai?.rollbackFile === true && applied.instanceId === instanceId && applied.relPath === relPath);
  const undoExpired = Boolean(applied && Date.now() >= applied.expiresAtMs);

  return (
    <section className="page" aria-labelledby="ai-title">
      <header className="page__header"><div>
        <h1 id="ai-title" className="page__title">汉化（AI 辅助）</h1>
        <p className="page__subtitle">覆盖层优先（不改原文件）；文件汉化需逐段预览并二次确认。仅作用于目标实例。</p>
      </div></header>
      {canPlan ? <Banner tone={ai?.outboundStub ? "info" : "warning"}>
        {ai?.outboundStub ? "当前为本地 stub：未真实外发；paid 关闭（付费返回 501）。生成计划会外发（stub 除外），需确认；写入需二次确认。" : "生成文件计划会外发，请确认范围；写入需二次确认。"}
      </Banner> : <Banner tone="info">可离线使用覆盖层和撤销。启用 AI 提供方后可生成文件汉化计划。</Banner>}
      <div className="ai-layout">
        <div className="ai-pane">
          <h2 className="section-title">目标与覆盖层</h2>
          <label className="field"><span className="field__label">实例</span>
            <select className="field__input" value={instanceId} onChange={(e) => setInstanceId(e.target.value)}>
              {choices.length === 0 ? <option value="">（无可用实例）</option> : null}
              {choices.map((c) => <option key={c.id} value={c.id}>{c.name}（{c.id.slice(0, 8)}…）</option>)}
            </select>
          </label>
          <label className="field"><span className="field__label">文件相对路径</span><input className="field__input mono" value={relPath} onChange={(e) => setRelPath(e.target.value)} /></label>
          {ai?.overlay ? <>
          <label className="field"><span className="field__label">keyPath</span><input className="field__input mono" value={keyPath} onChange={(e) => setKeyPath(e.target.value)} /></label>
          <label className="field"><span className="field__label">中文译文</span><input className="field__input" value={translated} onChange={(e) => setTranslated(e.target.value)} placeholder="欢迎来到服务器" /></label>
          <Button variant="primary" onClick={() => void save()} disabled={saving || !instanceId || !translated.trim() || !overlaySupported}>{saving ? "保存中…" : "保存覆盖层"}</Button>
          {!overlaySupported ? <p className="field-hint">覆盖层适用于 JSON 文件。</p> : null}
          {saveError ? <ErrorState error={saveError} compact /> : null}
          <h2 className="section-title">已有覆盖层</h2>
          {overlay.status === "loading" ? <Spinner label="读取覆盖层" /> : null}
          {overlay.status === "error" ? <ErrorState error={overlay.error} onRetry={reload} compact /> : null}
          {overlaySupported && overlay.status === "success" && (overlay.data?.items.length ?? 0) === 0 ? <p className="section-hint">暂无覆盖层（文件改动后自动失效；空列表是真实结果）。</p> : null}
          {overlay.data?.items.length ? (
            <table className="table"><thead><tr><th>keyPath</th><th>原文</th><th>译文</th><th>类型</th><th>时间</th></tr></thead>
              <tbody>{overlay.data.items.map((i) => <tr key={`${i.keyPath}-${i.fileHash}`}><td className="mono">{i.keyPath}</td><td>{i.original}</td><td>{i.translated}</td><td>{i.type}</td><td>{formatRelative(i.createdAtMs)}</td></tr>)}</tbody>
            </table>
          ) : null}
          </> : null}
        </div>
        <div className="ai-pane">
          {canPlan ? <>
          <h2 className="section-title">文件汉化计划</h2>
          <div className="ai-plan-form">
            <label className="field"><span className="field__label">格式</span>
              <select className="field__input" value={planType} onChange={(e) => setPlanType(e.target.value as AiPlanRequest["type"])}>
                <option value="json">JSON</option>
                <option value="text">文本</option>
                <option value="properties">Java properties</option>
                <option value="yaml">YAML</option>
                <option value="toml">TOML</option>
              </select>
            </label>
            <label className="field"><span className="field__label">目标语言</span><input className="field__input" value={targetLang} onChange={(e) => setTargetLang(e.target.value)} /></label>
          </div>
          {planType === "properties" || planType === "yaml" || planType === "toml" ? (
            <p className="field-hint">文件计划仅翻译单行展示字段。server.properties 支持服务器公告（motd）。</p>
          ) : null}
          <label className="checkline"><input type="checkbox" checked={outbound} onChange={(e) => setOutbound(e.target.checked)} /><span>我确认生成计划会外发（当前 stub 除外），仅对目标实例授权执行。</span></label>
          <Button variant="secondary" onClick={() => void runPlan()} disabled={planning || !outbound || !instanceId}>{planning ? "生成中…" : "生成汉化计划"}</Button>
          {planError ? <ErrorState error={planError} compact /> : null}
          {plan ? (
            <div className="plan">
              <p className="section-title">计划 {plan.planId}（changed={String(plan.changed)}）</p>
              <p className="cell-sub">预览：provider={plan.preview?.provider ?? "未提供"} · model={plan.preview?.model ?? "未提供"} · chars={plan.preview?.chars ?? "—"} · masked={plan.preview?.maskedTokens ?? "—"} · redactions={plan.preview?.redactions?.join(",") || "—"}</p>
              <p className="cell-sub mono">baseHash {plan.baseHash.slice(0, 16)}… → afterHash {plan.afterHash.slice(0, 16)}…</p>
              {!plan.changed ? <p className="field-hint">没有可写入的译文。</p> : null}
              <table className="table"><thead><tr><th>keyPath</th><th>原文</th><th>译文</th><th>标记</th></tr></thead>
                <tbody>{plan.segments.map((seg) => <tr key={seg.keyPath}><td className="mono">{seg.keyPath}</td><td>{seg.original}</td><td>{seg.translated}</td><td>{[seg.cached ? "缓存" : null, seg.sensitive ? "敏感" : null].filter(Boolean).join(" / ") || "—"}</td></tr>)}</tbody>
              </table>
              <label className="checkline"><input type="checkbox" checked={applyConfirmed} onChange={(e) => setApplyConfirmed(e.target.checked)} /><span>我已检查 diff；确认写入目标实例（后端重新授权/路径/hash 校验）。</span></label>
              <Button variant="primary" onClick={() => void apply()} disabled={applying || !plan.changed || !applyConfirmed || !challenge}>{applying ? "写入中…" : "确认写入（二次确认 + challenge）"}</Button>
              <p className="field-hint">challenge 一次性，成功后失效；不要复用旧计划或旧 challenge。</p>
              {applyError ? <ErrorState error={applyError} compact /> : null}
            </div>
          ) : null}
          </> : null}
          {applied ? <Banner tone="success">已写入：runId {applied.runId}，afterHash {applied.afterHash.slice(0, 16)}…</Banner> : null}
          {undoVisible && applied ? (
            <div className="form">
              <p className="field-hint">撤销只针对本次成功写入：runId <span className="mono">{applied.runId}</span> · beforeHash <span className="mono">{applied.beforeHash}</span> · afterHash <span className="mono">{applied.afterHash}</span>。仅同一实例/路径；单次、TTL 10 分钟；撤销成功要求 restoredHash === beforeHash。</p>
              {undoExpired ? (
                <Banner tone="warning">撤销窗口已过期（10 分钟）；不会发送撤销请求，也不会显示成功。</Banner>
              ) : (
                <>
                  <label className="checkline"><input type="checkbox" checked={rollbackConfirmed} onChange={(e) => setRollbackConfirmed(e.target.checked)} /><span>我确认用该 runId 撤销本次写入（显式 hash 核对；不撤销覆盖层/其它文件）。</span></label>
                  <Button variant="secondary" onClick={() => void rollbackApplied()} disabled={!rollbackConfirmed || rollingBack}>{rollingBack ? "撤销中…" : "撤销本次写入"}</Button>
                </>
              )}
              {rollbackError ? <ErrorState error={rollbackError} compact /> : null}
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}
