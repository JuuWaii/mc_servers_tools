// Both the waiting list and the importer use exactly the same choice.
// A local archive without selected online files stays out of downloads.
export function selectedPackFiles(plan, optional) {
  if (plan?.format !== "modrinth-mrpack" || !Array.isArray(plan.files)) return [];
  return plan.files.filter(file => file.action === "install" ||
    (file.action === "optional" && optional.has(file.path)));
}

// Only public version information enters the queue. In particular, never
// use an archive filename, target instance name or mod path as a label.
export function packTitle(plan) {
  const game = plan?.game?.minecraft;
  if (typeof game !== "string" || !/^\d{1,4}\.\d{1,3}(?:\.\d{1,3})?$/.test(game)) return null;
  const labels = { "fabric-loader": "Fabric", forge: "Forge", neoforge: "NeoForge", "quilt-loader": "Quilt" };
  const loader = plan?.loader?.kind;
  return (typeof loader === "string" && Object.hasOwn(labels, loader) ? labels[loader] : "Minecraft") + " " + game;
}
