import { createRoot } from "react-dom/client";
import "../design/tokens.css";
import "./offline-player.css";
import { DownloadPage } from "./features/player-download/DownloadPage";

const mode = matchMedia("(prefers-color-scheme: dark)");
const apply = () => { document.documentElement.dataset.theme = mode.matches ? "dark" : "light"; };
mode.addEventListener("change", apply);
apply();
createRoot(document.getElementById("root")!).render(<DownloadPage />);
