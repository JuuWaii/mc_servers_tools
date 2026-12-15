import { useEffect, useMemo, type PointerEvent, type ReactNode } from "react";
import type { ApiClient, ApiClientOptions } from "../api/client";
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

// Load the management API alongside the first destination. Only code is
// shared across logins. The live client belongs to the authenticated shell.
type FeatureProps = {
  kind: Route["kind"];
  options: ApiClientOptions;
  children: (api: ApiClient) => ReactNode;
};
export const FeatureClient = deferredPanel<FeatureProps>(async () => {
  const { ApiClient } = await import("../api/client");
  return function Ready({ options, children }) {
    const api = useMemo(() => new ApiClient(options), [options]);
    return children(api);
  };
}, props => props.kind !== "instances");

function prepare(page: { preload: () => Promise<void> }) {
  // Crossing a sidebar or scrolling past a fleet row shouldn't import a
  // whole workspace. Share one short hover delay per destination, never per
  // row. Press, keyboard focus and direct navigation bypass the delay.
  let timer: number | undefined;
  function cancel() {
    if (timer === undefined) return;
    window.clearTimeout(timer);
    timer = undefined;
    document.removeEventListener("visibilitychange", cancel);
  }
  function preload() {
    cancel();
    void FeatureClient.preload();
    void page.preload();
  }
  function hover({ currentTarget, pointerType }: PointerEvent<HTMLElement>) {
    cancel();
    if (pointerType === "touch" || document.hidden) return;
    document.addEventListener("visibilitychange", cancel);
    timer = window.setTimeout(() => {
      cancel();
      if (currentTarget.isConnected && !document.hidden) preload();
    }, 120);
  }
  function press({ pointerType, button }: PointerEvent<HTMLElement>) {
    if (pointerType !== "touch" && button === 0) preload();
  }
  return { preload, handlers: {
    onFocus: preload, onPointerDown: press, onPointerEnter: hover, onPointerLeave: cancel, onPointerCancel: cancel,
  } };
}

// Stable handlers for repeated fleet rows. Direct links and keyboard
// navigation also start both chunks together, even without a hover.
const preparePage = {
  instance: prepare(InstancePage), library: prepare(LibraryPage), settings: prepare(SettingsPage),
  transfers: prepare(TransfersPage), ai: prepare(AiTranslationPanel), instances: undefined,
  marketplace: prepare(MarketplacePage),
};

export function usePageCode(kind: Route["kind"]) {
  useEffect(() => { preparePage[kind]?.preload(); }, [kind]);
}

export function anticipate(kind: Route["kind"]) {
  return preparePage[kind]?.handlers;
}
