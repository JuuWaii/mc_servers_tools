export interface PlayerRoster {
  sampledAtMs: number;
  online: number | null;
  max: number | null;
  players: string[] | null;
  reason: "not-running" | "hot-backup" | "roster-unavailable" | null;
  canOperate: boolean;
}

export type PlayerAction = "op" | "deop" | "ban" | "pardon" | "kick";
export interface PlayerActionInput {
  action: PlayerAction;
  player: string;
  reason?: string;
}
