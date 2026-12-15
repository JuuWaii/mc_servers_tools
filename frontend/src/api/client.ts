// 类型化 API 客户端（M1 已实现范围 + 未实现范围如实报错）。
// 设计约束：
//  - 不在 JS 里保存/读取 token（令牌由桌面壳 WKUserScript 或 Vite 联调代理在请求层注入）；
//  - 不使用 localStorage/sessionStorage 存凭证；
//  - 所有实例相关请求路径都带显式 instanceId（R11），不依赖「当前选中实例」；
//  - 只有 GET 自动重试（幂等），写操作不自动重试，避免重复创建/重复执行。
import type { IssuedPackShare, PackShare } from "./pack-share-admin";
import type { Invitation, IssuedInvitation, WatchDuration } from "./watch";
import { ConsoleClient } from "./console-client";
import { readSourceResult, sourceIds, type DownloadSource, type SourceResult } from "./source-checks";
import { bindClientPack, checkedVersions } from "./client-pack";
import { ApiError, apiErrorFromResponse } from "./errors";
import type { AiProviderChange, AiProviderStatus } from "./ai-settings";
import type { DailyLimit, PackCache, Parallelism, PartialList, ResumePlan, SavedTransferList, TransferList } from "../features/transfers/types";
import type { PlayerActionInput, PlayerRoster } from "../features/players/player-types";
import type { PluginSettingChange, PluginSettingsView } from "../features/components/plugin-settings-types";
import type { MarketplaceInstallLookup, MarketplacePackImportRequest, MarketplacePackLoader, MarketplacePackPlan, MarketplaceSearch, MarketplaceSearchResponse } from "../features/marketplace/types";
import type { JavaProvisionPlan } from "./java-provision";
import type { InstanceTask, InstanceTaskPage, InstanceTaskState } from "./instance-tasks";
import { pluginTranslationPath, type PluginTranslationRequest, type PluginTranslationSnapshot, type PluginTranslationTarget } from "./plugin-settings-translation";
import { downloadResourcePath, type DownloadResource, type DownloadResourceRef, type ResourceAnnotation } from "./download-resources";
import type {
  CustomSource, CustomSourceConfiguration, CustomSourceEntry, CustomSourceInstall, CustomSourcePlan,
  CustomSourceSearch, CustomSourceSelection, CustomSources, CustomSourceTarget,
} from "./custom-sources";
import type {
  InstanceDetail,
  JoinStatus,
  InstanceResponse,
  RuntimeListResponse,
  RuntimeReferences,
  RuntimeSwitchRequest,
  RuntimeSwitchResult,
  RuntimeRecord,
  RuntimeDeletePreview,
  RuntimeInstallInput,
  JavaBindingResponse,
  PreflightResponse,
  ComponentsResponse,
  FabricAudit,
  ForgeAudit,
  PluginAudit,
  ImportedComponentInventory,
  ImportInboxResponse,
  ImportInspectResponse,
  ImportCommitRequest,
  ImportCommitResponse,
  ComponentRecord,
  ComponentUpdate,
  ComponentRemovalResponse,
  FileListResponse,
  ConfigDocument,
  ServerPropertiesDocument,
  ServerPropertiesPatch,
  AiOverlayResponse,
  AiOverlayItem,
  AiPlanRequest,
  AiPlanResponse,
  AiApplyResponse,
  AiTextApplyResponse,
  AiRollbackResponse,
  AiConfirmResponse,
  SourceSearchResponse,
  DownloadSourceList,
  InstanceDownloads,
  ComponentPlan,
  ComponentInstallOperation,
  OperationRecord,
  MigrationRecord,
  MigrationPublicationStatus,
  CorePlan,
  FabricServerPlan,
  CoreLibrarySelection,
  CoreLibraryPlan,
  CoreLibraryEntry,
  JavaLibraryOptions,
  JavaLibraryPlan,
  LibraryJavaArchitecture,
  CoreInfo,
  CoreSource,
  StartupEligibility,
  InstanceMemory,
  InstanceMemorySetting,
  DeleteInstanceResult,
  ScheduleRecord,
  WorldRecord,
  BackupRecord,
  BackupHistoryQuery,
  ScheduledCleanupInput,
  ScheduledCleanupReview,
  ScheduledCleanupResult,
  RestoreReview,
  BackupVerifyResult,
  LogsPage,
  ActionRequest,
  MaintenanceRequest,
  MaintenanceSnapshot,
  ActionResponse,
  OperationLike,
} from "./types";

export type { ApiClientOptions } from "./console-client";

export class ApiClient extends ConsoleClient {
  // Keep discovery separate from regular exports. Only the confirmation
  // action may disclose the SHA-512 values of the reviewed local inventory.
  discoverClientMods(id: string, signal: AbortSignal, input: { action: "preview" } |
    { action: "lookup"; snapshot: string; consent: true }): Promise<unknown> {
    if (input.action !== "preview" && (input.action !== "lookup" || input.consent !== true ||
      typeof input.snapshot !== "string" || !/^[0-9a-f]{64}$/.test(input.snapshot))) {
      throw new Error("请在本机重新扫描。");
    }
    const body = input.action === "preview" ? { action: "preview" } :
      { action: "lookup", snapshot: input.snapshot, consent: true };
    return this.request(`/instances/${encodeURIComponent(id)}/client-pack/discover`, {
      method: "POST", signal, cache: "no-store", redirect: "error", mode: "same-origin",
      credentials: "omit", body: JSON.stringify(body),
    });
  }

