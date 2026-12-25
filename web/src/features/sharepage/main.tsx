// The page of someone a ticket was shared with: /t/<share id>#<secret> at the shared address (web/share.html). Nothing
// of the board's own app loads here, and no service worker: this address belongs to the share, not to an installed app.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../../app/styles.css";
import { initTheme } from "../../app/theme";
import { shareSid } from "../../lib/shareMode";
import { SharePage } from "./SharePage";

initTheme();
// The same link opened again in this tab only changes the part after "#".
addEventListener("hashchange", () => { if (location.hash) location.reload(); });

createRoot(document.getElementById("root")!).render(<StrictMode><SharePage sid={shareSid() ?? ""} /></StrictMode>);
