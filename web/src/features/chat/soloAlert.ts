import type { AlertCard } from "../../lib/api";
import { openBrowsers } from "../browsers/BrowserChoice";
import { automationHash } from "../schedules/automations";

/**
 * What the main button of an alert about no ticket does: a logged-out browser opens Browsers, an automation opens
 * itself. null: nothing to open (a practice alert, or one from before it said what it is about).
 */
export function soloAction(a: Pick<AlertCard, "signIn" | "automation">): { label: string; run: () => void } | null {
  const { automation } = a;
  if (automation) return { label: "Open automation", run: () => { location.hash = automationHash(automation.board, automation.loopId); } };
  return a.signIn ? { label: "Sign in", run: openBrowsers } : null;
}
