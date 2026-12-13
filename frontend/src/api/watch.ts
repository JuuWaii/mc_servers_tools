export type WatchDuration = 15 | 60 | 720;
export interface IssuedInvitation {
  id: string;
  code: string;
  expiresAtMs: number;
  durationMinutes: WatchDuration;
}
export interface Invitation extends Omit<IssuedInvitation, "code"> {
  instanceIds: string[];
  createdAtMs: number;
  state: "pending" | "active";
}
export interface WatchItem {
  name: string;
  core: string;
  mcVersion: string;
  state: "running" | "starting" | "stopping" | "stopped" | "unknown";
  playersOnline: number | null;
  playersMax: number | null;
  uptimeSeconds: number | null;
  tps: number | null;
}
export interface Snapshot {
  sampledAtMs: number;
  expiresAtMs: number;
  items: WatchItem[];
}

export function normalizeCode(value: string) {
  const code = value.replace(/[\s-]/g, "").toUpperCase();
  return /^[A-F0-9]{16}$/.test(code) ? code : null;
}

export function groupCode(value: string) {
  return value.match(/.{1,4}/g)?.join(" ") ?? "";
}

export type WatchCommand = { kind: "redeem"; code: string } | { kind: "pause" | "resume" | "refresh" };
export type WatchReply =
  | { kind: "started"; expiresAtMs: number }
  | { kind: "snapshot"; snapshot: Snapshot }
  | { kind: "offline"; retrySeconds: number }
  | { kind: "ended"; reason: "expired" | "unavailable" | "denied" | "invalid" | "limited" | "unsafe" };
