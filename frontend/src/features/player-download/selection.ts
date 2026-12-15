import type { ExpectedMod, PlayerManifest } from "../client-pack/verify";
import { MAX_BATCH_BYTES } from "./engine";

export const FILES_PER_PAGE = 10;
export const BATCH_TARGETS = Object.freeze([128, 64, 32, 8] as const);
export type BatchTarget = typeof BATCH_TARGETS[number];

export function size(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + " KiB";
  return (bytes / (1024 ** 2)).toFixed(1) + " MiB";
}

export function describe(plan: PlayerManifest) {
  const loaders: Record<string, string> = { "fabric-loader": "Fabric", forge: "Forge", neoforge: "NeoForge" };
  const loader = Object.keys(plan.dependencies).find(key => Object.hasOwn(loaders, key));
  const name = loader ? loaders[loader] + " " + plan.dependencies[loader] : "原版";
  return "Minecraft " + plan.dependencies.minecraft + " · " + name;
}

// Keep manifest order and finish one archive before holding data for the
// next one. A selection never silently expands to optional or oversized files.
export function planBatches(mods: ExpectedMod[], selected: ReadonlySet<string>, target: BatchTarget = 128) {
  const limit = BATCH_TARGETS.includes(target) ? target * 1024 ** 2 : MAX_BATCH_BYTES;
  const groups: ExpectedMod[][] = [];
  let group: ExpectedMod[] = [], bytes = 0, total = 0;
  for (const mod of mods) {
    if (!selected.has(mod.project) || mod.size > MAX_BATCH_BYTES) continue;
    // A JAR is indivisible. Allow it to exceed the user's soft target in
    // its own ZIP, but never exceed the hard limit or emit an empty batch.
    if (group.length && mod.size > limit - bytes) {
      groups.push(group);
      group = [];
      bytes = 0;
    }
    group.push(mod);
    bytes += mod.size;
    total += mod.size;
  }
  if (group.length) groups.push(group);
  return { groups, total };
}

export function choose(mods: ExpectedMod[], matched: ReadonlySet<string>, optional: boolean) {
  return new Set(mods.filter(mod => mod.size <= MAX_BATCH_BYTES && !matched.has(mod.project) &&
    (optional || mod.client === "required")).map(mod => mod.project));
}
