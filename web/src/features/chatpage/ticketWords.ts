import type { PageTicket, PageTicketState } from "../../lib/api";

/** The list's groups, in order. A ticket that got stuck needs the user as much as one that asks. */
export const GROUPS = [
  { id: "needs", title: "Needs you", states: ["asks", "stuck"] },
  { id: "check", title: "Ready to check", states: ["check"] },
  { id: "working", title: "Working", states: ["working"] },
  { id: "done", title: "Done today", states: ["done"] },
] as const satisfies readonly { id: string; title: string; states: readonly PageTicketState[] }[];
export type GroupId = (typeof GROUPS)[number]["id"];

/** A ticket's state in the words of a row: "Corner bakery · Needs you". */
export const STATE_WORDS: Record<PageTicketState, string> = {
  asks: "Needs you", stuck: "Stuck", check: "Ready to check", working: "Working", waiting: "Waiting", done: "Done", gone: "Deleted",
};

export function groupOf(state: PageTicketState): GroupId | null {
  return GROUPS.find((g) => (g.states as readonly PageTicketState[]).includes(state))?.id ?? null;
}

/** How many tickets stand in each group; `by`: only those handed out by this teammate's chat. */
export function countGroups(tickets: PageTicket[], by?: string): Record<GroupId, number> {
  const n: Record<GroupId, number> = { needs: 0, check: 0, working: 0, done: 0 };
  for (const t of tickets) {
    const g = groupOf(t.state);
    if (g && (by === undefined || t.by === by)) n[g]++;
  }
  return n;
}

export const needsText = (n: number) => `${n} ${n === 1 ? "needs" : "need"} you`;
