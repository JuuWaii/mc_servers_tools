// Only a display cue. Actions still use the complete server operation ID.
export function importTaskHint(id: unknown): string {
  return typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
    ? "任务尾号 " + id.slice(-8) : "";
}
