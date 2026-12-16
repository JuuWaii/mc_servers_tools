export type InstanceTaskState = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export interface InstanceTask {
  id: string;
  instanceId: string;
  kind: string;
  state: InstanceTaskState;
  phase: string | null;
  progress: { done: number; total: number } | null;
  transfer?: { bytes: number; totalBytes: number | null };
  libraries?: { completed: number; total: number; reused: number };
  errorCode: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface InstanceTaskPage {
  items: InstanceTask[];
  nextCursor: string | null;
}
