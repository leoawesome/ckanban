// Words of "What used the 5 hours" (PlanSessions.tsx). Plain helpers: no React, no DOM.
import type { PlanSessions, PlanUseRest, PlanUseRow } from "../../lib/api/types/usage";
import type { OwnerNames } from "../../hooks/botNames";
import { calendarDays, clock, MONTHS, WEEKDAYS } from "./planRows";

type Session = NonNullable<Extract<PlanSessions, { ready: true }>["session"]>;

/** "Now", "Today", "Yesterday", else "Wed 23 Dec": the day the session started. */
export function sessionDay(s: Session, now = Date.now()): string {
  if (s.current) return "Now";
  const at = new Date(s.start);
  const days = calendarDays(at, now);
  if (days === 0) return "Today";
  if (days === -1) return "Yesterday";
  return `${WEEKDAYS[at.getDay()]} ${at.getDate()} ${MONTHS[at.getMonth()]}`;
}

/** "22:50 to 03:50 · 46% used". */
export const sessionSpan = (s: Session): string =>
  `${clock(new Date(s.start))} to ${clock(new Date(s.end))} · ${Math.round(s.percent)}% used`;

export const rowKey = (r: Pick<PlanUseRow, "kind" | "board" | "id">): string => `${r.kind}:${r.board}:${r.id}`;

export function rowTitle(r: PlanUseRow, names: OwnerNames): string {
  if (r.kind === "chat") return `Quick chat: ${r.title}`;
  if (r.kind === "chatPage") return `Chat with ${(r.bot && names(r.bot, true)) || r.title}`;
  return r.title;
}

/** "Corner bakery · 4 tasks". */
export function rowUnder(r: PlanUseRow): string {
  const tasks = r.parts.filter((p) => !p.own).length;
  return tasks ? `${r.boardName} · ${tasks} ${tasks === 1 ? "task" : "tasks"}` : r.boardName;
}

const REST: Record<PlanUseRest, string> = {
  alerts: "alerts", dreaming: "Dreaming", huddles: "huddles", trials: "test sessions started by tickets",
  deleted: "deleted tickets and chats", terminal: "Claude Code outside the board",
};

/** What "Everything else on this Mac" is made of, biggest first; "" when that isn't known. */
export function restWords(kinds: PlanUseRest[]): string {
  const said = kinds.flatMap((k) => REST[k] ?? []).join(", ");
  return said.charAt(0).toUpperCase() + said.slice(1);
}

/** No row at all: nothing was used, or not on this computer. */
export function noUse(s: Session, machine: string): string {
  if (Math.round(s.percent) > 0) return `Nothing on this ${machine} used these 5 hours. The ${Math.round(s.percent)}% came from another computer or the Claude app.`;
  return s.current ? "Nothing has used these 5 hours yet." : "Nothing used these 5 hours.";
}

/** The estimate, in plain words. */
export function estimateNote(current: boolean): string {
  return "Shares are estimates. Claude gives one number for the whole account, and the board splits it by what each ticket cost."
    + " Use on another computer or in the Claude app is spread over these rows too."
    + (current ? " Work since the last check is counted already, so the rows can add up to a little more than the number above." : "");
}
