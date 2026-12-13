// R10 Java 绑定切换向导：真实读取 runtimes/java-binding，显式确认后 PUT；只影响下一次启动。
import { useCallback, useEffect, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { JavaBindingResponse, PreflightResponse, RuntimeRecord } from "../../api/types";
import { useAsync } from "../../app/hooks";
import { Dialog } from "../../components/dialog";
import { Banner, Button, ErrorState, Spinner } from "../../components/primitives";
import { IconCheck } from "../../components/icons";
import { javaRebindMessage } from "../library/javaRebind";
import { routeToHash } from "../../app/router";
import { JavaProvisionPanel } from "./JavaProvisionPanel";

export function BindingDialog({
  open,
  api,
  instanceId,
  warning,
  onClose,
  onSaved,
}: {
  open: boolean;
  api: ApiClient;
  instanceId: string;
  warning?: { id: string; message: string };
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [state, reload] = useAsync<JavaBindingResponse | null>(
    () => (open ? api.getJavaBinding(instanceId) : Promise.resolve(null)),
    [open, instanceId],
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [provisioned, setProvisioned] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [preflight, setPreflight] = useState<PreflightResponse | null>(null);
  const [preflighting, setPreflighting] = useState(false);

  useEffect(() => {
    if (!open) {
      setProvisioned(false);
      setSelectedId(null);
      setError(null);
      setPreflight(null);
      setSaving(false);
      setPreflighting(false);
    }
  }, [open]);

  const binding = state.data;
  const current = binding?.javaBinding ?? null;
  const candidates = binding?.compatibleRuntimes ?? [];
  const runtimes = candidates.filter(item => !javaRebindMessage(item));
  const rebind = javaRebindMessage(current) ??
    javaRebindMessage(candidates.find(item => item.id === current?.runtimeId)) ??
    (warning && warning.id === current?.runtimeId ? warning.message : null);
  const selected = runtimes.find((item) => item.id === selectedId) ?? null;
  const changed = selected !== null && current?.runtimeId !== selected.id;
  const onProvisioned = useCallback(() => {
    setProvisioned(true);
    setSelectedId(null);
    setPreflight(null);
    reload();
    onSaved("已绑定官方 Java，将在实例下次启动时生效。");
  }, [onSaved, reload]);

  async function save() {
    if (!selected || saving) return;
    setSaving(true);
    setError(null);
    try {
      await api.putJavaBinding(instanceId, selected.id);
      onSaved("已更新 Java 绑定；该变更只影响下一次启动。");
      onClose();
    } catch (caught) {
      setError(caught);
    } finally {
      setSaving(false);
    }
  }

  async function runPreflight() {
    setPreflighting(true);
    try {
      setPreflight(await api.preflight(instanceId));
    } catch (caught) {
      setError(caught);
    } finally {
      setPreflighting(false);
    }
  }

  return (
    <Dialog
      open={open}
      title="更改 Java 绑定"
      description="更改只对这个实例的下次启动生效，不影响系统 Java 或其他实例。"
      onClose={onClose}
      footer={provisioned && !changed ? <Button variant="primary" onClick={onClose}>完成</Button> :
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button variant="primary" onClick={() => void save()} disabled={!changed || saving || !selected}>
            {saving ? "保存中…" : "保存绑定"}
          </Button>
        </>
      }
    >
      {state.status === "loading" ? <Spinner label="正在读取 Java 绑定" /> : null}
      {state.status === "error" ? <ErrorState error={state.error} onRetry={reload} /> : null}
      {binding ? (
        <div className="form">
          <div className="binding-summary">
            <div>
              <p className="field__label">下次启动</p>
              <p className="mono">
                {current ? `${current.vendor} ${current.version} (${current.arch})` : "尚未绑定"}
              </p>
            </div>
            <div>
              <p className="field__label">运行中实际</p>
              <p className="mono">
                {binding.javaBindingRunning
                  ? `${binding.javaBindingRunning.vendor} ${binding.javaBindingRunning.version}`
                  : "未运行"}
              </p>
            </div>
          </div>

          {rebind && <Banner tone="warning"><strong>下次启动前需重新绑定</strong><p>{rebind}</p></Banner>}
          <JavaProvisionPanel key={instanceId} api={api} instanceId={instanceId} onApplied={onProvisioned} disabled={saving} />

          {runtimes.length === 0 ? (
            <p className="section-hint">
              暂无可选的 Java。可在上方查找官方版本，或到
              <a href={routeToHash({ kind: "library", section: "runtimes" })}>Java 运行时</a>管理已有的 JDK。
            </p>
          ) : (
            <fieldset className="fieldset">
              <legend className="fieldset__legend">选择运行时（仅兼容项）</legend>
              <ul className="runtime-options">
                {runtimes.map((runtime) => (
                  <li key={runtime.id}>
                    <label className="runtime-option">
                      <input
                        type="radio"
                        name="runtime"
                        value={runtime.id}
                        checked={selectedId === runtime.id}
                        onChange={() => setSelectedId(runtime.id)}
                      />
                      <span className="runtime-option__main">
                        <span className="cell-strong">
                          {runtime.vendor} {runtime.version}
                        </span>
                        <span className="cell-sub mono">{runtime.absPath}</span>
                      </span>
                      <span className="runtime-option__meta">
                        {runtime.arch} · {runtime.verifiedAtMs != null || runtime.verified ? "已校验" : "未校验"} · 引用 {runtime.refCount ?? 0}
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            </fieldset>
          )}

          {changed ? (
            <Banner tone="info">
              已选择 {selected?.vendor} {selected?.version}。保存后不会影响运行中的实例；下一次启动时生效。
            </Banner>
          ) : null}

          <div className="binding-preflight">
            <Button variant="secondary" onClick={() => void runPreflight()} disabled={preflighting}>
              {preflighting ? "预检中…" : "运行启动预检"}
            </Button>
            {preflight ? (
              <ul className="preflight-list">
                {preflight.checks.map((check) => (
                  <li key={check.name} className={check.ok ? "preflight-list__ok" : "preflight-list__bad"}>
                    <IconCheck size={12} /> {check.name}：{check.ok ? "通过" : "未通过"}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>

          {error ? <ErrorState error={error} compact /> : null}
        </div>
      ) : null}
    </Dialog>
  );
}

export type { RuntimeRecord };