  listPackShares(instanceId: string, signal: AbortSignal): Promise<{ items: PackShare[] }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/pack-shares`, {
      method: "GET", signal, cache: "no-store", redirect: "error", mode: "same-origin",
    });
  }

  async createPackShare(instanceId: string, versionId: string, signal: AbortSignal,
    references?: readonly string[]): Promise<IssuedPackShare> {
    if (typeof versionId !== "string" || !/^[a-f0-9]{64}$/.test(versionId)) throw new Error("请重新核对客户端清单。");
    const versions = references === undefined ? undefined : checkedVersions(references);
    const path = `/instances/${encodeURIComponent(instanceId)}/pack-shares`;
    return this.request(versions ? path + "/reference" : path, {
      method: "POST", signal, cache: "no-store", redirect: "error", mode: "same-origin",
      body: JSON.stringify({ versionId, confirm: true, versions }),
    });
  }

  async revokePackShare(instanceId: string, id: string, signal: AbortSignal): Promise<{ revoked: true }> {
    if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("请刷新分享列表。");
    return this.request(`/instances/${encodeURIComponent(instanceId)}/pack-shares/${id}`, {
      method: "DELETE", signal, cache: "no-store", redirect: "error", mode: "same-origin",
    });
  }

  listWatchInvitations(signal: AbortSignal): Promise<{ items: Invitation[] }> {
    return this.request("/watch/invitations", { method: "GET", cache: "no-store", redirect: "error", signal });
  }

  createWatchInvitation(instanceIds: string[], durationMinutes: WatchDuration): Promise<IssuedInvitation> {
    return this.request("/watch/invitations", { method: "POST", cache: "no-store", redirect: "error",
      body: JSON.stringify({ instanceIds, durationMinutes }) });
  }

  revokeWatchInvitation(id: string): Promise<{ revoked: true }> {
    return this.request("/watch/invitations/" + encodeURIComponent(id), {
      method: "DELETE", cache: "no-store", redirect: "error",
    });
  }

  /** R11：路径显式携带 instanceId。 */
  async getInstance(instanceId: string, signal?: AbortSignal): Promise<InstanceResponse> {
    const path = `/instances/${encodeURIComponent(instanceId)}`;
    const result = await this.request<InstanceResponse>(path, { method: "GET", signal }, true);
    if (result.instance?.id === instanceId) {
      const send = (suffix: "" | "/download" | "/kit", signal: AbortSignal, version?: string) =>
        this.fetchImpl(this.baseUrl + path + "/client-pack" + suffix, {
          method: "GET", cache: "no-store", redirect: "error", signal,
          headers: { ...this.authHeadersInternal(), ...(version ? { "If-Match": '"' + version + '"' } : {}) },
        });
      bindClientPack(result.instance,
        (download, signal, version) => send(download ? "/download" : "", signal, version),
        (signal, version) => send("/kit", signal, version),
        (action, versions, signal, version) => {
          const suffix = action === "plan" ? "" : action === "kit" ? "/kit" : "/download";
          return this.fetchImpl(this.baseUrl + path + "/client-pack/reference" + suffix, {
            method: "POST", cache: "no-store", redirect: "error", signal, body: JSON.stringify({ versions }),
            headers: { ...this.authHeadersInternal(), "Content-Type": "application/json",
              ...(version ? { "If-Match": '"' + version + '"' } : {}) },
          });
        });
    }
    return result;
  }

  renameInstance(id: string, name: string, etag: string): Promise<InstanceResponse> {
    return this.request<InstanceResponse>(`/instances/${encodeURIComponent(id)}`, {
      method: "PATCH", headers: { "If-Match": etag }, body: JSON.stringify({ name }),
    });
  }

  /** 供 SSE 日志流等需要自定义头的请求使用；浏览器不会得到 token 以外的信息。 */
  authHeaders(): Record<string, string> {
    return this.authHeadersInternal();
  }

  /** 日志历史（可空；后端未实现时会按真实错误返回）。 */
  listLogs(instanceId: string, params: { limit?: number; level?: string; cursor?: string } = {}): Promise<LogsPage> {
    const search = new URLSearchParams();
    if (params.limit !== undefined) search.set("limit", String(params.limit));
    if (params.level) search.set("level", params.level);
    if (params.cursor) search.set("cursor", params.cursor);
    const qs = search.toString();
    return this.request<LogsPage>(`/instances/${encodeURIComponent(instanceId)}/logs${qs ? `?${qs}` : ""}`, { method: "GET" }, true);
  }

  getAiSettings(): Promise<AiProviderStatus> {
    return this.request("/ai/settings", { method: "GET", cache: "no-store", redirect: "error" });
  }

  saveAiSettings(change: AiProviderChange, etag: string, signal: AbortSignal): Promise<AiProviderStatus> {
    return this.request("/ai/settings", { method: "PUT", headers: { "If-Match": etag },
      body: JSON.stringify(change), cache: "no-store", redirect: "error", signal });
  }

  testAiConnection(etag: string, signal: AbortSignal): Promise<{ ok: true }> {
    return this.request("/ai/settings/test", { method: "POST", headers: { "If-Match": etag },
      body: JSON.stringify({ confirmOutbound: true }), cache: "no-store", redirect: "error", signal });
  }

  /** R7：当前文件 hash 仍一致的 UI 翻译覆盖层条目（空列表=暂无/已失效）。 */
  getAiOverlay(instanceId: string, relPath: string): Promise<AiOverlayResponse> {
    const qs = new URLSearchParams({ instanceId, relPath }).toString();
    return this.request<AiOverlayResponse>(`/ai/overlay?${qs}`, { method: "GET" }, true);
  }

  /** R7：保存单条覆盖层译文；不传 original/fileHash（服务端读真实文件校验）。 */
  putAiOverlay(input: { instanceId: string; relPath: string; keyPath: string; translated: string }): Promise<AiOverlayItem> {
    return this.request<AiOverlayItem>("/ai/overlay", { method: "POST", body: JSON.stringify(input) });
  }

  /** R7：生成文件汉化计划（生成即表示会外发；stub/fixture 无真实外发；paid 由后端 501）。 */
  planAiFile(input: AiPlanRequest): Promise<AiPlanResponse> {
    return this.request<AiPlanResponse>("/ai/plan-file", { method: "POST", body: JSON.stringify(input) });
  }

  /** R7：同一 successful apply 的 runId 单次撤销；TTL 由后端控制，过期/重复由后端 fail closed。 */
  rollbackAiFile(runId: string): Promise<AiRollbackResponse> {
    return this.request<AiRollbackResponse>("/ai/rollback-file", { method: "POST", body: JSON.stringify({ runId }) });
  }

  /** R7：文件计划确认写入（confirm:true + 一次性 consentChallenge）；challenge 缺/错 403，重放 404/403。 */
  applyAiPlan(planId: string, consentChallenge: string): Promise<AiApplyResponse> {
    return this.request<AiApplyResponse>("/ai/apply-file", { method: "POST", body: JSON.stringify({ planId, confirm: true, challenge: consentChallenge }) });
  }

  /** R7：文本计划确认阶段（body {planId, challenge}；challenge 单次消费）。 */
  confirmAiPlan(planId: string, consentChallenge: string): Promise<AiConfirmResponse> {
    return this.request<AiConfirmResponse>("/ai/confirm", { method: "POST", body: JSON.stringify({ planId, challenge: consentChallenge }) });
  }

  /** R7：文本 apply（无 confirm 参数；confirm 阶段已消费 challenge）。 */
  applyAiText(planId: string, consentChallenge: string): Promise<AiTextApplyResponse> {
    return this.request<AiTextApplyResponse>("/ai/apply", { method: "POST", body: JSON.stringify({ planId, challenge: consentChallenge }) });
  }

  /** sources：搜索来源（不下载/不安装；license 按项目展示）。 */
  listDownloadSources(cursor?: string): Promise<DownloadSourceList> {
    const query = cursor ? `?${new URLSearchParams({ cursor })}` : "";
    return this.request(`/sources/downloads${query}`, { method: "GET" }, true);
  }

  getInstanceDownloads(instanceId: string): Promise<InstanceDownloads> {
    return this.request(`/sources/downloads/${encodeURIComponent(instanceId)}`, { method: "GET" }, true);
  }

  getDownloadResource(ref: DownloadResourceRef): Promise<DownloadResource> {
    return this.request(downloadResourcePath(ref), { method: "GET" }, true);
  }

  annotateDownloadResource(ref: DownloadResourceRef, annotation: Pick<ResourceAnnotation, "title" | "note">, expectedRevision: string | null): Promise<DownloadResource> {
    return this.request(downloadResourcePath(ref), { method: "PATCH", body: JSON.stringify({ annotation, expectedRevision }) });
  }

  removeDownloadCache(ref: DownloadResourceRef, expectedRevision: string): Promise<{ removed: true; cleanupPending: boolean }> {
    return this.request(downloadResourcePath(ref), { method: "DELETE", body: JSON.stringify({ expectedRevision, confirm: true }) });
  }

  searchSources(params: { q: string; projectType?: string; gameVersion?: string; loader?: string; limit?: number; offset?: number }): Promise<SourceSearchResponse> {
    const search = new URLSearchParams();
    search.set("q", params.q);
    if (params.projectType) search.set("projectType", params.projectType);
    if (params.gameVersion) search.set("gameVersion", params.gameVersion);
    if (params.loader) search.set("loader", params.loader);
    if (params.limit) search.set("limit", String(params.limit));
    if (params.offset) search.set("offset", String(params.offset));
    return this.request<SourceSearchResponse>(`/sources/search?${search.toString()}`, { method: "GET" }, true);
  }

  searchMarketplace(input: MarketplaceSearch): Promise<MarketplaceSearchResponse> {
    const params = new URLSearchParams({ kind: input.kind, q: input.q });
    if (input.instanceId) params.set("instanceId", input.instanceId);
    if (input.gameVersion) params.set("gameVersion", input.gameVersion);
    if (input.loader) params.set("loader", input.loader);
    if (input.offset) params.set("offset", String(input.offset));
    if (input.verifyRelease) params.set("verifyRelease", "1");
    return this.request(`/sources/marketplace?${params}`, { method: "GET" }, true);
  }

  planMarketplacePack(projectId: string, instanceId?: string, gameVersion?: string, loader?: MarketplacePackLoader): Promise<{ plan: MarketplacePackPlan }> {
    return this.request("/sources/marketplace/pack-plan", { method: "POST", body: JSON.stringify({ projectId, instanceId, gameVersion, loader }) });
  }

  importMarketplacePack(input: MarketplacePackImportRequest, attemptKey?: string): Promise<{ operation: OperationRecord; retryable?: boolean; settling?: boolean }> {
    return this.request("/sources/marketplace/pack-import", {
      method: "POST", body: JSON.stringify(input),
      headers: attemptKey ? { "Idempotency-Key": attemptKey } : undefined,
    });
  }

  getMarketplaceInstallAttempt(attemptKey: string): Promise<MarketplaceInstallLookup> {
    return this.request(`/sources/marketplace/install-attempts/${encodeURIComponent(attemptKey)}`, { method: "GET" }, true);
  }

  listCustomSources(): Promise<CustomSources> {
    return this.request("/sources/custom", { method: "GET" }, true);
  }

  addCustomSource(input: CustomSourceConfiguration): Promise<{ source: CustomSource }> {
    return this.request("/sources/custom", { method: "POST", body: JSON.stringify(input) });
  }

  updateCustomSource(id: string, input: CustomSourceConfiguration): Promise<{ source: CustomSource }> {
    return this.request(`/sources/custom/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(input) });
  }

  setCustomSourceEnabled(id: string, enabled: boolean): Promise<{ source: CustomSource }> {
    return this.request(`/sources/custom/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ enabled }) });
  }

  deleteCustomSource(id: string): Promise<{ deleted: true }> {
    return this.request(`/sources/custom/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  searchCustomSource(id: string, input: CustomSourceSearch): Promise<{ source: CustomSource; target: CustomSourceTarget | null; results: CustomSourceEntry[] }> {
    const params = new URLSearchParams({ kind: input.kind });
    if (input.q) params.set("q", input.q);
    if (input.instanceId) params.set("instanceId", input.instanceId);
    if (input.gameVersion) params.set("gameVersion", input.gameVersion);
    if (input.loader) params.set("loader", input.loader);
    return this.request(`/sources/custom/${encodeURIComponent(id)}/search?${params}`, { method: "GET" }, true);
  }

  planCustomSourceInstall(id: string, input: CustomSourceSelection): Promise<{ plan: CustomSourcePlan }> {
    return this.request(`/sources/custom/${encodeURIComponent(id)}/plan`, { method: "POST", body: JSON.stringify(input) });
  }

  installFromCustomSource(id: string, input: CustomSourceInstall, attemptKey: string = crypto.randomUUID()): Promise<MarketplaceInstallLookup> {
    return this.request(`/sources/custom/${encodeURIComponent(id)}/install`, {
      method: "POST", body: JSON.stringify(input), headers: { "Idempotency-Key": attemptKey },
    });
  }

  /** 显式检查一批已登记的组件，不重试联网请求。 */
  async checkComponentUpdates(instanceId: string, componentIds: string[], signal: AbortSignal): Promise<{ items: ComponentUpdate[] }> {
    if (!componentIds.length || componentIds.length > 16 || new Set(componentIds).size !== componentIds.length ||
        componentIds.some(id => typeof id !== "string" || !id.trim())) throw new Error("请选择 1 至 16 个不同的组件。");
    return this.request(`/instances/${encodeURIComponent(instanceId)}/components/check-updates`, {
      method: "POST", body: JSON.stringify({ componentIds }), signal, cache: "no-store", redirect: "error", mode: "same-origin",
    });
  }

  /** 组件安装计划（operate；不自动装依赖）。 */
  planComponent(instanceId: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<{ plan: ComponentPlan }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/components/plan`, { method: "POST", body: JSON.stringify(body), signal });
  }

  /** 安装组件 → 202 operation（实例必须 stopped）。 */
  installComponent(instanceId: string, body: Record<string, unknown>, attemptKey?: string): Promise<ComponentInstallOperation & { retryable?: boolean; settling?: boolean }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/components`, {
      method: "POST", body: JSON.stringify(body),
      headers: attemptKey ? { "Idempotency-Key": attemptKey } : undefined,
    });
  }

  /** 升级组件 → 202 operation。 */
  async upgradeComponent(instanceId: string, componentId: string, body: Record<string, unknown> = {}): Promise<ComponentInstallOperation> {
    // Legacy manual upgrades have no confirmation fields. Never downgrade a partial confirmation to that flow.
    if ("confirm" in body || "expectedSha512" in body || "expectedCurrentSha256" in body) {
      if (body.confirm !== true || typeof body.versionId !== "string" || !/^[a-zA-Z0-9]{8}$/.test(body.versionId) ||
          typeof body.expectedSha512 !== "string" || !/^[a-f0-9]{128}$/.test(body.expectedSha512) ||
          typeof body.expectedCurrentSha256 !== "string" || !/^[a-f0-9]{64}$/.test(body.expectedCurrentSha256)) {
        throw new Error("升级确认信息不完整，请重新检查更新。");
      }
    }
    return this.request(`/instances/${encodeURIComponent(instanceId)}/components/${componentId}/upgrade`, { method: "POST", body: JSON.stringify(body) });
  }

  /** Operation 轮询（按 instance ACL）。 */
  getOperation(operationId: string, signal?: AbortSignal): Promise<{ operation: OperationRecord }> {
    return this.request(`/operations/${encodeURIComponent(operationId)}`, { method: "GET", signal }, true);
  }

  listInstanceTasks(instanceId: string, query: { limit?: number; state?: InstanceTaskState; cursor?: string } = {}, signal?: AbortSignal): Promise<InstanceTaskPage> {
    const search = new URLSearchParams();
    if (query.limit !== undefined) search.set("limit", String(query.limit));
    if (query.state) search.set("state", query.state);
    if (query.cursor) search.set("cursor", query.cursor);
    const qs = search.toString();
    return this.request(`/instances/${encodeURIComponent(instanceId)}/operations${qs ? `?${qs}` : ""}`, { method: "GET", signal }, true);
  }

  getInstanceTask(instanceId: string, operationId: string, signal?: AbortSignal): Promise<{ operation: InstanceTask }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/operations/${encodeURIComponent(operationId)}`, { method: "GET", signal }, true);
  }

  /** 存取调度列表（R4；rrule 支持子集，见后端错误信息）。 */
  listSchedules(instanceId: string, signal?: AbortSignal): Promise<{ items: ScheduleRecord[] }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/schedules`, { method: "GET", signal }, true);
  }

  createSchedule(instanceId: string, body: { kind: "save" | "snapshot"; rrule: string; timezone: string; enabled?: boolean; snapshotOptions?: Record<string, unknown> }): Promise<{ schedule: ScheduleRecord }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/schedules`, { method: "POST", body: JSON.stringify(body) });
  }

  updateSchedule(instanceId: string, scheduleId: string, body: { enabled?: boolean; rrule?: string; timezone?: string; snapshotOptions?: ScheduleRecord["snapshotOptions"] }): Promise<{ schedule: ScheduleRecord }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/schedules/${scheduleId}`, { method: "PATCH", body: JSON.stringify(body) });
  }

  deleteSchedule(instanceId: string, scheduleId: string): Promise<{ deleted: boolean; scheduleId: string }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/schedules/${scheduleId}`, { method: "DELETE" });
  }

  /** 删除实例（admin、仅 stopped）；默认 trash 保留，purgeData=true 才永久删除。 */
  deleteInstance(instanceId: string, opts: { confirmName: string; purgeData?: boolean }): Promise<DeleteInstanceResult> {
    const qs = new URLSearchParams({ confirm: opts.confirmName });
    if (opts.purgeData) qs.set("purgeData", "true");
    return this.request(`/instances/${encodeURIComponent(instanceId)}?${qs.toString()}`, { method: "DELETE" });
  }

  /** 运行指标（process 停服 null；tps/mspt 无来源 null+reason）。 */
  getInstanceMemory(instanceId: string): Promise<InstanceMemory> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/memory`, { method: "GET" }, true);
  }

  updateInstanceMemory(instanceId: string, setting: InstanceMemorySetting): Promise<InstanceMemory> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/memory`, {
      method: "PUT", body: JSON.stringify(setting),
    }, true);
  }

  // These lookups reach an upstream provider. The daemon already handles
  // transient read failures. Do not repeat a local 502 that may wrap a 429.
  listCoreVersions(source: CoreSource): Promise<{ source: CoreSource; versions: string[] }> {
    return this.request(`/core-versions?${new URLSearchParams({ source })}`, { method: "GET", cache: "no-store" });
  }

  coreLibraryBuilds(source: CoreSource, gameVersion: string): Promise<{ source: CoreSource; gameVersion: string; builds: string[] }> {
    return this.request(`/sources/core-library/builds?${new URLSearchParams({ source, gameVersion })}`, { method: "GET", cache: "no-store" });
  }

  planCoreLibrary(input: CoreLibrarySelection, signal?: AbortSignal): Promise<{ plan: CoreLibraryPlan }> {
    return this.request("/sources/core-library/plan", { method: "POST", body: JSON.stringify(input), signal });
  }

  downloadCoreLibrary(input: CoreLibrarySelection, expectedKey: string): Promise<{ operation: OperationRecord }> {
    return this.request("/sources/core-library", { method: "POST", body: JSON.stringify({ ...input, expectedKey, confirm: true }) });
  }

  listCoreLibrary(): Promise<{ items: CoreLibraryEntry[]; operationId: string | null; canInstallOffline?: boolean }> {
    return this.request("/sources/core-library", { method: "GET" }, true);
  }

  installOfflineCore(key: string, input: { instanceId: string; expectedSha256: string; verifiedAtMs: number }): Promise<{ operation: OperationRecord }> {
    const { instanceId, expectedSha256, verifiedAtMs } = input;
    return this.request(`/sources/core-library/${encodeURIComponent(key)}/install-offline`, {
      method: "POST", body: JSON.stringify({ instanceId, expectedSha256, verifiedAtMs }),
    });
  }

  verifyCoreLibrary(key: string): Promise<{ sha256: string; verified: boolean }> {
    return this.request(`/sources/core-library/${encodeURIComponent(key)}/verify`, { method: "POST" });
  }

  /** R5 当前核心/安装结果（不含 running/ready 语义）。 */
  getInstanceCore(instanceId: string): Promise<{ core: CoreInfo | null }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/core`, { method: "GET" }, true);
  }

  /** R5 核心安装计划：展示来源/许可/hash/大小后再由用户确认；不自动下载。 */
  planCore(instanceId: string, body: { source: string; gameVersion: string; build?: string }): Promise<{ plan: CorePlan }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/core/plan`, { method: "POST", body: JSON.stringify(body) });
  }

  planFabricServer(instanceId: string): Promise<{ plan: FabricServerPlan }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/core/fabric-server/plan`, { method: "POST", body: "{}" });
  }

  prepareFabricServer(instanceId: string, fingerprint: string): Promise<{ operation: OperationRecord }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/core/fabric-server/prepare`, {
      method: "POST", body: JSON.stringify({ confirm: true, fingerprint }),
    });
  }

  /** R5 核心安装或官方安装器准备（停止实例）→ 202 operation。 */
  installCore(instanceId: string, body: {
    source: string;
    gameVersion: string;
    build?: string;
    loaderVersion?: string;
    installerVersion?: string;
    confirm?: boolean;
    installerTrusted?: boolean;
    downloadOnly?: boolean;
    expectedSha1?: string;
  }): Promise<{ operation: OperationRecord }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/core`, { method: "POST", body: JSON.stringify(body) });
  }

  /** R4 世界列表（reindex 后真实数据）。 */
  listWorlds(instanceId: string): Promise<{ items: WorldRecord[]; warnings?: unknown[] }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/worlds`, { method: "GET" }, true);
  }

  previewScheduledCleanup(instanceId: string, input: ScheduledCleanupInput, signal?: AbortSignal): Promise<{ review: ScheduledCleanupReview }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/retention/scheduled-preview`, {
      method: "POST", body: JSON.stringify(input), signal,
    });
  }

  applyScheduledCleanup(instanceId: string, input: ScheduledCleanupInput, token: string): Promise<{ cleanup: ScheduledCleanupResult }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/retention/scheduled-apply`, {
      method: "POST", body: JSON.stringify({ ...input, token, confirm: true }),
    });
  }

  /** R4 备份列表。 */
  listBackups(instanceId: string, filters: BackupHistoryQuery | string = {}): Promise<{ items: BackupRecord[]; nextCursor?: string | null }> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(typeof filters === "string" ? { cursor: filters } : filters)) {
      if (value !== undefined) params.set(key, String(value));
    }
    return this.request(`/instances/${encodeURIComponent(instanceId)}/backups${params.size ? `?${params}` : ""}`, { method: "GET" }, true);
  }

  getBackup(instanceId: string, backupId: string): Promise<{ snapshot: BackupRecord }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/backups/${encodeURIComponent(backupId)}`, { method: "GET" }, true);
  }

  getInstanceStorageCapabilities(instanceId: string): Promise<{ hotBackup: boolean }> {
    return this.request(`/storage/instances/${encodeURIComponent(instanceId)}/capabilities`, { method: "GET" }, true);
  }

  /** R4 创建备份并返回可查询的操作。 */
  createBackup(instanceId: string, body: { worldId: string; worldRelPath?: string; kind?: string; mode?: "auto" | "hot"; stopIfRunning?: boolean }): Promise<{ operation: OperationRecord }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/backups`, { method: "POST", body: JSON.stringify(body) });
  }

  reviewBackupRestore(instanceId: string, backupId: string): Promise<{ review: RestoreReview }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/backups/${encodeURIComponent(backupId)}/restore`, { method: "GET" }, true);
  }

  restoreBackup(instanceId: string, backupId: string, expectedRevision?: string): Promise<{ operation: OperationRecord }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/backups/${encodeURIComponent(backupId)}/restore`, { method: "POST", body: JSON.stringify({ preRestoreSnapshot: true, expectedRevision }) });
  }

  deleteBackup(instanceId: string, backupId: string): Promise<{ deleted: boolean }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/backups/${encodeURIComponent(backupId)}`, { method: "DELETE" });
  }

  async openBackupArchive(instanceId: string, backupId: string, signal: AbortSignal) {
    const response = await this.fetchImpl(`${this.baseUrl}/instances/${encodeURIComponent(instanceId)}/backups/${encodeURIComponent(backupId)}/download`, {
      method: "GET", headers: { Accept: "application/gzip", ...this.authHeadersInternal() }, cache: "no-store", redirect: "error", signal,
    });
    if (!response.ok) throw await apiErrorFromResponse(response);
    const encoding = response.headers.get("content-encoding");
    const length = response.headers.get("content-length");
    const total = length === null ? null : Number(length);
    if (response.status !== 200 || !response.body || response.redirected || response.headers.has("content-range")
      || response.headers.get("content-type") !== "application/gzip" || (encoding !== null && encoding !== "identity")
      || response.headers.get("content-disposition") !== `attachment; filename="mc001-backup-${backupId}.tar.gz"`
      || (total !== null && (!Number.isSafeInteger(total) || String(total) !== length || total < 18 || total > 2 * 1024 ** 3))) {
      await response.body?.cancel().catch(() => {});
      throw new ApiError({ status: response.status, code: "BACKUP_RESPONSE_INVALID", message: "收到的文件与所选备份不符，已停止下载。" });
    }
    return { body: response.body, total };
  }

  importBackup(instanceId: string, worldId: string, file: File): Promise<{ snapshot: BackupRecord }> {
    const query = new URLSearchParams({ worldId });
    return this.request(`/instances/${encodeURIComponent(instanceId)}/backups/import?${query}`, {
      method: "POST", headers: { "Content-Type": "application/gzip" }, body: file, redirect: "error",
    });
  }

  saveWorld(instanceId: string): Promise<{ result: { saved: boolean } }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/actions`, { method: "POST", body: JSON.stringify({ action: "save" }) });
  }

  /**
   * 显式校验备份快照：POST（设计如此，需要 operate 权限），同步 200，无 Operation。
   * sample=null 表示完整校验；有限 sample 为抽样检查（后端按 sample 近似取样）。
   * 后端可能确保实例存储目录存在；不会修改快照/世界内容。响应缺 ok 时调用方不得当成功。
   */
  verifyBackup(instanceId: string, backupId: string, options: { sample?: number | null } = {}): Promise<BackupVerifyResult> {
    const sample = options.sample === undefined ? null : options.sample;
    return this.request<BackupVerifyResult>(`/instances/${encodeURIComponent(instanceId)}/backups/${encodeURIComponent(backupId)}/verify`, {
      method: "POST",
      body: JSON.stringify({ sample }),
    });
  }

  /** 文件列表（沙箱；二进制不可编辑）。 */
  listMigrations(instanceId: string): Promise<{ items: MigrationRecord[] }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/migrations`, { method: "GET" }, true);
  }

  publishManagedMigration(instanceId: string, body: {
    targetCore: "purpur";
    targetMcVersion: string;
    build: string;
    expectedMd5: string;
    trustJar: true;
  }): Promise<{ operation: OperationRecord }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/migrations/publish`, {
      method: "POST", body: JSON.stringify(body),
    });
  }

  abandonManagedCandidate(instanceId: string, migrationId: string): Promise<{ migration: MigrationRecord }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/migrations/${encodeURIComponent(migrationId)}/rollback`, {
      method: "POST",
    });
  }

  rollbackPublishedMigration(instanceId: string, migrationId: string, expectedReceiptId: string): Promise<{ operation: OperationRecord }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/migrations/${encodeURIComponent(migrationId)}/rollback-published`, {
      method: "POST",
      body: JSON.stringify({ confirm: "rollback-published-generation", expectedReceiptId }),
    });
  }

  /** Round24：迁移发布状态只读投影（旧后端 404 时 UI 回退）。 */
  getMigrationPublicationStatus(instanceId: string, migrationId: string): Promise<MigrationPublicationStatus> {
    return this.request<MigrationPublicationStatus>(
      `/instances/${encodeURIComponent(instanceId)}/migrations/${encodeURIComponent(migrationId)}/publication-status`,
      { method: "GET" },
      true,
    );
  }

  /** 文件列表（沙箱；二进制不可编辑）。 */
  listFiles(instanceId: string, path = ""): Promise<FileListResponse> {
    return this.request<FileListResponse>(`/instances/${encodeURIComponent(instanceId)}/files?path=${encodeURIComponent(path)}`, { method: "GET" }, true);
  }

  /** 读取配置（敏感键返回 ***REDACTED***；带 ETag）。 */
  readConfig(instanceId: string, path: string): Promise<ConfigDocument> {
    return this.request<ConfigDocument>(`/instances/${encodeURIComponent(instanceId)}/config?path=${encodeURIComponent(path)}`, { method: "GET" }, true);
  }

  /** 原子保存；必须带 If-Match ETag，冲突 412。 */
  writeConfig(instanceId: string, path: string, content: string, etag: string): Promise<{ path: string; etag: string; bytes: number; restartRequired: boolean }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/config?path=${encodeURIComponent(path)}`, {
      method: "PUT",
      headers: { "If-Match": etag },
      body: JSON.stringify({ content }),
    });
  }

  getPluginSettingsTranslation(target: PluginTranslationTarget, signal: AbortSignal): Promise<PluginTranslationSnapshot> {
    return this.request(pluginTranslationPath(target), {
      method: "GET", headers: { "If-Match": target.etag }, signal,
      cache: "no-store", redirect: "error",
    });
  }

  updatePluginSettingsTranslation(target: PluginTranslationTarget, request: PluginTranslationRequest, signal: AbortSignal): Promise<PluginTranslationSnapshot> {
    return this.request(pluginTranslationPath(target), {
      method: "POST", headers: { "If-Match": target.etag }, signal,
      body: JSON.stringify(request), cache: "no-store", redirect: "error",
    });
  }

  readServerProperties(instanceId: string): Promise<ServerPropertiesDocument> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/server-properties`, { method: "GET" }, true);
  }

  writeServerProperties(instanceId: string, patch: ServerPropertiesPatch, etag: string): Promise<{ restartRequired: boolean }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/server-properties`, {
      method: "PATCH", headers: { "If-Match": etag }, body: JSON.stringify(patch),
    });
  }

  /** 组件列表（R2）；变更要求实例 stopped，由后端真实校验。 */
  readPluginSettings(instanceId: string, componentId: string, file?: string): Promise<PluginSettingsView> {
    const query = file ? `?file=${encodeURIComponent(file)}` : "";
    return this.request(`/instances/${encodeURIComponent(instanceId)}/components/${encodeURIComponent(componentId)}/settings${query}`, { method: "GET" }, true);
  }

  writePluginSettings(instanceId: string, componentId: string, file: string, etag: string, changes: PluginSettingChange[]): Promise<{ etag: string; restartRequired: boolean }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/components/${encodeURIComponent(componentId)}/settings?file=${encodeURIComponent(file)}`, {
      method: "PATCH",
      headers: { "If-Match": etag },
      body: JSON.stringify({ changes }),
    });
  }

  auditFabricMods(instanceId: string, signal: AbortSignal): Promise<{ audit: FabricAudit }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/components/fabric-audit`, {
      method: "POST", body: "{}", signal, cache: "no-store", redirect: "error",
    });
  }

  auditForgeMods(instanceId: string, signal: AbortSignal): Promise<{ audit: ForgeAudit }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/components/forge-audit`, {
      method: "POST", body: "{}", signal, cache: "no-store", redirect: "error",
    });
  }

  auditPlugins(instanceId: string, signal: AbortSignal): Promise<{ audit: PluginAudit }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/components/plugin-audit`, {
      method: "POST", body: "{}", signal, cache: "no-store", redirect: "error",
    });
  }

  listComponents(instanceId: string): Promise<ComponentsResponse> {
    return this.request<ComponentsResponse>(`/instances/${encodeURIComponent(instanceId)}/components`, { method: "GET" }, true);
  }

  /** 显式读取导入收件箱的短名单（literal names；无路径）；旧后端可能 404。 */
  listImportInbox(): Promise<ImportInboxResponse> {
    return this.request<ImportInboxResponse>("/imports/inbox", { method: "GET" }, true);
  }

  /** 提交预检计划为新实例（operator；不传 instanceId，不安装 core/Java，不复制 EULA）。 */
  commitImport(body: ImportCommitRequest): Promise<ImportCommitResponse> {
    return this.request<ImportCommitResponse>("/imports", { method: "POST", body: JSON.stringify(body) });
  }

  /** 预检收件箱内单个名称，不传任意本机路径。 */
  inspectImport(inboxName: string): Promise<ImportInspectResponse> {
    return this.request<ImportInspectResponse>("/imports/inspect", { method: "POST", body: JSON.stringify({ inboxName }) });
  }

  /** 导入的 mod 只读历史清单（无 id/动作；不影响 managed components）。 */
  getImportedComponentInventory(instanceId: string): Promise<{ imported: ImportedComponentInventory }> {
    return this.request<{ imported: ImportedComponentInventory }>(
      `/instances/${encodeURIComponent(instanceId)}/components/imports/inventory`,
      { method: "GET" },
      true,
    );
  }

  /** 启用/禁用/回滚组件（仅停止实例；后端返回真实错误码）。 */
  componentAction(instanceId: string, componentId: string, action: "enable" | "disable" | "rollback"): Promise<{ component: ComponentRecord; restartRequired: boolean }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/components/${componentId}/${action}`, {
      method: "POST",
      body: JSON.stringify({}),
    });
  }

  removeComponent(instanceId: string, componentId: string, confirmRevision: string): Promise<ComponentRemovalResponse> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/components/${encodeURIComponent(componentId)}/remove`, {
      method: "POST",
      body: JSON.stringify({ confirm: true, confirmRevision }),
    });
  }

  checkJoin(instanceId: string, signal: AbortSignal): Promise<JoinStatus> {
    // One deliberate check, never replay a game probe on a network error.
    return this.request("/instances/" + encodeURIComponent(instanceId) + "/join-check", {
      method: "GET", signal, cache: "no-store", mode: "same-origin", redirect: "error",
    });
  }

  getPortStatus(instanceId: string, signal?: AbortSignal): Promise<{ configuredPort: number | null; listenPort: number | null; listener: string }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/port-status`, { method: "GET", signal }, true);
  }

  getStartupEligibility(instanceId: string): Promise<StartupEligibility> {
    return this.request<StartupEligibility>(`/instances/${encodeURIComponent(instanceId)}/startup-eligibility`, { method: "GET" }, true);
  }

  async prepareRepair(instanceId: string, revision: string) {
    const reply = await this.request<{ result: { state: "stopped"; save: "unconfirmed" } }>(
      `/instances/${encodeURIComponent(instanceId)}/actions`,
      { method: "POST", body: JSON.stringify({ action: "prepare-repair", revision, confirm: true }) },
    );
    return reply.result;
  }

  /** 启停/重启/强制结束；start 只传 coreReceiptId（+ trustJar），不再发送 EULA 布尔。 */
  performAction(instanceId: string, body: ActionRequest): Promise<ActionResponse> {
    return this.request<ActionResponse>(`/instances/${encodeURIComponent(instanceId)}/actions`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  getMaintenance(instanceId: string, signal?: AbortSignal): Promise<MaintenanceSnapshot> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/maintenance-countdown`, { method: "GET", signal }, true);
  }

  planMaintenance(instanceId: string, body: MaintenanceRequest): Promise<MaintenanceSnapshot> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/maintenance-countdown`, {
      method: "POST", body: JSON.stringify(body),
    });
  }

  cancelMaintenance(instanceId: string, id: string): Promise<MaintenanceSnapshot> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/maintenance-countdown/cancel`, {
      method: "POST", body: JSON.stringify({ id, confirm: true }),
    });
  }

  getPlayerRoster(instanceId: string, signal?: AbortSignal): Promise<PlayerRoster> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/players`, { method: "GET", signal });
  }

  performPlayerAction(instanceId: string, input: PlayerActionInput): Promise<{ accepted: boolean }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/players`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  /** 控制台 stdin（需 operate 权限；回显走日志流）。 */
  sendConsole(instanceId: string, command: string): Promise<{ accepted?: boolean; operation?: OperationLike }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/console`, {
      method: "POST",
      body: JSON.stringify({ command }),
    });
  }

  /** R10：实例 Java 绑定（只读；含兼容运行时列表）。 */
  getJavaBinding(instanceId: string): Promise<JavaBindingResponse> {
    return this.request<JavaBindingResponse>(`/instances/${encodeURIComponent(instanceId)}/java-binding`, { method: "GET" }, true);
  }

  // The same upstream retry budget applies to instance Java preflight.
  getJavaProvisionPlan(instanceId: string): Promise<JavaProvisionPlan> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/java-binding/provision`, { method: "GET", cache: "no-store" });
  }

  provisionJava(instanceId: string, revision: string): Promise<{ operation: OperationRecord }> {
    return this.request(`/instances/${encodeURIComponent(instanceId)}/java-binding/provision`, {
      method: "POST", body: JSON.stringify({ confirm: true, revision }),
    });
  }

  /** R10：切换绑定只影响下一次启动；需要显式 confirm。 */
  putJavaBinding(instanceId: string, runtimeId: string): Promise<JavaBindingResponse> {
    return this.request<JavaBindingResponse>(`/instances/${encodeURIComponent(instanceId)}/java-binding`, {
      method: "PUT",
      body: JSON.stringify({ runtimeId, confirm: true }),
    });
  }

  /** 启动前预检（路径边界/世界根/端口/锁/Java 绑定）。 */
  preflight(instanceId: string): Promise<PreflightResponse> {
    return this.request<PreflightResponse>(`/instances/${encodeURIComponent(instanceId)}/preflight`, {
      method: "POST",
      body: JSON.stringify({}),
    });
  }

  /** R10：运行时列表；后端未实现时按真实错误显示，不伪造列表。 */
  javaLibraryOptions(): Promise<JavaLibraryOptions> {
    return this.request("/runtimes/library", { method: "GET" }, true);
  }

  planJavaLibrary(major: number, architecture: LibraryJavaArchitecture, signal?: AbortSignal): Promise<{ plan: JavaLibraryPlan }> {
    return this.request("/runtimes/library/plan", { method: "POST", body: JSON.stringify({ major, architecture }), signal });
  }

  installJavaLibrary(plan: JavaLibraryPlan): Promise<{ operation: OperationRecord }> {
    return this.request("/runtimes/library", { method: "POST", body: JSON.stringify({
      major: plan.major, architecture: plan.architecture, expectedSha256: plan.sha256, confirm: true,
    }) });
  }

  listRuntimes(): Promise<RuntimeListResponse> {
    return this.request<RuntimeListResponse>("/runtimes", { method: "GET" }, true);
  }

  importRuntime(absPath: string): Promise<{ runtime: RuntimeRecord; existing: boolean }> {
    return this.request("/runtimes/import", { method: "POST", body: JSON.stringify({ absPath, consentToProbeJava: true }) });
  }

  installRuntime(input: RuntimeInstallInput): Promise<{ operation: OperationRecord }> {
    return this.request("/runtimes/install", { method: "POST", body: JSON.stringify(input) });
  }

  cancelRuntimeInstall(operationId: string): Promise<{ operation: OperationRecord }> {
    return this.request(`/operations/${encodeURIComponent(operationId)}/cancel`, { method: "POST" });
  }

  switchRuntimes(change: RuntimeSwitchRequest, signal?: AbortSignal): Promise<RuntimeSwitchResult> {
    return this.request<RuntimeSwitchResult>("/runtimes/rebind", {
      method: "POST", mode: "same-origin", cache: "no-store", redirect: "error",
      signal, body: JSON.stringify(change),
    });
  }

  runtimeReferences(runtimeId: string, signal?: AbortSignal): Promise<RuntimeReferences> {
    return this.request<RuntimeReferences>(`/runtimes/${encodeURIComponent(runtimeId)}/references`, { method: "GET", signal }, true);
  }

  previewRuntimeDelete(runtimeId: string): Promise<RuntimeDeletePreview> {
    return this.request(`/runtimes/${encodeURIComponent(runtimeId)}/delete-preflight`, { method: "GET" }, true);
  }

  deleteRuntime(runtimeId: string): Promise<{ deleted: boolean; runtimeId: string; recoverable: boolean }> {
    return this.request(`/runtimes/${encodeURIComponent(runtimeId)}`, { method: "DELETE" });
  }

  restoreRuntime(runtimeId: string): Promise<{ restored: boolean; runtimeId: string }> {
    return this.request(`/runtimes/${encodeURIComponent(runtimeId)}/restore`, { method: "POST" });
  }

  cloneInstance(id: string, input: { name: string; port: number | null; copyWorld: boolean; attemptId: string }): Promise<{ operation: OperationRecord }> {
    return this.request(`/instances/${encodeURIComponent(id)}/clone`, { method: "POST", body: JSON.stringify(input) });
  }

  lookupClone(id: string, attemptId: string): Promise<{ operation: OperationRecord }> {
    return this.request(`/instances/${encodeURIComponent(id)}/clone?attemptId=${encodeURIComponent(attemptId)}`, { method: "GET" }, true);
  }

  getTransferPartials(signal?: AbortSignal): Promise<PartialList> {
    return this.request("/transfers/partials", {
      method: "GET", cache: "no-store", mode: "same-origin", redirect: "error", signal,
    });
  }

  async planTransferPartial(id: string, signal?: AbortSignal): Promise<{ plan: ResumePlan }> {
    if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) throw new Error("断点已失效，请刷新。");
    return this.request("/transfers/partials/" + id + "/plan", {
      method: "POST", body: "{}", cache: "no-store", mode: "same-origin", redirect: "error", signal,
    });
  }

  async resumeTransferPartial(id: string, fingerprint: string, signal?: AbortSignal): Promise<{ operation: OperationRecord }> {
    if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id) || typeof fingerprint !== "string" || !fingerprint.trim()) {
      throw new Error("续传计划已失效，请重新核对。");
    }
    return this.request("/transfers/partials/" + id + "/resume", {
      method: "POST", body: JSON.stringify({ confirm: true, fingerprint }), cache: "no-store", mode: "same-origin", redirect: "error", signal,
    });
  }

  async extendTransferPartial(id: string, signal?: AbortSignal): Promise<{ extended: true; expiresAtMs: number }> {
    if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) throw new Error("断点已失效，请刷新。");
    return this.request("/transfers/partials/" + id + "/extend", {
      method: "POST", body: JSON.stringify({ days: 7 }), cache: "no-store", mode: "same-origin", redirect: "error", signal,
    });
  }

  async removeTransferPartial(id: string, signal?: AbortSignal): Promise<{ removed: true }> {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("断点已失效，请刷新。");
    return this.request("/transfers/partials/" + id, {
      method: "DELETE", cache: "no-store", mode: "same-origin", redirect: "error", signal,
    });
  }

  getTransferHistory(signal?: AbortSignal): Promise<SavedTransferList> {
    return this.request("/transfers/history", {
      method: "GET", cache: "no-store", mode: "same-origin", redirect: "error", signal,
    });
  }

  setTransferHistory(enabled: boolean, signal?: AbortSignal): Promise<SavedTransferList> {
    return this.request("/transfers/history", {
      method: "PUT", body: JSON.stringify({ enabled }), cache: "no-store", mode: "same-origin", redirect: "error", signal,
    });
  }

  clearTransferHistory(signal?: AbortSignal): Promise<SavedTransferList> {
    return this.request("/transfers/history/clear", {
      method: "POST", body: "{}", cache: "no-store", mode: "same-origin", redirect: "error", signal,
    });
  }

  getPackCache(signal?: AbortSignal): Promise<PackCache> {
    return this.request("/transfers/pack-cache", {
      method: "GET", cache: "no-store", mode: "same-origin", redirect: "error", signal,
    });
  }

  setPackCacheEnabled(enabled: boolean, signal?: AbortSignal): Promise<PackCache> {
    return this.request("/transfers/pack-cache", {
      method: "PUT", body: JSON.stringify({ enabled }), cache: "no-store", mode: "same-origin", redirect: "error", signal,
    });
  }

  clearPackCache(signal?: AbortSignal): Promise<PackCache> {
    return this.request("/transfers/pack-cache/clear", {
      method: "POST", body: JSON.stringify({ confirm: true }), cache: "no-store", mode: "same-origin", redirect: "error", signal,
    });
  }

  getTransfers(signal?: AbortSignal): Promise<TransferList> {
    return this.request("/transfers", { method: "GET", signal }, true);
  }

  async checkDownloadSource(source: DownloadSource, signal: AbortSignal): Promise<SourceResult> {
    if (!sourceIds.includes(source)) throw new Error("请选择内置下载源");
    const reply = await this.request<unknown>("/transfers/check-source", {
      method: "POST", body: JSON.stringify({ source }), signal,
      cache: "no-store", mode: "same-origin", redirect: "error",
    });
    return readSourceResult(reply, source);
  }

  setTransferParallelism(parallelism: Parallelism): Promise<{ parallelism: Parallelism }> {
    return this.request("/transfers/preferences", { method: "PUT", body: JSON.stringify({ parallelism }) });
  }

  setTransferLimit(limitKiBps: number): Promise<{ limitKiBps: number; parallelism: Parallelism }> {
    return this.request("/transfers/preferences", { method: "PUT", body: JSON.stringify({ limitKiBps }) });
  }

  setGameTransferLimit(gameLimitKiBps: number): Promise<{ gameLimitKiBps: number }> {
    return this.request("/transfers/preferences", { method: "PUT", body: JSON.stringify({ gameLimitKiBps }) });
  }

  setDailyTransferLimit(dailyLimit: DailyLimit | null): Promise<{ dailyLimit: DailyLimit | null }> {
    return this.request("/transfers/preferences", {
      method: "PUT", body: JSON.stringify({ dailyLimit }), cache: "no-store", mode: "same-origin", redirect: "error",
    });
  }

  controlTransferQueue(action: "pause" | "resume"): Promise<{ changed: number }> {
    return this.request(action === "pause" ? "/transfers/pause-all" : "/transfers/resume-all", { method: "POST" });
  }

  prioritizeTransfer(id: string): Promise<{ ok: true }> {
    return this.request(`/transfers/${encodeURIComponent(id)}/prioritize`, {
      method: "POST", cache: "no-store", mode: "same-origin", redirect: "error",
    });
  }

  setBandwidthPriority(id: string, revision: number, preferred: boolean): Promise<{ ok: true }> {
    return this.request(`/transfers/${encodeURIComponent(id)}/bandwidth-priority`, {
      method: "POST", body: JSON.stringify({ revision, preferred }), cache: "no-store", mode: "same-origin", redirect: "error",
    });
  }

  reconnectTransfer(id: string, revision: number): Promise<{ ok: true }> {
    return this.request(`/transfers/${encodeURIComponent(id)}/reconnect`, {
      method: "POST", body: JSON.stringify({ revision }), cache: "no-store", mode: "same-origin", redirect: "error",
    });
  }

  controlTransfer(id: string, action: "pause" | "resume"): Promise<{ ok: true }> {
    return this.request(`/transfers/${encodeURIComponent(id)}/${action}`, { method: "POST" });
  }

  cancelOperation(id: string): Promise<{ operation: OperationRecord }> {
    return this.request(`/operations/${encodeURIComponent(id)}/cancel`, { method: "POST" });
  }
}

/** 供组件层使用：实例详情/摘要统一按「真实字段」渲染，缺失不补值。 */
export function coreLabel(instance: { core: InstanceDetail["core"] | string; coreVersion?: string | null }): string {
  const core = instance.core;
  if (typeof core === "string") {
    return instance.coreVersion ? `${core} ${instance.coreVersion}` : core;
  }
  return core.version ? `${core.type} ${core.version}` : core.type;
}
