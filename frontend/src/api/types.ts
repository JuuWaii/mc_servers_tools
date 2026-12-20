// MC-001 API 类型（对齐 docs/API.md v1 与 runtime 已实现 M1 切片）。
// 注意：后端 M1 的「列表摘要」与「详情」字段形状不同（列表 core 为字符串、无 metrics），
// 这里分别建模，避免把摘要当详情用。字段缺失一律按「暂无数据」处理，不补假值。

export type InstanceState =
  | "stopped"
  | "starting"
  | "running"
  | "stopping"
  | "crashed"
  | "installing"
  | "restoring"
  | "unknown";

export type CoreType = "vanilla" | "paper" | "purpur" | "folia" | "fabric" | "forge" | "neoforge";
export interface ManagedLoaderChoice {
  source: "forge" | "neoforge";
  gameVersion: string;
  build: string;
  javaMajor: number;
}

export type CoreSource = Exclude<CoreType, "vanilla"> | "mojang";

export interface CoreDetail {
  type: string;
  version: string | null;
  loader: string | null;
  loaderVersion: string | null;
}

export interface JavaBinding {
  needsRebind?: boolean;
  rebindReason?: string | null;
  runtimeId: string;
  absPath: string;
  vendor: string;
  version: string;
  build?: string | null;
  arch: string;
  source: string;
  sha256?: string | null;
  verified: boolean;
}

export interface EffectiveLaunchPlan {
  resolvedAtMs: number;
  argvHash: string;
  cwd: string;
  envPolicy: string;
  tmpDir: string;
  crashDumpPath: string;
}

export interface Metrics {
  cpuPercent?: number | null;
  rssBytes?: number | null;
  diskBytes?: number | null;
  tps: number | null;
  mspt: number | null;
  tpsReason: string | null;
  msptReason: string | null;
  sampledAtMs?: number | null;
  source?: string | null;
}

export interface IsolationInfo {
  rootDir: string;
  pid: number | null;
  startedAtMs: number | null;
  trustBoundary: string;
  note?: string | null;
}

export interface PlayersInfo {
  online: number;
  max: number;
}

/** 仅限最近一次异常退出的本地排查线索，不含日志正文。 */
export interface ExitDiagnosis {
  code: "port" | "heap" | "native-memory" | "java-version" | "mod-conflict" | "world-lock" |
    "eula" | "storage-full" | "permission" | "invalid-jar" | "fabric-download-timeout" | "unknown";
  exitedAtMs: number;
  seq: number | null;
  scanned: number;
  partial: boolean;
}

/** GET /api/v1/instances/{id} 的完整对象 */
export interface JoinStatus {
  status: "ready" | "version-mismatch" | "starting" | "stopping" | "stopped" | "disabled" | "unowned" | "unresponsive";
  listenerOwned: boolean;
  port: number | null;
  gameVersion: string | null;
  reportedVersion: string | null;
  online: number | null;
  max: number | null;
  protocol: number | null;
  sampledAtMs: number;
}

export interface InstanceDetail {
  exitDiagnosis?: ExitDiagnosis;
  repairRevision?: string;
  id: string;
  saveRestriction?: "folia-shutdown-only";
  nameEtag?: string;
  name: string;
  state: InstanceState;
  stateReason: string | null;
  mcVersion: string;
  core: CoreDetail;
  javaBinding: JavaBinding | null;
  javaBindingRunning: JavaBinding | null;
  effectiveLaunchPlan?: EffectiveLaunchPlan | null;
  port: number;
  players: PlayersInfo | null;
  metrics: Metrics;
  isolation: IsolationInfo;
  createdAtMs: number;
  updatedAtMs: number;
}

