import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { ComponentRecord, ComponentsResponse, ImportedComponentInventory, InstanceDetail, Meta } from "../../api/types";
import { useAsync } from "../../app/hooks";
import { ApiError, describeApiError } from "../../api/errors";
import { Dialog } from "../../components/dialog";
import { Banner, Button, CapabilityNotice, EmptyState, ErrorState, Spinner, formatBytes } from "../../components/primitives";
import { IconRefresh } from "../../components/icons";
import { formatRelative } from "../../components/primitives";
import { useComponentFilter } from "./useComponentFilter";
import { ComponentAuditPanel } from "./ComponentAuditPanel";
import { ComponentUpdates } from "./ComponentUpdates";
import { ComponentInstallDialog, PLUGIN_CORES } from "./ComponentInstallDialog";
import { PluginSettingsPanel } from "./PluginSettingsPanel";
import { ResourceFileActions } from "../library/ResourceFileActions";

function auditTarget(core: string | undefined, meta: Meta | null) {
  if (!core || meta?.canOperateInstances !== true) return null;
  const { capabilities } = meta;
  if (PLUGIN_CORES.has(core) && capabilities.pluginAudit === true) return "plugin";
  if (core === "fabric" && capabilities.fabricAudit === true) return core;
  if ((core === "forge" || core === "neoforge") && capabilities.forgeAudit === true) return core;
  return null;
}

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
  const [install, setInstall] = useState<{ instanceId: string; lookup?: { dependency: string; revision: string } } | null>(null);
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
    setInstall(null);
    setUpgradeTarget(null);
  }, [instance.id]);
  const closeRemove = useCallback(() => {
    if (busyId) return;
    setRemoveTarget(null);
    setRemoveError(null);
  }, [busyId]);
  const capability = meta?.capabilities.components;
  const listEnabled = capability?.list === true;
  const operate = meta?.canOperateInstances !== false;
  const lifecycleEnabled = operate && capability?.lifecycle === true;
  const imported = currentImportHistory?.imported;
  const stopped = instance.state === "stopped";
  const response = state.data?.instanceId === instance.id ? state.data.response : null;
  const components = response?.components ?? [];
  const inventory = useComponentFilter(instance.id, components);
  const pendingRemoval = components.find((component) => component.removalPending);
  const settingComponent = settingsTarget?.instanceId === instance.id && capability?.settings === true
    ? components.find(component => component.id === settingsTarget.componentId && !component.removalPending) : undefined;
  const currentRemoveTarget = removeTarget?.instanceId === instance.id ? removeTarget.component : null;
  const audit = auditTarget(instance.core?.type, meta);
  const auditReady = audit && listEnabled && state.status === "success" && response && !busyId && !pendingRemoval && !upgradeTarget;
  const revision = JSON.stringify([instance.id, state.loadedAtMs, instance.state, instance.updatedAtMs,
    instance.mcVersion, instance.core?.type, instance.core?.loader, instance.core?.loaderVersion, instance.javaBinding?.runtimeId]);
  const canFind = auditReady && stopped && capability?.install === true && meta?.capabilities.marketplace === true &&
    (audit === "plugin" || (instance.core.loader ?? audit).replace(/-loader$/, "") === audit);
  const staleLookup = !!install?.lookup && (!canFind || install.lookup.revision !== revision);
  useEffect(() => {
    if (staleLookup) setInstall(null);
  }, [staleLookup]);
  const upgradeCapability = operate && capability?.upgrade === true;

  function upgradeReadiness(component: ComponentRecord): { ok: boolean; reason?: string } {
    if (!stopped) return { ok: false, reason: "请先停止实例再升级" };
    if (!upgradeCapability) return { ok: false, reason: "当前会话无法升级组件" };
    if (component.source === "local") return { ok: true };
    if (component.source === "modrinth" && (component.project?.id || component.project?.slug)) return { ok: true };
    return { ok: false, reason: "仅可升级本地组件或已关联项目的 Modrinth 组件" };
  }

  if (!listEnabled) {
    return (
      <CapabilityNotice
        title="组件列表不可用"
        detail={
          meta
            ? "当前管理器不支持查看组件。"
            : "正在检查组件管理功能。"
        }
      />
    );
  }

  async function act(component: ComponentRecord, action: ActionKind) {
    if (!stopped || busyId || !lifecycleEnabled || pendingRemoval) return;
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
      onNotify(`${label}组件 ${deployedFileNameOf(result.component)}`);
      reload();
    } catch (caught) {
      if (epoch === actionEpoch.current && instanceIdRef.current === instanceIdAtStart) setError(caught);
    } finally {
      if (epoch === actionEpoch.current && instanceIdRef.current === instanceIdAtStart) setBusyId(null);
    }
  }

  async function submitRemoval() {
    if (!operate || !stopped || busyId || !currentRemoveTarget?.removalRevision) return;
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
    <div className="components instance-components">
      <h2 className="section-title">{audit ? "已登记组件" : "已安装组件"}{response ? ` · ${components.length}` : ""}</h2>
      <div className="components__toolbar">
        <span className="section-hint">
          {!operate ? "当前会话仅可查看组件。" : !stopped ? "停服后可安装或更改组件。" : "组件变更将在下次开服时生效。"}
        </span>
        <div className="table-actions">
          <Button
            variant="primary"
            onClick={() => setInstall({ instanceId: instance.id })}
            disabled={!operate || capability?.install !== true || Boolean(pendingRemoval)}
            disabledReason={pendingRemoval ? "请先完成待处理的组件移除" : !operate ? "没有操作权限" : "当前管理器不支持安装组件"}
          >
            安装组件
          </Button>
          <Button variant="ghost" onClick={() => { reload(); reloadImported(); }} title="重新读取组件列表">
            <IconRefresh size={14} /> 刷新
          </Button>
        </div>
      </div>

      {meta?.canOperateInstances === true && meta.capabilities.componentUpdates === true &&
        state.status === "success" && components.length > 0 && !busyId && !pendingRemoval &&
        !install && !currentRemoveTarget && !upgradeTarget && !settingComponent &&
        <ComponentUpdates key={JSON.stringify([revision, instance.core?.type, upgradeCapability])}
          api={api} instance={instance} meta={meta} components={components}
          onInstalled={message => { setRollbackNotice(null); onNotify(message); reload(); }} />}
      {/* Discard the snapshot and abort pending reads when the installation changes or the list is refreshed. */}
      {audit && auditReady && (!install || install.lookup) &&
        <ComponentAuditPanel java={instance} mac={meta?.capabilities.macComponentAudit === true} review={inventory.review} key={revision} target={audit} api={api} instanceId={instance.id}
          onFind={canFind ? dependency => setInstall({ instanceId: instance.id, lookup: { dependency, revision } }) : undefined} />}
      {state.status === "loading" && !response ? <Spinner label="正在读取组件" /> : null}
      {state.status === "error" ? <ErrorState error={state.error} onRetry={reload} /> : null}
      {error ? <ErrorState error={error} compact /> : null}
      {rollbackNotice && rollbackNotice.instanceId === instance.id ? (
        <Banner tone="info">
          已回滚到版本 <strong>{rollbackNotice.artifactVersion ?? "未知（不从文件名推断）"}</strong>，文件名保持 <strong>{rollbackNotice.deployedFileName}</strong>。
          请以版本记录为准，文件名可能含有旧版本号。
        </Banner>
      ) : null}

      {pendingRemoval ? <Banner tone="warning">组件 {deployedFileNameOf(pendingRemoval)} 的移除尚未完成，请继续移除。</Banner> : null}
      {state.status === "success" && response && components.length === 0 ? (
        <EmptyState
          title={audit ? "暂无登记的组件" : "尚未安装组件"}
          description={instance.core?.type === "vanilla" ? "原版核心不支持模组或插件。" : operate ? "选择「安装组件」查找兼容版本，或使用可信的本地文件。" : undefined}
        />
      ) : null}

      {inventory.controls}
      {inventory.visible.length > 0 ? (
        <div className="table-wrap">
          <table className="table component-list">
            <caption className="sr-only">实例组件</caption>
            <thead>
              <tr>
                <th scope="col">组件</th>
                <th scope="col">状态</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {inventory.visible.map((component) => (
                <tr key={component.id}>
                  <td>
                    <span className="cell-strong">{deployedFileNameOf(component)}</span>
                    <span className="cell-sub">当前版本 {artifactVersionOf(component) ?? "未知"}</span>
                    <span className="cell-sub">
                      {(component.kind ?? component.type) === "plugin" ? "插件" : (component.kind ?? component.type) === "mod" ? "模组" : "组件"}
                      {" · "}{component.source === "local" ? "本地文件" : component.source === "modrinth" ? "Modrinth" : component.source ?? "未知来源"}
                      {" · "}{formatRelative(component.installedAtMs)}
                    </span>
                    <details className="component-file-info"><summary>文件信息</summary>
                      <div>组件编号 <code>{component.id}</code></div>
                      {component.sha256 && <div>SHA-256 <code>{component.sha256}</code></div>}
                    </details>
                  </td>
                  <td>{component.removalPending ? "待完成移除" : component.enabled === false ? "已禁用" : "已启用"}</td>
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
                            ? "当前会话无法更改组件"
                            : !stopped
                              ? "停服后可更改组件"
                              : undefined
                        }
                        onClick={() => void act(component, component.enabled === false ? "enable" : "disable")}
                      >
                        {component.enabled === false ? "启用" : "禁用"}
                      </Button>
                      <Button
                        variant="ghost"
                        disabled={!stopped || !lifecycleEnabled || Boolean(busyId || pendingRemoval)}
                        disabledReason={!stopped ? "请先停服" : !lifecycleEnabled ? "当前会话无法回滚组件" : undefined}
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
                          disabled={!operate || !stopped || Boolean(busyId) || Boolean(pendingRemoval && pendingRemoval.id !== component.id)}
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
          组件文件已更新，下次启动时生效。
        </p>
      ) : null}
      {error ? <p className="inline-note">{describeApiError(error).hint ?? describeApiError(error).detail}</p> : null}
      {importedState.status === "error" ? <ErrorState error={importedState.error} compact onRetry={reloadImported} /> : null}
      {imported?.status === "unavailable" && <Banner tone="warning">导入清单不可安全读取，已隐藏文件列表。</Banner>}
      {imported?.status === "manifest-only" && imported.entries.length > 0 && (
        <details className="instance-fold component-imports">
          <summary>导入时的模组 · {imported.entries.length}<span>只读</span></summary>
          <p className="field-hint">仅显示导入时的文件记录，当前文件和启用状态可能已变化。</p>
          {imported.archiveSha256 && <p className="field-hint">导入包 SHA-256 <code>{imported.archiveSha256}</code></p>}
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
        </details>
      )}
      <Dialog
        open={currentRemoveTarget !== null}
        title="移除组件"
        description="部署文件将从当前实例移除，备份和版本历史会保留。"
        onClose={closeRemove}
        destructive
        footer={<>
          <Button variant="secondary" data-cancel="true" disabled={Boolean(busyId)} onClick={closeRemove}>取消</Button>
          <Button variant="danger" disabled={!operate || !stopped || Boolean(busyId)} onClick={() => void submitRemoval()}>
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
        open={install?.instanceId === instance.id && !staleLookup}
        initialDependency={install?.lookup?.dependency}
        onSubmitting={install?.lookup ? () => setInstall({ instanceId: instance.id }) : undefined}
        api={api}
        meta={meta}
        instance={instance}
        onClose={() => setInstall(null)}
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
