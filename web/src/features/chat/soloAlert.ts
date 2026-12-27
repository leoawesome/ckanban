import type { AlertCard } from "../../lib/api";
import { chatHash } from "../../app/hash";
import { openBrowsers } from "../browsers/BrowserChoice";
import { automationHash } from "../schedules/automations";

/**
 * What the main button of an alert about no ticket does: a visit's sign-in opens the teammate's chat, where its line
 * has the button; a logged-out browser opens Browsers, an automation opens
 * itself. null: nothing to open (a practice alert, or one from before it said what it is about).
 */
export function soloAction(a: Pick<AlertCard, "signIn" | "automation">): { label: string; run: () => void } | null {
  const { automation } = a;
  if (automation) return { label: "Open automation", run: () => { location.hash = automationHash(automation.board, automation.loopId); } };
  const bot = a.signIn?.chat;
  if (bot) return { label: "Open chat", run: () => { location.hash = chatHash({ bot, ticket: null }); } };
  return a.signIn ? { label: "Sign in", run: openBrowsers } : null;
}
