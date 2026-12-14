import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../design/tokens.css";
import "./styles/app.css";
import { ReceivePage } from "./features/pack-receive/ReceivePage";

// Never load or route to the authenticated console in this document.
if (!location.hash && !location.search) history.replaceState(null, "", location.pathname + "#get-pack");
createRoot(document.getElementById("root")!).render(<StrictMode><ReceivePage /></StrictMode>);
