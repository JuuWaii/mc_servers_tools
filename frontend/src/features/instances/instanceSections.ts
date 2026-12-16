export const SECTION_TARGETS = {
  prepare: "instance-prepare-title",
  core: "instance-core-title",
  java: "instance-java-title",
  memory: "instance-memory-fold",
  client: "instance-client-title",
  players: "online-players-title",
  logs: "instance-logs-title",
};

export function reveal(id: string) {
  const node = document.getElementById(id);
  if (!node) return;
  const container = node.closest("details");
  if (container) container.open = true;
  node.focus({ preventScroll: true });
  node.scrollIntoView?.({ block: id === SECTION_TARGETS.core ? "start" : "nearest" });
}
