import { StrictMode, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { deferredPanel } from "./app/deferredPanel";
import "../design/tokens.css";
import "./styles/app.css";

const Console = deferredPanel(() => import("./app/App").then(m => m.App));
const Watch = deferredPanel(() => import("./features/watch/WatchPage").then(m => m.WatchPage));
function subscribe(listener: () => void) {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
}

function Entry() {
  const guest = useSyncExternalStore(subscribe, () => location.hash === "#watch");
  return guest ? <Watch /> : <Console />;
}

const container = document.getElementById("root");
if (!container) throw new Error("缺少 #root 挂载点");

createRoot(container).render(
  <StrictMode>
    <Entry />
  </StrictMode>,
);
