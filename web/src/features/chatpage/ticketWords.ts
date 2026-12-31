import { createContext } from "react";
import type { PageChat, PageTicket, PageTicketState } from "../../lib/api";
import type { RunsOn } from "../../lib/api/types/chatpage";
import { followUpLabel } from "../ticket/followUpText";
import { clockTime } from "../usage/limitText";
import { modelWords } from "./modelWords";

/** The list's groups, in order. A ticket that got stuck needs the user as much as one that asks. */
export const GROUPS = [
  { id: "needs", title: "Needs you", states: ["asks", "stuck"] },
  { id: "check", title: "Ready to check", states: ["check"] },
  { id: "working", title: "Working", states: ["working"] },
  // Without what rests at a usage limit (pausedItself); `inGroup` picks them.
  { id: "waiting", title: "Waiting", states: [] },
  { id: "snoozed", title: "Snoozed", states: ["snoozed"] },
  { id: "done", title: "Done today", states: ["done"] },
] as const satisfies readonly { id: string; title: string; states: readonly PageTicketState[] }[];
export type GroupId = (typeof GROUPS)[number]["id"];

/** A ticket's state in the words of a row: "Corner bakery · Needs you". */
export const STATE_WORDS: Record<PageTicketState, string> = {
  asks: "Needs you", stuck: "Stuck", check: "Ready to check", snoozed: "Snoozed", working: "Working", waiting: "Waiting", done: "Done", gone: "Deleted",
};

export function groupOf(state: PageTicketState): GroupId | null {
  return GROUPS.find((g) => (g.states as readonly PageTicketState[]).includes(state))?.id ?? null;
}

/** It rests at a usage limit and goes on by itself: at the end of Working in the list, but it counts nowhere. */
export const pausedItself = (t: Pick<PageTicket, "state" | "rests">): boolean => t.state === "waiting" && !!t.rests?.auto;

/** It comes back by itself at its next check and needs nobody. */
export const checksItself = (t: Pick<PageTicket, "state" | "rests" | "followUp">): boolean => t.state === "waiting" && !!t.followUp && !pausedItself(t);

/** The group a ticket stands in. */
export const inGroup = (t: PageTicket): GroupId | null => (checksItself(t) ? "waiting" : groupOf(t.state));

/** When it checks again, in the words of the card's badge inside a line: "follows up today 16:00", "waits for the board restart". */
export function checkWords(f: NonNullable<PageTicket["followUp"]>, now: number): string {
  const words = followUpLabel(f, new Date(now));
  return words[0].toLowerCase() + words.slice(1);
}

/** Whether a teammate's numbers count a ticket: its chat handed it out, and one that needs the user where its question
 *  stands (`asksIn`). `mates` (for the main one): also when it needs the user and stands with none of these, since its
 *  lines are in the main chat. The list beside the chat goes by this too. */
export const countsFor = (t: PageTicket, by: string, mates?: ReadonlySet<string>): boolean => {
  const needs = inGroup(t) === "needs", at = (needs && t.asksIn) || t.by;
  return at === by || (needs && !!mates && !(at && mates.has(at)));
};

/** How many tickets stand in each group; `by`: only those that count for this teammate (`countsFor`). */
export function countGroups(tickets: PageTicket[], by?: string, mates?: ReadonlySet<string>): Record<GroupId, number> {
  const n: Record<GroupId, number> = { needs: 0, check: 0, working: 0, waiting: 0, snoozed: 0, done: 0 };
  for (const t of tickets) {
    const g = inGroup(t);
    if (g && (by === undefined || countsFor(t, by, mates))) n[g]++;
  }
  return n;
}

/** The tickets this teammate works on right now, on every board: it sits at their desk, whoever handed them out. */
export const worksOn = (tickets: PageTicket[], bot: string): PageTicket[] => tickets.filter((t) => t.state === "working" && t.who === bot);

/** The page's teammates, for the names and models beside a ticket. */
export type Mate = Pick<PageChat, "bot" | "label" | "main"> & { handle?: string; runsOn?: PageChat["runsOn"] | null };
export const MatesContext = createContext<readonly Mate[]>([]);

/** Who is on a ticket, for its row: nothing for the main teammate or the one whose chat it is (`here`), "Olive", or
 *  "Pip on Sonnet 5.6" when it has a model of its own. Who asks without a chat here is named all the same. */
export function rowWho(t: PageTicket, mates: readonly Mate[], here?: string): string | null {
  const m = mates.find((x) => x.bot === t.who);
  if (t.runsOn) return m ? `${m.label} on ${modelWords(t.runsOn)}` : modelWords(t.runsOn);
  if (!m) return t.whoName ?? null;
  return !m.main && m.bot !== here ? m.label : null;
}

/** In this chat (`here`) the row only says who asks: the question stands in that teammate's chat. */
export const asksElsewhere = (t: PageTicket, mates: readonly Mate[], here: string): Mate | null =>
  (t.state === "asks" && t.asksIn && t.asksIn !== here && mates.find((m) => m.bot === t.asksIn)) || null;

/** Over the open ticket: its teammate, and the model that answers there. */
export function openWho(t: PageTicket | undefined, mates: readonly Mate[]): { name: string; model: string | null } | null {
  const m = t && mates.find((x) => x.bot === t.who);
  // The teammate's default is the one of the chats' home board; a ticket's own board can have another.
  const on = t?.runsOn ?? (m?.runsOn?.modelDefault ? { ...m.runsOn, model: null, modelLabel: null } : m?.runsOn);
  return m ? { name: m.label, model: on ? modelWords(on) : null } : null;
}

/** What a usage limit means for it: "Paused until 5:05, goes on by itself", "Limit hit, over at 5:05". Null: no limit, or no time to add. */
function restWords(t: PageTicket): string | null {
  if (!t.rests) return null;
  const until = t.rests.until ? Date.parse(t.rests.until) : NaN, ahead = until > Date.now();
  if (pausedItself(t)) return ahead ? `Paused until ${clockTime(t.rests.until!)}, goes on by itself` : "Paused at a usage limit, goes on by itself";
  return t.state === "stuck" && t.label && !isNaN(until) ? `${t.label}, over ${ahead ? `at ${clockTime(t.rests.until!)}` : "now"}` : null;
}

/** Asks for something to have ready instead of an answer: the row names it (labels from the server's `attention.rs`). */
const HAVE_READY = new Set(["Add keys", "Connect a service"]);
const readyWords = (t: PageTicket): string | null => (t.state === "asks" && t.label && HAVE_READY.has(t.label) ? t.label : null);

/** What it asks, or a finished one's result: its question, or the key or sign-in it waits for. One with only a button to press says why it stopped, and one at a usage limit when that is over. */
export const askWords = (t: PageTicket): string | null => t.ask ?? readyWords(t) ?? restWords(t) ?? (t.answer?.words === false ? t.label : null);

/** `where`: " more on other boards". */
export const needsText = (n: number, where = "") => `${n}${where} ${n === 1 ? "needs" : "need"} you`;
