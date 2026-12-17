import { ASKED_IN_WORDS } from "../board/attentionGoal";

/** What the strip above the message box shows (ComposerStrip.tsx). Pure, so it can be tested without a browser. */

/** Claude needs the user: what the amber bar says under "Claude needs you", and what its Answer button leads to. */
export type NeedsYou = { detail: string; to: "form" | "chat" };

/**
 * The amber "Claude needs you" bar, or null. It shows only while nothing is on its way (Claude isn't working, stopping
 * or writing a reply) and either a questions form waits in this chat (openQuestions) or the board says the ticket waits
 * on the user for this chat: Claude asked something (attention "questions": questions, keys, a service to connect, or
 * a question in its words) or its run ended blocked on the user (attention "blocked", not a stuck plan or a missed
 * follow-up, which live elsewhere). A main ticket's attention that comes from one of its tasks (att.step) is the
 * tasks' own ("N waiting on you" covers it).
 */
export function needsYou(o: {
  busy: boolean;
  openQuestions: number | null;
  att: { kind: string; label: string; step?: string } | null | undefined;
}): NeedsYou | null {
  if (o.busy) return null;
  if (o.openQuestions) return { detail: `${o.openQuestions} question${o.openQuestions > 1 ? "s" : ""} for you`, to: "form" };
  const a = o.att;
  if (!a || a.step) return null;
  if (a.kind === "questions") {
    if (ASKED_IN_WORDS.has(a.label)) return { detail: "It asked you something", to: "chat" };
    return { detail: a.label, to: "chat" };
  }
  if (a.kind === "blocked" && a.label !== "Plan stuck" && a.label !== "Missed follow-up") {
    return { detail: a.label === "Blocked" ? "It can't go on without your answer" : a.label, to: "chat" };
  }
  return null;
}

/**
 * The docked fox row: while Claude works and its live line (the typing bubble) is out of view. When it shows, the
 * floating jump-down button doesn't (it would do the same thing).
 */
export const dockShown = (o: { working: boolean; hasLiveLine: boolean; liveInView: boolean }) =>
  o.working && o.hasLiveLine && !o.liveInView;