/** GET /api/v1/instances 的摘要项（比详情少字段，core 为字符串） */
export interface InstanceSummary {
  id: string;
  name: string;
  state: InstanceState;
  stateReason: string | null;
  mcVersion: string;
  /** 列表摘要字段形态随后端版本变化：字符串或 CoreDetail 对象都要兼容渲染。 */
  core: string | CoreDetail;
  coreVersion: string | null;
  loader: string | null;
  loaderVersion: string | null;
  rootDir: string;
  javaBindingId?: string | null;
  /** runtime 已把两绑定与 metrics 加入列表摘要（M1 后端），保留可选以兼容旧响应。 */
  javaBinding?: JavaBinding | null;
  javaBindingRunning?: JavaBinding | null;
  metrics?: Metrics | null;
  players?: PlayersInfo | null;
  isolation?: IsolationInfo;
  port: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface HealthResponse {
  ok?: boolean;
  app?: string;
  version?: string;
  uptimeMs?: number;
  sqlite?: string;
  node?: string;
  [key: string]: unknown;
}

export interface InstanceListResponse {
  items: InstanceSummary[];
  nextCursor: string | null;
}

export interface CreateInstanceInput {
  name: string;
  mcVersion: string;
  core: CoreType;
  port?: number | null;
}

export interface InstanceResponse {
  instance: InstanceDetail;
}

export interface Capabilities {
  instances: { create: boolean; list: boolean; get: boolean };
  events: { sse: boolean; replay: boolean; topics: boolean; downloadSummary?: boolean };
  maintenanceCountdown?: boolean;
  actions?: { start: boolean; stop: boolean; stopTracking?: boolean; restart?: boolean; save?: boolean; kill: boolean };
  components?: { list: boolean; install: boolean; lifecycle: boolean; upgrade: boolean; remove?: boolean; settings?: boolean };
  fabricAudit?: boolean;
  forgeAudit?: boolean;
  macComponentAudit?: boolean;
  pluginAudit?: boolean;
  fabricServerPrepare?: boolean;
  componentUpdates?: true;
  packReuse?: true;
  clientPackKit?: boolean;
  clientPackKitMods?: boolean;
  clientPackReference?: boolean;
  clientPackDiscovery?: boolean;
  clientPackReferenceShare?: boolean;
  marketplace?: boolean;
  downloadSources?: boolean;
  logs: boolean;
  files?: boolean;
  migrations?: boolean | {
    available?: boolean;
    partial?: boolean;
    reason?: string;
    managedPublish?: {
      available: boolean;
      targetCore: "purpur";
      targetVersions: string[];
      requiresExactBuild: boolean;
    };
  };
  core?: {
    plan?: boolean;
    install?: boolean;
    installerDownloadOnly?: boolean;
    managedLoaders?: ManagedLoaderChoice[];
    managedLoaderClone?: boolean;
    foliaInstall?: boolean;
    replaceExisting?: boolean;
    eulaStartGate?: boolean;
  } | null;
  portStatus?: boolean;
  joinCheck?: boolean;
  startupEligibility?: boolean;
  instanceTasks?: boolean;
  schedules?: { save?: boolean; snapshot?: boolean; note?: string } | null;
  metrics?: boolean;
  instanceMemory?: boolean;
  memoryPreview?: boolean;
  ai?: { overlay: boolean; planFile: boolean; applyFile: boolean; rollbackFile?: boolean; outboundStub?: boolean; paid?: boolean; providerConfigured?: boolean };
  console: boolean;
  config: boolean;
  serverProperties?: boolean;
  backups: boolean;
  scheduledCleanup?: boolean;
  runtimes: boolean;
  javaBinding: boolean;
  remote: boolean;
  staticWeb: boolean;
}

export interface Meta {
  canManagePackShares?: true;
  canManageWatch?: boolean;
  canInspectDownloadResources?: boolean;
  canDownloadCore?: boolean;
  version: string;
  localSession?: boolean;
  canOperateInstances?: boolean;
  canDeleteInstance?: boolean;
  canRenameInstance?: boolean;
  canCloneInstance?: boolean;
  canPrepareCore?: boolean;
  marketplaceRecoveryScope?: string;
  /** 部分宿主（如 AI fixture）在 meta 直接给实例摘要；生产 backend 以 /instances 为准。 */
  instances?: { count?: number; items?: Array<{ id: string; name: string; state?: string }> };
  node?: string;
  sqlite?: string;
  dataDir?: string;
  events: { bufferSize: number };
  limits?: { maxBodyBytes: number; requestTimeoutMs: number };
  capabilities: Capabilities;
}

/** 统一错误体（API.md §2） */
export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown> | null;
    requestId?: string;
  };
}

