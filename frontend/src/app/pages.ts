import type { ApiClient } from "../api/client";
import { deferredPanel } from "./deferredPanel";
import type { Route } from "./router";

// The marketplace stays mounted for background install recovery. These pages
// do not start any data reads until the user actually enters the route.
export const InstancePage = deferredPanel(() => import("../features/instances/InstancePage").then(m => m.InstancePage));
export const LibraryPage = deferredPanel(() => import("../features/library/LibraryPage").then(m => m.LibraryPage));
export const SettingsPage = deferredPanel(() => import("../features/settings/SettingsPage").then(m => m.SettingsPage));
export const TransfersPage = deferredPanel<{ api: ApiClient }>(() => import("../features/transfers/TransfersPage").then(m => m.TransfersPage));
export const AiTranslationPanel = deferredPanel(() => import("../features/ai/AiTranslationPanel").then(m => m.AiTranslationPanel));

const pages = { instance: InstancePage, library: LibraryPage, settings: SettingsPage, transfers: TransfersPage,
  ai: AiTranslationPanel, instances: null, marketplace: null };

export function anticipate(kind: Route["kind"]) {
  const preload = pages[kind]?.preload;
  return { onFocus: preload, onPointerEnter: preload };
}
