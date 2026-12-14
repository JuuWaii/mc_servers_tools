import { StrictMode, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { deferredPanel } from "./app/deferredPanel";
import "../design/tokens.css";
import "./styles/app.css";

const Console = deferredPanel(() => import("./app/App").then(m => m.App));
const Watch = deferredPanel(() => import("./features/watch/WatchPage").then(m => m.WatchPage));
const Receive = deferredPanel(() => import("./features/pack-receive/ReceiveLink").then(m => m.ReceiveLink));
const PlayerCheck = deferredPanel(() => import("./features/player-check/PlayerCheckPage").then(m => m.PlayerCheckPage));
function subscribe(listener: () => void) {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
}

function entryPage() {
  if (location.hash.startsWith("#check-pack")) return PlayerCheck;
  if (location.hash.startsWith("#get-pack")) return Receive;
  return location.hash === "#watch" ? Watch : Console;
}

function Entry() {
  const Page = useSyncExternalStore(subscribe, entryPage);
  return <Page />;
}

const container = document.getElementById("root");
if (!container) throw new Error("缺少 #root 挂载点");

// Start fetching only the selected entry while React mounts. Guest links
// never warm the authenticated console.
void entryPage().preload();
createRoot(container).render(
  <StrictMode>
    <Entry />
  </StrictMode>,
);