/** SSE 事件（runtime 实现：id=seq，event=topic，data=事件对象） */
export interface SseEventPayload {
  seq: number;
  topic: string;
  instanceId: string | null;
  atMs: number;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Java 运行时登记记录（R10；GET /api/v1/runtimes） */
export interface RuntimeRecord {
  id: string;
  major?: number;
  vendor: string;
  version: string;
  build?: string | null;
  arch: string;
  absPath: string;
  kind?: "managed" | "user" | "system_detected";
  state?: "staged" | "active" | "deprecated" | "missing";
  source?: string;
  sourceKind?: string | null;
  sha256?: string | null;
  verified?: boolean;
  verifiedAtMs?: number | null;
  pinned?: boolean;
  pinnedByUser?: boolean;
  refCount?: number;
  activeRefCount?: number;
  rosetta?: boolean;
  warnings?: string[];
  recoverable?: boolean;
  quarantinedAtMs?: number | null;
  needsRebind?: boolean;
  rebindReason?: string | null;
}

export interface RuntimeReferences {
  runtimeId: string;
  items: {
    instanceId: string;
    name: string;
    mcVersion: string;
    configured: boolean;
    running: boolean;
  }[];
  total: number;
}

export type RuntimeSwitchRequest = {
  fromRuntimeId: string;
  toRuntimeId: string;
  instanceIds: string[];
} & ({ confirm: false } | { confirm: true; planHash: string });

export interface RuntimeSwitchResult {
  applied: boolean;
  planHash: string;
  fromRuntimeId: string;
  toRuntimeId: string;
  items: { instanceId: string; name: string; mcVersion: string; running: boolean }[];
}

export interface RuntimeListResponse {
  items: RuntimeRecord[];
  canViewReferences?: boolean;
  canRebindMany?: boolean;
  canManage?: boolean;
  canDownload?: boolean;
}

export interface RuntimeDeletePreview {
  runtimeId: string;
  allowed: boolean;
  reason: string | null;
  refCount: number;
  activeRefCount: number;
  running: boolean;
  recoverable: boolean;
}

export interface RuntimeInstallInput {
  archivePath: string;
  sha256: string;
  expectedMajor?: number;
  expectedArch?: "arm64" | "x86_64";
}

/** R10 绑定接口（GET/PUT /api/v1/instances/{id}/java-binding） */
export interface JavaBindingResponse {
  instanceId: string;
  javaBinding: JavaBinding | null;
  javaBindingRunning: JavaBinding | null;
  effectiveLaunchPlan: EffectiveLaunchPlan | null;
  compatibleRuntimes: RuntimeRecord[];
}

export interface PreflightCheck {
  name: string;
  ok: boolean;
  detail?: unknown;
}

export interface PreflightResponse {
  instanceId: string;
  ok: boolean;
  checks: PreflightCheck[];
}

/** 日志历史（GET /instances/{id}/logs） */
export interface LogLine {
  seq: number;
  tsMs: number;
  level: string;
  line: string;
  truncated?: boolean;
}

export interface LogsPage {
  items: LogLine[];
  firstSeq: number;
  lastSeq: number;
  dropped: number;
}

export type MaintenanceDelay = 60 | 300 | 600 | 1800;
export type MaintenanceRequest = { confirm: true; delaySeconds: MaintenanceDelay; expectedStartedAtMs: number } & (
  | { action: "stop" }
  | { action: "restart"; trustJar: true; coreReceiptId: string }
);

export interface MaintenanceCountdown {
  id: string;
  action: "stop" | "restart";
  state: "waiting" | "executing" | "cancelled" | "succeeded" | "failed";
  scheduledAtMs: number;
  dueAtMs: number;
  notice: "sent" | "unavailable";
  reason?: string;
}

export interface MaintenanceSnapshot {
  nowMs: number;
  countdown: MaintenanceCountdown | null;
}

export interface ActionRequest {
  action: "start" | "stop" | "restart" | "kill";
  timeoutMs?: number;
  /** task43: start 必须绑定当前 active receipt；不发送 EULA 布尔。 */
  coreReceiptId?: string;
  trustJar?: boolean;
}

export interface ActionResponse {
  accepted?: boolean;
  operation?: OperationLike;
  result?: { state?: string; graceful?: boolean; forced?: boolean; killed?: boolean; stopped?: boolean; pid?: number; previousPid?: number; save?: string };
  instance?: InstanceDetail;
}

export interface OperationLike {
  id: string;
  kind: string;
  state: string;
  instanceId?: string;
}

/** R6 一次性配对码兑换后的会话（token 只在内存中交给现有 gate，不入库/URL）。 */
export interface PairSession {
  token: string;
  expiresAtMs: number;
  scopes: string[];
  instanceIds?: string[] | null;
  sessionId?: string;
}

/** task43 启动资格只读投影（不返回路径/EULA/token；ready 不是启动保证）。 */
export interface StartupEligibilityCheck {
  code: string;
  ok: boolean;
  reasonCode?: string | null;
}

export interface FabricServerPlan {
  retainedTempBytes?: number;
  gameVersion: string;
  receiptId: string;
  sha1: string;
  size: number;
  ready: boolean;
  fingerprint: string;
}

export interface StartupReceipt {
  id: string;
  provider: string;
  gameVersion: string;
  artifactSha256: string;
  artifactSize: number;
  fingerprint: string;
}

export interface StartupEligibility {
  schemaVersion: 1;
  instanceId: string;
  checkedAtMs: number;
  eligibility: "ready" | "blocked";
  notGuarantee: true;
  checks: StartupEligibilityCheck[];
  receipt: StartupReceipt | null;
  artifactBytesVerified: false;
  limits: { bytesChecked: number; fullReverify: string; note?: string };
}

/** 组件（R2；GET /instances/{id}/components） */
export interface ComponentRecord {
  id: string;
  fileName?: string | null;
  /** Exact backend deployment filename (may intentionally remain V2 after artifact rollback to V1). */
  file?: string | null;
  path?: string | null;
  /** Explicit artifact version when backend provides it; fallback to version. */
  artifactVersion?: string | null;
  /** Explicit deployed filename alias for older/simplified DTOs. */
  deployedFileName?: string | null;
  name?: string | null;
  version?: string | null;
  source?: string | null;
  sha256?: string | null;
  enabled?: boolean;
  type?: string | null;
  kind?: string | null;
  project?: { id?: string | null; slug?: string | null; title?: string | null } | null;
  artifact?: Record<string, unknown> | null;
  history?: unknown[] | null;
  installedAtMs?: number | null;
  restartRequired?: boolean;
  removalRevision?: string;
  removalPending?: boolean;
  [key: string]: unknown;
}

export type AvailableComponentUpdate = {
  componentId: string;
  status: "available";
  currentSha256: string;
  candidate: {
    projectId: string;
    versionId: string;
    version: string;
    publishedAt: string;
    size: number;
    sha512: string;
  };
};

export type ComponentUpdate = AvailableComponentUpdate | {
  componentId: string;
  status: "current" | "unverified" | "unavailable" | "unsupported";
  reason?: "timeout" | "rate-limit" | "network" | "unpublished" | "not-found";
  currentSha256?: string;
};

export interface FabricIssue {
  kind: "missing" | "duplicate" | "client-only" | "breaks" | "version" | "uncertain";
  modId: string;
  dependency?: string;
  required?: string;
  found?: string;
}

export interface FabricAudit {
  scanned: number;
  recognized: number;
  skipped: number;
  nested: number;
  incomplete: boolean;
  issuesTotal: number;
  issues: FabricIssue[];
}

export interface ForgeIssue extends Omit<FabricIssue, "kind"> {
  kind: "missing" | "duplicate" | "breaks" | "version" | "cycle" | "uncertain";
}

export interface ForgeAudit extends Omit<FabricAudit, "nested" | "issues"> {
  declared: number;
  issues: ForgeIssue[];
}

export type MacLibraryGroup = "intelOnly" | "armOnly" | "both" | "uncertain";

export interface MacJar {
  name: string | null;
  group: MacLibraryGroup;
  intel: number;
  arm: number;
  universal: number;
  unknown: number;
  partial: boolean;
}

export interface MacComponentAudit extends Omit<FabricAudit, "nested" | "issues"> {
  totals: Record<MacLibraryGroup, number>;
  issues: MacJar[];
}

export interface PluginIssue {
  kind: "missing" | "duplicate" | "cycle" | "folia" | "uncertain";
  plugin: string;
  dependency?: string;
}

export interface PluginAudit extends Omit<FabricAudit, "nested" | "issues"> {
  issues: PluginIssue[];
}

export interface ComponentsResponse {
  components: ComponentRecord[];
  restartRequired: boolean;
}

export interface ComponentRemovalResponse {
  componentId: string;
  removedAt: string;
  backupPreserved: true;
  restartRequired: boolean;
}

/** POST /api/v1/imports/inspect：预检计划；setup 是可选只读 envelope，不表示 receipt/ready。 */
export interface ImportSetupEnvelope {
  schema: "mc001.import-setup-envelope/v1";
  phase: "pre-commit" | "accepted-not-completed";
  readOnly: true;
  selection: { core?: string | null; mcVersion?: string | null; loader?: string | null; loaderVersion?: string | null };
  installation: {
    status: string;
    receiptPresent: null;
    receiptStateObserved: false;
    lastKnownReceiptPresent: null;
    noReceiptIssuedByImport: boolean;
    targetKind: "unknown-until-commit" | "fresh-instance" | "existing-instance";
    installedBytesVerified: boolean;
  };
  fabricOfflineSetup?: { applicable?: boolean; state?: string; action?: string | null; requiresExplicitAuthorization?: boolean } | null;
  inventory: { status: "plan-only" | "pending-operation" | string; expected?: string; persisted: boolean; readOnly?: boolean; managedComponent?: boolean };
  required?: string[];
  confirmations?: Array<{ code: string; required?: boolean; requiredBeforeStart?: boolean | null; status: string }>;
  claims: { receiptInstalled: null; receiptStateObserved: false; ready: false; started: false; signed?: false; upstreamVerified?: false };
  note?: string;
}

export interface ImportCommitRequest {
  planId: string;
  confirm: true;
  name: string;
  mcVersion?: string;
  core?: string;
  loader?: string;
  loaderVersion?: string;
  port?: number | null;
  autoPort?: true;
  includeOptional?: string[];
  // instanceId intentionally omitted: only a new instance may be created.
}

export interface ImportCommitResponse {
  ok: boolean;
  meta: boolean;
  planId: string;
  operation: OperationRecord;
  setup?: ImportSetupEnvelope | null;
  note?: string;
}

export interface ImportInboxResponse {
  items: string[];
  count: number;
  truncated: boolean;
  skippedUnsafe: number;
  readOnly: true;
  root: "imports";
}

export interface ImportInspectResponse {
  planId: string;
  expiresAt?: string;
  plan: Record<string, unknown>;
  setup?: ImportSetupEnvelope | null;
  meta?: {
    readOnly?: boolean;
    requiresConfirmation?: boolean;
    commitNewInstance?: ImportCommitNewInstanceCapability;
    autoPort?: boolean;
    note?: string;
  } | null;
}

export interface ImportCommitNewInstanceCapability {
  contract: "mc001.import-commit-new-instance/v1";
  version: 1;
  enabled: boolean;
  requiredScopes: string[];
  target: "new-instance-only";
  instanceIdAccepted: false;
  scopedSessionAllowed: false;
  reason: string | null;
}

/** GET /instances/{id}/components/imports/inventory：只读历史导入清单，无 id、无动作。 */
export interface ImportedComponentEntry {
  path: string;
  sha256: string;
  size: number;
  kind: string;
  origin: string;
  managed: false;
}

export interface ImportedComponentInventory {
  status: "manifest-only" | "absent" | "unavailable";
  readOnly: true;
  managed: false;
  archiveSha256: string | null;
  entries: ImportedComponentEntry[];
}

/** 文件列表（GET /instances/{id}/files?path=） */
export interface FileEntry {
  name: string;
  type: "file" | "dir";
  sizeBytes?: number | null;
  mtimeMs?: number | null;
  editable?: boolean;
  mediaType?: string | null;
}

export interface FileListResponse {
  path: string;
  parent: string | null;
  entries: FileEntry[];
}

/** 配置文件（GET/PUT /instances/{id}/config?path=） */
export interface ConfigDocument {
  path: string;
  format?: string;
  raw: string | null;
  etag: string;
  redactedKeys: string[];
  errors: Array<{ line?: number; column?: number; severity?: string; message: string }>;
  restartRequired?: boolean;
}

export interface ServerPropertyDefinition {
  key: string;
  label: string;
  type: "text" | "multiline" | "boolean" | "integer" | "enum";
  options?: Array<{ value: string; label: string }>;
  custom?: boolean;
  min?: number;
  max?: number;
  managed: boolean;
  defaultValue?: string;
}

export interface ServerProperty {
  line: number;
  key: string;
  value: string | null;
  label?: string;
  sensitive: boolean;
  managed: boolean;
}

export interface ServerPropertiesDocument {
  exists: boolean;
  etag: string;
  canEdit: boolean;
  port: number | null;
  properties: ServerProperty[];
  catalog: ServerPropertyDefinition[];
  managedValues: Record<string, string>;
  managedNeedsSync: boolean;
  portEdit?: { etag: string; stopped: boolean };
}

export interface ServerPropertiesPatch {
  port?: number;
  initialize?: boolean;
  syncManaged?: boolean;
  changes?: Array<{ line: number; key: string; value: string | null }>;
  additions?: Array<{ key: string; value: string }>;
}

/** R7 AI 汉化（backend/ai 契约；本地 fixture/stub，无真实外发） */
export interface AiOverlayItem {
  instanceId: string;
  relPath: string;
  keyPath: string;
  original: string;
  translated: string;
  type: string;
  fileHash: string;
  createdAtMs: number;
}

export interface AiOverlayResponse {
  items: AiOverlayItem[];
}

export interface AiPlanRequest {
  instanceId: string;
  relPath: string;
  type: "json" | "text" | "properties" | "yaml" | "toml";
  targetLang: string;
  confirmOutbound: true;
}

export interface AiPlanSegment {
  keyPath: string;
  original: string;
  translated: string;
  cached?: boolean;
  sensitive?: boolean;
}

export interface AiPlanResponse {
  planId: string;
  instanceId: string;
  relPath: string;
  baseHash: string;
  afterHash: string;
  changed: boolean;
  segments: AiPlanSegment[];
  /** 一次性 consent challenge（16B hex）；后续 confirm/apply 必须原样回传，不可缓存复用。 */
  consentChallenge: string;
  preview?: {
    provider?: string | null;
    model?: string | null;
    chars?: number | null;
    maskedTokens?: number | null;
    redactions?: string[] | null;
  } | null;
}

export interface AiConfirmResponse {
  confirmed?: boolean;
  planId?: string;
  [k: string]: unknown;
}

export interface AiApplyResponse {
  applied: boolean;
  instanceId: string;
  relPath: string;
  beforeHash: string;
  afterHash: string;
  runId: string;
}

/** 文本 /ai/apply 的响应形状与文件 apply 不同：不返回 before/after hash。 */
export interface AiTextApplyResponse {
  ok: boolean;
  text: string;
  provider?: string;
}

export interface AiRollbackResponse {
  rolledBack: boolean;
  runId: string;
  instanceId: string;
  relPath: string;
  restoredHash: string;
}

/** 来源搜索（sources 域；搜索不下载/不安装） */
export interface DownloadSource {
  id: string;
  name: string;
  official: boolean;
  kinds: string[];
  hashAlgos: string[];
}

export interface DownloadSourceList {
  sources: DownloadSource[];
  instances: Array<{ id: string; name: string }>;
  nextCursor: string | null;
}

export interface DownloadRecord {
  componentId?: string;
  kind: "core" | "component" | "archive" | "installer";
  name: string;
  source: string | null;
  host: string | null;
  version: string | null;
  size: number | null;
  recordedAtMs: number | null;
  hashes: Partial<Record<"md5" | "sha1" | "sha256" | "sha512", string>>;
  verification: "publisher" | "recorded" | "unverified";
}

export interface InstanceDownloads {
  instanceId: string;
  records: DownloadRecord[];
  truncated: boolean;
  incomplete: boolean;
}

export interface SourceSearchResult {
  id: string;
  slug: string;
  title: string;
  description?: string | null;
  downloads?: number | null;
  follows?: number | null;
  license?: string | null;
  categories?: string[];
  versions?: string[];
}

export interface SourceSearchResponse {
  results: SourceSearchResult[];
  totalHits: number;
  offset: number;
  limit: number;
  source: string;
  note?: string | null;
}

/** 组件安装计划（不自动装依赖；installable=false 时展示 blockers） */
export interface ComponentPlan {
  newProjectOnly?: boolean;
  installable: boolean;
  source: string;
  project?: Record<string, unknown> | null;
  version?: Record<string, unknown> | null;
  file?: Record<string, unknown> | null;
  kind?: string | null;
  blockers: Array<{ code: string; message: string; details?: Record<string, unknown> }>;
  warnings: Array<{ code: string; message: string }>;
  dependencies?: {
    required?: unknown[];
    missing?: unknown[];
    optional?: unknown[];
    incompatible?: unknown[];
    autoInstall?: boolean;
  } | null;
  restartRequired?: boolean;
}

export interface ComponentInstallOperation {
  operation: {
    id: string;
    kind: string;
    state: string;
    instanceId?: string;
    progress?: { phase?: string; done?: number; total?: number; bytes?: number } | null;
    error?: unknown;
    cancellable?: boolean;
  };
}

export interface OperationRecord {
  id: string;
  kind: string;
  state: "running" | "succeeded" | "failed" | "cancelled" | string;
  instanceId?: string;
  progress?: {
    phase?: string; done?: number; total?: number; bytes?: number; fileTotalBytes?: number; attempt?: number;
    /** One-based current input and count. Bytes cover the whole dependency set, including local files. */
    libraryIndex?: number; libraryCount?: number;
    /** Verified private copies. Reused counts only validated cache hits. */
    libraryVerified?: number; libraryReused?: number;
  } | null;
  steps?: Array<{ name: string; state: string }>;
  error?: { code?: string; message?: string } | null;
  cancellable?: boolean;
  /** Sanitized terminal import and managed migration result. */
  result?: { instanceId?: string; migrationId?: string; receiptId?: string } | null;
}

/** R11 迁移候选（GET /instances/{id}/migrations） */
export interface MigrationRecord {
  id: string;
  instanceId: string;
  fromMcVersion?: string | null;
  fromCore?: string | null;
  toMcVersion?: string | null;
  toCore?: string | null;
  state?: string | null;
  trialState?: string | null;
  compatibility?: Record<string, unknown> | null;
  createdAtMs?: number | null;
  updatedAtMs?: number | null;
}

/** Round24 迁移发布状态（只读、DB 元数据；不哈希文件/不暴露路径/不代表可发布）。 */
export interface MigrationPublicationStatus {
  schemaVersion: number;
  instanceId: string;
  migrationId: string;
  status: string;
  reasonCode?: string | null;
  phase?: string | null;
  migrationState?: string | null;
  managed?: {
    action?: string | null;
    postpublishRollback?:
      | { state: "candidate"; expectedReceiptId: string }
      | { state: "unavailable" | "recovery_required" | "complete" };
  } | null;
  checks: Array<{ code: string; ok: boolean; reasonCode?: string | null }>;
  notGuarantee: boolean;
  metadataOnly: boolean;
  summary: {
    readOnly: boolean;
    coreHashed: boolean;
    pathsExposed: boolean;
    diagnosticOnly: boolean;
    publishPermission: boolean;
    notGuarantee: boolean;
    localCoreProof: boolean;
    activeReceiptMatched: boolean;
    trialReady: boolean;
    trialFresh: boolean;
    actionRequired: string | null;
  };
}

/** 存档/备份（R4；仅停服备份，hot 被后端强制关闭） */
export interface WorldRecord {
  id: string;
  relPath: string;
  kind?: string | null;
  levelName?: string | null;
  dataVersion?: number | null;
  versionName?: string | null;
  levelFingerprint?: string | null;
  lastSeenAtMs?: number | null;
  present?: boolean;
}

export type BackupDeleteProtectionReason = "latest" | "pre-restore" | "referenced-by-restore";
export type BackupCategory = "manual" | "scheduled" | "imported" | "pre_restore" | "pre_upgrade" | "post_stop" | "unknown";
export type ScheduledCleanupPolicy = {
  keepLast: number;
  maxAgeMs?: number | null;
  maxTotalBytes?: number | null;
  protectIds?: string[];
};
export interface ScheduledCleanupInput {
  worldId: string;
  policy: ScheduledCleanupPolicy;
}
export interface ScheduledCleanupItem {
  snapshotId: string;
  createdAtMs: number;
  totalBytes: number;
  action: "keep" | "delete";
  reason: "latest" | "referenced-by-restore" | "protected" | "keep-last" | "within-age" | "expired" | "over-capacity" | "excess-count";
}
export interface ScheduledCleanupReview {
  worldId: string;
  evaluatedAtMs: number;
  expiresAtMs: number;
  token: string;
  items: ScheduledCleanupItem[];
}
export interface ScheduledCleanupResult {
  worldId: string;
  deletedIds: string[];
  skipped: { snapshotId: string; code: string }[];
}
export interface BackupHistoryQuery {
  cursor?: string;
  worldId?: string;
  category?: BackupCategory;
  limit?: number;
}

export type RestoreBlocker = "permission" | "stop" | "pending" | "target" | "backup" | "incompatible" | "space" | "space-unknown";
export interface RestoreReviewWorld {
  name: string | null;
  worldVersion: string | null;
  dataVersion: number | null;
  gameVersion: string | null;
  core: { type: string | null; version: string | null; loader: string | null; loaderVersion: string | null };
}
export interface RestoreDifference {
  field: string;
  kind: string | null;
  source: string | number | null;
  target: string | number | null;
}
export interface RestoreSpace {
  requiredBytes: number;
  availableBytes: number;
}
export interface RestoreReview {
  backupId: string;
  source: RestoreReviewWorld & { createdAtMs: number | null; importedAtMs: number | null; sizeBytes: number | null; fileCount: number | null };
  target: RestoreReviewWorld & { worldId: string; folderName?: string | null; present: boolean | null; protectBeforeRestore: boolean | null };
  differences: RestoreDifference[];
  warnings: RestoreDifference[];
  blockers: RestoreBlocker[];
  space: { stage: RestoreSpace; protection: RestoreSpace | null; shared: boolean; enough: boolean } | null;
  mustStop: boolean;
  canRestore: boolean;
  revision: string | null;
}

export interface BackupRecord {
  id: string;
  instanceId?: string;
  worldId?: string | null;
  kind?: string | null;
  category?: BackupCategory;
  state?: string | null;
  createdAtMs?: number | null;
  sizeBytes?: number | null;
  deleteProtection?: { reason: BackupDeleteProtectionReason } | null;
  [k: string]: unknown;
}

/**
 * POST /instances/{id}/backups/{backupId}/verify 的同步响应（设计上无 Operation）。
 * 注意：该 POST 需要 operate 权限；后端可能确保实例存储目录存在，且响应包含 missing/mismatches
 * 文件路径。UI 只展示计数，不渲染这些路径/文件名。
 */
export interface BackupVerifyResult {
  ok: boolean;
  snapshotId?: string;
  instanceId?: string;
  manifestShaMatch?: boolean;
  manifestHashMatch?: boolean;
  dataOk?: boolean;
  checkedCount?: number;
  fileCount?: number;
  missing?: string[];
  mismatches?: Array<{ path?: string; reason?: string; expected?: unknown; actual?: unknown }>;
  manifestHash?: string;
  cloneUsed?: boolean;
  consistency?: string | null;
  sample?: number | null;
}

/** sources core 计划（R5），确认时才下载或准备安装。 */
export interface CoreArtifact {
  url?: string | null;
  fileName?: string | null;
  size?: number | null;
  sha256?: string | null;
  hashes?: Record<string, string> | null;
  license?: string | { spdx?: string; name?: string; redistribution?: string } | null;
  upstream?: { build?: string | number; forge?: string; neoforge?: string; installerVersion?: string } | null;
  [k: string]: unknown;
}

export type LibraryJavaArchitecture = "arm64" | "x86_64";
export interface JavaLibraryOptions {
  provider: string;
  majors: number[];
  architectures: LibraryJavaArchitecture[];
  preferredArchitecture: LibraryJavaArchitecture;
  operationId: string | null;
}
export interface JavaLibraryPlan {
  provider: string;
  major: number;
  architecture: LibraryJavaArchitecture;
  version: string;
  fileName: string;
  sha256: string;
  size: number;
}
export interface CoreLibrarySelection { source: CoreSource; gameVersion: string; build: string }
export interface CoreLibraryPlan extends CoreLibrarySelection { key: string; artifact: CoreArtifact }
export interface CoreLibraryEntry extends CoreLibrarySelection {
  /** An official source was verified on this host. The bytes are checked again before installation. */
  offlineVerifiedAtMs?: number;
  key: string;
  fileName: string;
  size: number;
  sha256: string;
  available: boolean;
}

export interface CorePlan {
  source: string;
  gameVersion: string;
  javaMajor?: number | null;
  loader?: string | { kind: string; version: string } | null;
  artifact: CoreArtifact;
  warnings: Array<{ code?: string; message: string } | string>;
  executable: boolean;
  requiresConfirmation: boolean;
  requiresInstallerTrust?: boolean;
  java?: {
    requiredMajor?: number | null;
    compatible?: boolean | null;
  } | null;
  note?: string | null;
  /** Folia 等核心的元数据；不得据此宣称运行/指标支持。 */
  capabilities?: {
    regionThreading?: boolean;
    pluginCompatibility?: string;
    tpsMsptComparableToPaper?: boolean;
    [k: string]: unknown;
  } | null;
  [k: string]: unknown;
}

export interface CoreInfo {
  source?: string | null;
  gameVersion?: string | null;
  artifact?: CoreArtifact | null;
  launchPlan?: Record<string, unknown> | null;
  installed?: boolean;
  [k: string]: unknown;
}

/** GET /instances/{id}/metrics：process 停服为 null；players/tps/mspt 无来源 null+reason（不显示 0） */
export interface InstanceMetrics {
  instanceId: string;
  sampledAtMs: number;
  process: { cpuPercent?: number | null; rssBytes?: number | null; pid?: number | null; uptimeMs?: number | null } | null;
  disk: { totalBytes: number; freeBytes: number; usedBytes: number } | null;
  players: { online: number | null; max: number | null; reason?: string | null } | null;
  tps: number | null;
  mspt: number | null;
  tpsReason?: string | null;
  msptReason?: string | null;
}

/** DELETE /instances/{id}（admin、仅 stopped；默认数据移到 trash，purgeData=true 才真删） */
export interface DeleteInstanceResult {
  deleted: boolean;
  instanceId: string;
  retainedData?: string | null;
  purged?: boolean;
}

/** 实例存取调度（R4；rrule 仅支持子集；note 明示 fixture-verified、真实 MC save/flush 未验） */
export interface ScheduleRecord {
  id: string;
  instanceId: string;
  kind: "save" | "snapshot";
  rrule: string;
  timezone: string;
  enabled: boolean;
  nextRunAtMs?: number | null;
  lastRunAtMs?: number | null;
  lastResult?: ScheduleRun | null;
  history?: Array<ScheduleRun & { atMs: number }>;
  snapshotOptions?: {
    worldId?: string;
    worldRelPath?: string;
    mode?: "auto" | "hot" | "stopped";
    clone?: boolean;
    retention?: { keepLast?: number; maxAgeMs?: number | null; maxTotalBytes?: number | null; protectIds?: string[] } | null;
  } | null;
  createdAtMs?: number | null;
  updatedAtMs?: number | null;
}

export interface ScheduleRun {
  state: "succeeded" | "failed" | "skipped";
  reason?: string | null;
  errorCode?: string | null;
  snapshotId?: string | null;
  consistency?: string | null;
  retentionSkipped?: number;
}


export type MemoryPreviewItem = {
  instanceId: string;
  status: "fits" | "insufficient-memory" | "java-binding" | "not-stopped";
  mode: "auto" | "manual";
  budgetMiB: number;
  initialMiB: number | null;
  maxMiB: number | null;
  nativeMiB: number | null;
  requestedMiB: number | null;
  shortfallMiB: number | null;
  minimumRequiredMiB: number | null;
  remainingMiB: number;
};

export interface MemoryPreview {
  sampledAtMs: number;
  budget: InstanceMemory["budget"];
  remainingMiB: number;
  items: MemoryPreviewItem[];
  balanced: {
    count: number;
    minimumRequiredMiB: number;
    shortfallMiB: number;
    remainingMiB: number | null;
    items: Array<Omit<InstanceHeapPlan, "mode"> & { instanceId: string; requestedMiB: number }>;
  };
}

export type InstanceMemorySetting =
  | { mode: "auto" }
  | { mode: "manual"; initialMiB: number; maxMiB: number };

interface InstanceHeapPlan {
  mode: "auto" | "manual";
  initialMiB: number;
  maxMiB: number;
  nativeMiB: number;
}

export interface InstanceMemory {
  editable: boolean;
  setting: InstanceMemorySetting;
  limits: { minMiB: number; maxMiB: number };
  budget: { budgetMiB: number; systemReserveMiB: number; otherCommittedMiB: number };
  capacity?: {
    minimumHeapMiB: number;
    preferredHeapMiB: number;
    baseNativeMiB: number;
    maxFittingHeapMiB: number | null;
    minimumRequiredMiB: number;
    requestedMiB: number;
    shortfallMiB: number;
  } | null;
  running: {
    mode: InstanceHeapPlan["mode"] | null;
    initialMiB: number | null;
    maxMiB: number | null;
    rssBytes: number | null;
  } | null;
  recommendation: InstanceHeapPlan | null;
  next: InstanceHeapPlan | null;
  blocked: "java-binding" | "insufficient-memory" | null;
}
