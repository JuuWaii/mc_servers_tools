import type { ApiClient } from "../api/client";
import { deferredPanel } from "./deferredPanel";
import type { Route } from "./router";

// Mount the marketplace on its first visit, then keep its search, scroll and
// in-flight install receipts alive across routes until the session changes.
export const MarketplacePage = deferredPanel(
  () => import("../features/marketplace/MarketplacePage").then(m => m.MarketplacePage),
  props => props.active !== false,
);
export const InstancePage = deferredPanel(() => import("../features/instances/InstancePage").then(m => m.InstancePage));
export const LibraryPage = deferredPanel(() => import("../features/library/LibraryPage").then(m => m.LibraryPage));
export const SettingsPage = deferredPanel(() => import("../features/settings/SettingsPage").then(m => m.SettingsPage));
export const TransfersPage = deferredPanel<{ api: ApiClient; packReuse?: boolean }>(() => import("../features/transfers/TransfersPage").then(m => m.TransfersPage));
export const AiTranslationPanel = deferredPanel(() => import("../features/ai/AiTranslationPanel").then(m => m.AiTranslationPanel));

const pages = { instance: InstancePage, library: LibraryPage, settings: SettingsPage, transfers: TransfersPage,
  ai: AiTranslationPanel, instances: null, marketplace: MarketplacePage };

export function anticipate(kind: Route["kind"]) {
  const preload = pages[kind]?.preload;
  return { onFocus: preload, onPointerEnter: preload };
}
