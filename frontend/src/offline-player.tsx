import { createRoot } from "react-dom/client";
import "../design/tokens.css";
import "./offline-player.css";
import { isSummaryDownload } from "./features/player-check/summaryFile";
import { PlayerCheckPage } from "./features/player-check/PlayerCheckPage";

// The saved document has no router, sign-in flow or API client. CSP blocks
// resource loads but does not prevent a normal link from leaving the file.
function keepLocal(event: MouseEvent) {
  const link = event.target instanceof Element && event.target.closest("a[href]");
  if (link && !isSummaryDownload(link) && !link.getAttribute("href")?.startsWith("#")) event.preventDefault();
}
document.addEventListener("click", keepLocal, true);
document.addEventListener("auxclick", keepLocal, true);

createRoot(document.getElementById("root")!).render(<PlayerCheckPage offline />);
