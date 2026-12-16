export type Parallelism = 1 | 2 | 4;
export type TransferState = "preparing" | "waiting" | "queued" | "downloading" | "retrying" |
  "paused" | "verifying" | "processing" | "failed" | "cancelled" | "succeeded";

export interface PackProgress {
  completed: number;
  total: number;
  verifiedBytes: number;
  receivedBytes: number;
  totalBytes: number | null;
  /** Concurrent files reported for this group, independent of range connections. */
  parallelFiles?: number;
  reusedFiles?: number;
  reusedBytes?: number;
}

export interface PackCache {
  enabled: boolean;
  available: boolean;
  bytes: number;
  files: number;
  limitBytes: number;
  limitFiles: number;
  retentionHours: number;
}

export interface Transfer {
  id: string;
  kind: string;
  instanceId: string | null;
  instanceName: string | null;
  label: string | null;
  createdAtMs: number;
  updatedAtMs: number;
  /** Download body bytes in this operation. Independent of logical file progress. */
  receivedBytes?: number;
  /** Received bytes written from an interrupted quota wait during a short retry. */
  retryWrittenBytes?: number;
  /** Newly assigned tail subranges over this operation. Not a connection or success count. */
  reassignedSegments?: number;
  /** Already in receivedBytes. Excess read on the donor side of a segment handoff. */
  handoffOverlapBytes?: number;
  /** Monotonic operation time, including queue time and pauses. */
  elapsedMs?: number;
  state: TransferState;
  phase: string | null;
  errorCode: string | null;
  bytes: number;
  total: number | null;
  queuePosition?: number;
  /** Final on-disk digest pass only. A full count doesn't imply a verified file. */
  verification?: { checkedBytes: number; totalBytes: number };
  /** Optional samples, ordered by offset. Not resumable handles or URLs. */
  segments?: { size: number; bytes: number; active: boolean }[];
  /** In-flight files only. index is one-based within this list, not a path or a media ID. */
  parallelProgress?: { index: number; bytes: number; total: number; attempt: number }[];
  pack?: PackProgress;
  libraries?: PackProgress;
  libraryRate?: Transfer["packRate"];
  packRate?: { speed: number; eta: number | null; meter: "starting" | "active" | "stalled" };
  files: { completed: number; total: number } | null;
  attempt: number;
  /** Server's monotonic delay at sampling time, not a browser retry instruction. */
  retryInMs?: number;
  retryReason?: "rate-limit" | "unavailable" | "network";
  speed: number;
  meter?: "starting" | "active" | "stalled" | null;
  eta: number | null;
  connections: number;
  /** Only validated ranges. Pending excludes every already assigned piece. */
  liveParallelism?: { target: Parallelism; pending: number };
  resumedBytes: number;
  /** Current paused file only. A saved checkpoint can include writes completed after the progress bar froze. */
  pauseCheckpoint?: { state: "saving" | "unavailable" } | { state: "saved"; bytes: number };
  /** Only present after an observed slow range was reconnected. */
  slowRestarts?: number;
  /** Identifies one live, replaceable response. Never carry this value to another segment. */
  reconnectRevision?: number;
  /** A live, local-only preference. Independent from the queue position. */
  bandwidthPreference?: { revision: number; preferred: boolean };
  manualRestarts?: number;
  fallback: "range" | "limit" | "network" | null;
  cancellable: boolean;
  pausable: boolean;
  batchPaused?: boolean;
  resumable: boolean;
}

export interface DailyLimit {
  start: string;
  end: string;
  limitKiBps: number;
}

export interface SavedTransfer extends Pick<Transfer, "kind" | "id" | "instanceId" | "instanceName" |
  "createdAtMs" | "updatedAtMs" | "receivedBytes" | "elapsedMs"> {
  state: "succeeded" | "cancelled" | "failed";
  selection?: { source: "mojang" | "paper" | "folia"; gameVersion: string; build: string } |
    { major: number; architecture: "arm64" | "x86_64"; version: string };
  label?: string | null;
  resumedBytes?: number;
}

export interface SavedTransferList {
  enabled: boolean;
  items: SavedTransfer[];
}

export interface TransferList {
  canCheckSources?: true;
  canManageHistory?: true;
  items: Transfer[];
  canConfigure: boolean;
  // Absent when connected to an older backend.
  limitKiBps?: number;
  // Only global administrators receive the game policy and its live effect.
  gameLimitKiBps?: number;
  effectiveLimitKiBps?: number;
  limitReason?: "disabled" | "idle" | "normal" | "game" | "daily";
  // Times belong to the server managing this queue. null = explicitly off.
  dailyLimit?: DailyLimit | null;
  dailyLimitActive?: boolean;
  serverTime?: string;
  serverTimeZone?: string;
  canControlQueue?: boolean;
  canManagePartials?: boolean;
  canPrioritize?: true;
  canAdjustParallelism?: true;
  resumable: boolean;
  parallelism: Parallelism;
}

/** A version of an unclaimed partial, never an operation or a download source. */
export interface PartialItem {
  id: string;
  kind: string | null;
  resumeKind?: "java" | "core";
  label: string | null;
  bytes: number;
  total: number;
  lastWriteMs: number;
  expiresAtMs: number;
  extended?: true;
}

export interface PartialList {
  canExtend?: true;
  /** Free on the download volume, less outstanding segmented transfers at sample time. */
  availableBytes?: number;
  items: PartialItem[];
  sampledAtMs: number;
}

export type ResumePlan = {
  id: string;
  bytes: number;
  total: number;
  expiresAtMs: number;
  fingerprint: string;
  algorithm: "sha512" | "sha256" | "sha1";
  digest: string;
} & (
  | { kind: "java"; java: { major: number; architecture: "arm64" | "x86_64"; version: string }; core?: never }
  | { kind: "core"; core: { source: string; gameVersion: string; build: string }; java?: never }
);
