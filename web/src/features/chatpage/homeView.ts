import { useMemo, useState } from "react";
import type { PageChat, PageQuestion, PageTicket } from "../../lib/api";
import { asking, viewedQuestions } from "./useQuestions";
import { countGroups, countsFor, needsText, pausedItself, inGroup } from "./ticketWords";

/** What the list shows while a teammate with a home board is open: what belongs to it, or (`all`) every board's tickets. */
export interface HomeView {
  bot: string;
  label: string;
  board: { slug: string; name: string };
  /** For the main one: everybody in the list (`countsFor`). */
  mates?: ReadonlySet<string>;
  all: boolean;
  setAll: (all: boolean) => void;
}

/** The open chat's view; null without a home board: the list then has every board, as `ALL`. Another chat starts on its own list again. */
export function useHomeView(chat: PageChat | null, chats: PageChat[]): HomeView | null {
  const bot = chat?.bot ?? null;
  const [at, setAt] = useState({ bot, all: false });
  if (at.bot !== bot) setAt({ bot, all: false });
  const all = at.bot === bot && at.all;
  return useMemo(() => (chat?.homeBoard ? {
    bot: chat.bot, label: chat.label, board: chat.homeBoard, all,
    mates: chat.main ? new Set(chats.map((c) => c.bot)) : undefined,
    setAll: (next: boolean) => setAt({ bot: chat.bot, all: next }),
  } : null), [chat, chats, all]);
}

export const ALL = "All tickets";
export const listTitle = (view: HomeView | null | undefined) => (view && !view.all ? view.board.name : ALL);

/** The teammate's own list: its home board, and from other boards what its chat handed out or its "needs you" counts. Not
 *  everything it works on: a default teammate would bring back all boards. */
export const inView = (t: PageTicket, v: HomeView) => t.board === v.board.slug || t.by === v.bot || countsFor(t, v.bot, v.mates);
export const viewed = (tickets: PageTicket[], view: HomeView | null | undefined) => (view && !view.all ? tickets.filter((t) => inView(t, view)) : tickets);

/** Under the heading, only while the list has such tickets. */
export function startedElsewhere(tickets: PageTicket[] | null, view: HomeView | null | undefined): string | null {
  if (!view || view.all || !tickets?.some((t) => t.by === view.bot && t.board !== view.board.slug && (inGroup(t) || pausedItself(t)))) return null;
  return `and what ${view.label} started on other boards`;
}

/** The line that changes between the two lists. `needs`: how many tickets and questions that aren't in the first list need the user. */
export function otherLine(tickets: PageTicket[], view: HomeView, questions: PageQuestion[] = []): { needs: number; text: string } {
  if (view.all) return { needs: 0, text: `Back to ${view.board.name}` };
  const here = countGroups(viewed(tickets, view)).needs + asking(viewedQuestions(questions, view)).length;
  const needs = countGroups(tickets).needs + asking(questions).length - here;
  return { needs, text: needs ? needsText(needs, `${here ? " more" : ""} on other boards`) : "Show all boards" };
}
