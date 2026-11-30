import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { ComponentRecord, ComponentsResponse, ImportedComponentInventory, InstanceDetail, Meta } from "../../api/types";
import { useAsync } from "../../app/hooks";
import { ApiError, describeApiError } from "../../api/errors";
import { Dialog } from "../../components/dialog";
import { Banner, Button, CapabilityNotice, EmptyState, ErrorState, Spinner, formatBytes } from "../../components/primitives";
import { IconRefresh } from "../../components/icons";
import { formatRelative } from "../../components/primitives";
import { ComponentInstallDialog } from "./ComponentInstallDialog";
import { PluginSettingsPanel } from "./PluginSettingsPanel";
import { ResourceFileActions } from "../library/ResourceFileActions";

type ActionKind = "enable" | "disable" | "rollback";
type RollbackNotice = { instanceId: string; componentId: string; artifactVersion: string | null; deployedFileName: string };

function artifactVersionOf(component: ComponentRecord): string | null {
  return component.artifactVersion ?? component.version ?? null;
}
function deployedFileNameOf(component: ComponentRecord): string {
  return component.deployedFileName ?? component.file ?? component.fileName ?? component.name ?? component.id;
}

export function ComponentsPanel({
  api,
  meta,
  instance,
  onNotify,
}: {
  api: ApiClient;
  meta: Meta | null;
  instance: InstanceDetail;
  onNotify: (message: string) => void;
}) {
  const [state, reload] = useAsync<{ instanceId: string; response: ComponentsResponse }>(async () => {
    const instanceId = instance.id;
    return { instanceId, response: await api.listComponents(instanceId) };
  }, [api, instance.id, instance.state]);
  const [importedState, reloadImported] = useAsync<{ instanceId: string; imported: ImportedComponentInventory | null }>(async () => {
    const instanceId = instance.id;
    try {
      const { imported } = await api.getImportedComponentInventory(instanceId);
      return { instanceId, imported };
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 404) return { instanceId, imported: null };
      throw caught;
    }
  }, [api, instance.id]);
  const currentImportHistory = importedState.data?.instanceId === instance.id ? importedState.data : null;
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [rollbackNotice, setRollbackNotice] = useState<RollbackNotice | null>(null);
  const [installOpen, setInstallOpen] = useState(false);
  const [upgradeTarget, setUpgradeTarget] = useState<ComponentRecord | null>(null);
  const [settingsTarget, setSettingsTarget] = useState<{ instanceId: string; componentId: string } | null>(null);
  const [removeTarget, setRemoveTarget] = useState<{ instanceId: string; component: ComponentRecord } | null>(null);
  const [removeError, setRemoveError] = useState<unknown>(null);
  const actionEpoch = useRef(0);
  const instanceIdRef = useRef(instance.id);

  useEffect(() => {
    instanceIdRef.current = instance.id;
    actionEpoch.current += 1;
    setRollbackNotice(null);
    setBusyId(null);
    setError(null);
    setRemoveTarget(null);
    setRemoveError(null);
    setSettingsTarget(null);
  }, [instance.id]);
  const closeRemove = useCallback(() => {
    if (busyId) return;
    setRemoveTarget(null);
    setRemoveError(null);
  }, [busyId]);
  const capability = meta?.capabilities.components;
  const listEnabled = capability?.list === true;
  const lifecycleEnabled = capability?.lifecycle === true;
  const stopped = instance.state === "stopped";
  const response = state.data?.instanceId === instance.id ? state.data.response : null;
  const components = response?.components ?? [];
  const pendingRemoval = components.find((component) => component.removalPending);
  const settingComponent = settingsTarget?.instanceId === instance.id && capability?.settings === true
    ? components.find(component => component.id === settingsTarget.componentId && !component.removalPending) : undefined;
  const currentRemoveTarget = removeTarget?.instanceId === instance.id ? removeTarget.component : null;
  const upgradeCapability = capability?.upgrade === true;

  function upgradeReadiness(component: ComponentRecord): { ok: boolean; reason?: string } {
    if (!stopped) return { ok: false, reason: "升级要求实例 stopped" };
    if (!upgradeCapability) return { ok: false, reason: "后端能力矩阵 components.upgrade=false" };
    if (component.source === "local") return { ok: true };
    if (component.source === "modrinth" && (component.project?.id || component.project?.slug)) return { ok: true };
    return { ok: false, reason: "仅支持 local 或带 project id 的 Modrinth 组件升级" };
  }

  if (!listEnabled) {
    return (
      <CapabilityNotice
        title="组件列表不可用"
        detail={
          meta
            ? `后端能力矩阵 components.list=${String(capability?.list)}。未声明的能力不会显示可用列表。`
            : "能力矩阵尚未加载。"
        }
      />
    );
  }

  async function act(component: ComponentRecord, action: ActionKind) {
    if (busyId) return;
    const epoch = ++actionEpoch.current;
    const instanceIdAtStart = instance.id;
    const componentIdAtStart = component.id;
    setRollbackNotice(null);
    setBusyId(componentIdAtStart);
    setError(null);
    try {
      const result = await api.componentAction(instanceIdAtStart, componentIdAtStart, action);
      // A late response from another instance/action must never paint this component's notice.
      if (epoch !== actionEpoch.current || instanceIdRef.current !== instanceIdAtStart) return;
      const label = action === "enable" ? "已启用" : action === "disable" ? "已禁用" : "已回滚";
      if (action === "rollback") {
        setRollbackNotice({
          instanceId: instanceIdAtStart,
          componentId: componentIdAtStart,
          artifactVersion: artifactVersionOf(result.component),
          deployedFileName: deployedFileNameOf(result.component),
        });
      }
      onNotify(`${label}组件 ${deployedFileNameOf(result.component)}（变更由后端真实记录）`);
      reload();
    } catch (caught) {
      if (epoch === actionEpoch.current && instanceIdRef.current === instanceIdAtStart) setError(caught);
    } finally {
      if (epoch === actionEpoch.current && instanceIdRef.current === instanceIdAtStart) setBusyId(null);
    }
  }

  async function submitRemoval() {
    if (!stopped || busyId || !currentRemoveTarget?.removalRevision) return;
    const target = currentRemoveTarget;
    const instanceId = instance.id;
    const epoch = ++actionEpoch.current;
    const isCurrent = () => epoch === actionEpoch.current && instanceIdRef.current === instanceId;
    setBusyId(target.id);
    setRemoveError(null);
    try {
      await api.removeComponent(instanceId, target.id, currentRemoveTarget.removalRevision);
      if (!isCurrent()) return;
      setRemoveTarget(null);
      setRollbackNotice(null);
      onNotify(`已移除组件 ${deployedFileNameOf(target)}，已保留备份和版本历史`);
      reload();
    } catch (caught) {
      if (!isCurrent()) return;
      setRemoveError(caught);
      reload();
    } finally {
      if (isCurrent()) setBusyId(null);
    }
  }

  return (
    <div className="components">
      <div className="components__toolbar">
        <span className="section-hint">
          组件变更要求实例已停止。回滚会恢复 artifact 版本并保留部署文件名。
        </span>
        <div className="table-actions">
          <Button
            variant="primary"
            onClick={() => setInstallOpen(true)}
            disabled={capability?.install !== true || Boolean(pendingRemoval)}
            disabledReason={pendingRemoval ? "请先完成待处理的组件移除" : meta ? "后端能力矩阵 components.install=false" : "能力矩阵未加载"}
          >
            安装组件
          </Button>
          <Button variant="ghost" onClick={reload} title="重新读取组件列表">
            <IconRefresh size={14} /> 刷新
          </Button>
        </div>
      </div>

      {state.status === "loading" && !response ? <Spinner label="正在读取组件" /> : null}
      {state.status === "error" ? <ErrorState error={state.error} onRetry={reload} /> : null}
      {error ? <ErrorState error={error} compact /> : null}
      {rollbackNotice && rollbackNotice.instanceId === instance.id ? (
        <Banner tone="info">
          已回滚：artifact 版本 <strong>{rollbackNotice.artifactVersion ?? "未知（不从文件名推断）"}</strong>；部署文件名保持 <strong>{rollbackNotice.deployedFileName}</strong>。
          这是后端保留当前部署文件的预期结果（artifact 版本与部署文件名可不同）；文件名本身不代表 artifact 版本。
        </Banner>
      ) : null}

      {pendingRemoval ? <Banner tone="warning">组件 {deployedFileNameOf(pendingRemoval)} 的移除尚未完成，请继续移除。</Banner> : null}
      {state.status === "success" && response && components.length === 0 ? (
        <EmptyState
          title="尚未安装组件"
          description="可从目录搜索或使用导入收件箱安装组件。"
        />
      ) : null}

      {components.length > 0 ? (
        <div className="table-wrap">
          <table className="table">
            <caption className="sr-only">实例组件</caption>
            <thead>
              <tr>
                <th scope="col">组件</th>
                <th scope="col">类型</th>
                <th scope="col">artifact 版本</th>
                <th scope="col">来源</th>
                <th scope="col">SHA-256</th>
                <th scope="col">状态</th>
                <th scope="col">安装时间</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {components.map((component) => (
                <tr key={component.id}>
                  <td>
                    <span className="cell-strong">{deployedFileNameOf(component)}</span>
                    <span className="cell-sub">部署文件 · artifact {artifactVersionOf(component) ?? "—"}</span>
                    <span className="cell-sub mono">{component.id}</span>
                  </td>
                  <td>{component.type ?? "—"}</td>
                  <td>{artifactVersionOf(component) ?? "—"}</td>
                  <td>{component.source ?? "—"}</td>
                  <td className="mono" title={component.sha256 ?? undefined}>
                    {component.sha256 ? `${component.sha256.slice(0, 12)}…` : "—"}
                  </td>
                  <td>{component.removalPending ? "待完成移除" : component.enabled === false ? "已禁用" : "已启用"}</td>
                  <td>{formatRelative(component.installedAtMs)}</td>
                  <td>
                    <div className="table-actions">
                      {meta?.canInspectDownloadResources ? <ResourceFileActions key={`${instance.id}:${component.id}`}
                        api={api} resource={{ kind: "component", instanceId: instance.id, id: component.id }} onRemoved={reload} /> : null}
                      {capability?.settings === true && (component.kind ?? component.type) === "plugin" && !component.removalPending ? (
                        <Button variant="ghost" onClick={() => setSettingsTarget({ instanceId: instance.id, componentId: component.id })}>插件设置</Button>
                      ) : null}
                      <Button
                        variant="ghost"
                        disabled={!stopped || !lifecycleEnabled || Boolean(busyId || pendingRemoval)}
                        disabledReason={
                          !lifecycleEnabled
                            ? "后端能力矩阵 components.lifecycle=false"
                            : !stopped
                              ? "实例不是 stopped，组件变更会被后端拒绝"
                              : undefined
                        }
                        onClick={() => void act(component, component.enabled === false ? "enable" : "disable")}
                      >
                        {component.enabled === false ? "启用" : "禁用"}
                      </Button>
                      <Button
                        variant="ghost"
                        disabled={!stopped || !lifecycleEnabled || Boolean(busyId || pendingRemoval)}
                        disabledReason={!stopped ? "实例不是 stopped" : !lifecycleEnabled ? "能力未声明" : undefined}
                        onClick={() => void act(component, "rollback")}
                      >
                        回滚
                      </Button>
                      {(() => {
                        const readiness = upgradeReadiness(component);
                        return (
                          <Button
                            variant="ghost"
                            disabled={!readiness.ok || Boolean(busyId || pendingRemoval)}
                            disabledReason={readiness.reason}
                            onClick={() => {
                              setRollbackNotice(null);
                              setUpgradeTarget(component);
                            }}
                          >
                            升级…
                          </Button>
                        );
                      })()}
                      {capability?.remove === true && component.removalRevision ? (
                        <Button
                          variant="ghost"
                          disabled={!stopped || Boolean(busyId) || Boolean(pendingRemoval && pendingRemoval.id !== component.id)}
                          disabledReason={!stopped ? "请先停止实例" : undefined}
                          onClick={() => setRemoveTarget({ instanceId: instance.id, component })}
                        >
                          {component.removalPending ? "继续移除…" : "移除…"}
                        </Button>
                      ) : null}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {response?.restartRequired ? (
        <p className="inline-note" role="status">
          后端标记 restartRequired=true：组件文件已变更，需要重启实例生效。
        </p>
      ) : null}
      {error ? <p className="inline-note">{describeApiError(error).hint ?? describeApiError(error).detail}</p> : null}
      <section className="ai-pane" aria-label="导入的 Mod 只读历史">
        <div className="components__toolbar">
          <h2 className="section-title">导入的 Mod（只读历史）</h2>
          <Button variant="ghost" onClick={reloadImported}>刷新导入清单</Button>
        </div>
        <p className="field-hint">
          来自实例 `.mc-import.json` 的只读历史清单；仅表示导入时记录，不声明文件当前存在、启用或可用。
          这里没有组件 ID 或任何 enable/disable/rollback/upgrade 操作；不会写入 component index。
        </p>
        {importedState.status === "loading" ? <Spinner label="读取导入历史" /> : null}
        {importedState.status === "error" ? <ErrorState error={importedState.error} compact onRetry={reloadImported} /> : null}
        {importedState.status === "success" && currentImportHistory?.imported === null ? (
          <p className="section-hint">当前后端未提供导入清单接口；已管理的组件列表不受影响。</p>
        ) : null}
        {importedState.status === "success" && currentImportHistory?.imported ? (() => {
          const imported = currentImportHistory.imported;
          if (imported.status === "absent") return <p className="section-hint">没有导入清单（未发现 `.mc-import.json`）。</p>;
          if (imported.status === "unavailable") return <Banner tone="warning">导入清单不可安全读取；未显示任何文件，也不会尝试读取 JAR/包原文。</Banner>;
          return (
            <>
              <Banner tone="info">仅历史清单（manifest-only）：readOnly={String(imported.readOnly)}、managed={String(imported.managed)}；不是当前可用组件状态。</Banner>
              {imported.archiveSha256 ? <p className="field-hint">archive sha256：<span className="mono">{imported.archiveSha256.slice(0, 20)}…</span></p> : null}
              {imported.entries.length === 0 ? <p className="section-hint">清单中没有可展示的 `mods/*.jar` 记录。</p> : (
                <div className="table-wrap">
                  <table className="table"><thead><tr><th scope="col">相对路径</th><th scope="col">大小</th><th scope="col">SHA-256</th><th scope="col">类型</th>{meta?.canInspectDownloadResources ? <th scope="col">文件</th> : null}</tr></thead>
                    <tbody>{imported.entries.map((entry) => (
                      <tr key={entry.path}><td className="mono">{entry.path}</td><td>{formatBytes(entry.size)}</td><td className="mono" title={entry.sha256}>{entry.sha256.slice(0, 12)}…</td><td>{entry.kind} · 只读历史</td>
                        {meta?.canInspectDownloadResources ? <td><ResourceFileActions api={api}
                          resource={{ kind: "imported-mod", id: entry.path.slice("mods/".length), instanceId: instance.id }} /></td> : null}
                      </tr>
                    ))}</tbody>
                  </table>
                </div>
              )}
            </>
          );
        })() : null}
      </section>
      <Dialog
        open={currentRemoveTarget !== null}
        title="移除组件"
        description="部署文件将从当前实例移除，备份和版本历史会保留。"
        onClose={closeRemove}
        destructive
        footer={<>
          <Button variant="secondary" data-cancel="true" disabled={Boolean(busyId)} onClick={closeRemove}>取消</Button>
          <Button variant="danger" disabled={!stopped || Boolean(busyId)} onClick={() => void submitRemoval()}>
            {busyId ? "移除中…" : "确认移除"}
          </Button>
        </>}
      >
        {currentRemoveTarget ? <p>从 <strong>{instance.name}</strong> 移除 <strong>{deployedFileNameOf(currentRemoveTarget)}</strong>？</p> : null}
        {!stopped ? <Banner tone="warning">请先停止实例。</Banner> : null}
        {removeError ? <ErrorState error={removeError} compact /> : null}
      </Dialog>
      <ComponentInstallDialog
        open={upgradeTarget !== null}
        mode="upgrade"
        component={upgradeTarget}
        api={api}
        meta={meta}
        instance={instance}
        onClose={() => setUpgradeTarget(null)}
        onInstalled={(message) => {
          setUpgradeTarget(null);
          setRollbackNotice(null);
          onNotify(message);
          reload();
        }}
      />
      <ComponentInstallDialog
        open={installOpen}
        api={api}
        meta={meta}
        instance={instance}
        onClose={() => setInstallOpen(false)}
        onInstalled={(message) => {
          onNotify(message);
          reload();
        }}
      />
      {settingComponent ? <PluginSettingsPanel api={api} instanceId={instance.id} componentId={settingComponent.id}
        instanceState={instance.state} componentName={deployedFileNameOf(settingComponent)} onClose={() => setSettingsTarget(null)} /> : null}
    </div>
  );
}
