import type { InstanceSummary } from "../../api/types";

// Only the summary columns visible to a user, never paths or process details.
export function searchText(text: string): string {
  return text.normalize("NFKC").trim().toLowerCase();
}

export function words(query: string): string[] {
  return searchText(query).split(/\s+/).filter(Boolean);
}

export function coreName(item: InstanceSummary) {
  const type = typeof item.core === "string" ? item.core : item.core.type;
  return type === "neoforge" ? "NeoForge" : type.charAt(0).toUpperCase() + type.slice(1);
}

export function instanceText(item: InstanceSummary) {
  return searchText([item.name, coreName(item), item.mcVersion, item.port].join(" "));
}
