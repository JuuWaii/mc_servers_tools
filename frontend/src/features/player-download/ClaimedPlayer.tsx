import { useLayoutEffect, useRef, useState } from "react";
import type { PlayerManifest } from "../client-pack/verify";
import { isClaimView, openClaim, requestPack } from "./claim";
import { DownloadPage } from "./DownloadPage";

export function ClaimedPlayer() {
  const [pack, setPack] = useState<PlayerManifest>();
  const channel = useRef<MessagePort | null>(null);
  useLayoutEffect(() => {
    if (!isClaimView(window)) return;
    // The parent has a normal, fixed origin. Transfer a capability to it,
    // never a manifest via window messaging or an address.
    const { port1, port2 } = new MessageChannel();
    const controller = new AbortController();
    channel.current = port1;
    function release() {
      controller.abort();
      port1.onmessage = null;
      port1.close();
      channel.current = null;
    }
    port1.onmessage = async event => {
      port1.onmessage = null;
      try {
        const manifest = await openClaim(event.data, controller.signal);
        if (controller.signal.aborted) return;
        setPack(manifest);
        port1.postMessage("loaded");
      } catch {
        if (!controller.signal.aborted) port1.postMessage("failed");
      }
    };
    const hide = () => { release(); setPack(undefined); };
    window.addEventListener("pagehide", hide);
    window.parent.postMessage(requestPack, new URL(location.href).origin, [port2]);
    return () => {
      window.removeEventListener("pagehide", hide);
      release();
    };
  }, []);
  if (!pack) return null;
  return <DownloadPage initialManifest={pack}
    onBatchChange={active => channel.current?.postMessage(active ? "pending" : "idle")} />;
}
