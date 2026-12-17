// Words for handing a ticket to another AI (the feature's Paused row, the settings picker's and the confirms' questions). Kept beside limitText.ts and free of api.ts so tests can import it.
import { AI_NAMES, type ProviderId } from "../../lib/models";
import { clockTime } from "./limitText";

/** The parts of GET /handoff these helpers read. */
type Ai = { id: ProviderId; name: string; ready: boolean; atLimit: boolean; resetAt: string | null; current: boolean };
type Info = { uses: { chrome: string | null; connections: boolean }; ais: Ai[] };

export type HandoffChoice = { id: ProviderId; name: string; label: string; disabled: boolean; title: string };

/**
 * One button per AI that is set up, in the server's order (Codex first), leaving out the ticket's own AI and any AI
 * not installed or not signed in. An AI at its limit stays as a button that can't be tapped: "Grok · out until 18:00".
 * short: "On Codex" (the feature's Paused row).
 */
export function handoffChoices(info: Info | null, now = Date.now(), short = false): HandoffChoice[] {
  if (!info) return [];
  return info.ais.filter((a) => a.ready && !a.current).map((a) => {
    const name = a.name || AI_NAMES[a.id];
    if (a.atLimit) {
      const until = a.resetAt ? ` · out until ${clockTime(a.resetAt, now)}` : " · at its limit";
      return { id: a.id, name, label: `${name}${until}`, disabled: true, title: `${name} is at its usage limit${a.resetAt ? ` until ${clockTime(a.resetAt, now)}` : ""}.` };
    }
    return { id: a.id, name, label: short ? `On ${name}` : `Continue on ${name}`, disabled: false,
      title: `Carry on with ${name} now, in a new chat that starts with a summary of the work so far` };
  });
}

/** What the ticket used that the new AI can't: null when nothing (no warning needed). */
export function lostTools(info: Info): string | null {
  const chrome = !!info.uses.chrome;
  const conn = info.uses.connections;
  if (chrome && conn) return "Claude in Chrome or Connections";
  if (chrome) return "Claude in Chrome";
  if (conn) return "Connections";
  return null;
}

/** The warning before handing a ticket that used Chrome or Connections to another AI. */
export function toolsWarning(to: string, lost: string): { title: string; body: string; confirm: string } {
  return {
    title: `${to} can't use ${lost}`,
    body: `This ticket used ${lost}. ${to} can't, so steps that need ${lost.includes(" or ") ? "them" : "it"} will wait for you or be skipped. Carry on with ${to} anyway?`,
    confirm: `Continue on ${to}`,
  };
}

/**
 * The settings picker's ask before changing the AI of a ticket that already has a chat. lost (lostTools): the ticket
 * used Claude in Chrome or Connections, so the same ask also says the new AI can't use them (one confirm, not two).
 */
export function switchAsk(from: ProviderId, to: ProviderId, lost: string | null = null): { title: string; body: string; warn: string | null; confirm: string } {
  const f = AI_NAMES[from];
  const t = AI_NAMES[to];
  return {
    title: `Hand this ticket to ${t}?`,
    body: `${t} can't continue ${f}'s chat. Start a new one with a summary? The old chat stays.`,
    warn: lost ? `This ticket used ${lost}. ${t} can't, so steps that need ${lost.includes(" or ") ? "them" : "it"} will wait for you or be skipped.` : null,
    confirm: `Start on ${t}`,
  };
}

/** A message of an earlier (handed-off) chat as the read-only view shows it: without the run's CKANBAN_RESULT line. */
export const earlierText = (text: string): string => text.replace(/^.*CKANBAN_RESULT:.*$/gm, "").trim();
