// Need me (the Review tile): what kind of wait each card is, and its one button. Pure: no React, no api.ts.
import type { SendCard } from "../../lib/api";
import { CHECK, attentionGoal, runFailed } from "./attentionGoal";

interface Waiting { status?: string; outcome?: string | null; error?: string | null; recovery?: string | null; attention?: { kind: string; label: string; step?: string } | null;
  planReady?: boolean; cardWrite?: { uuid?: string; before?: unknown } | null; session?: { pendingProposalId?: string } | null; }

/**
 * Its newest plan is written into the ticket and only waits for a word: Start work, or a change. An answer in words
 * after it, an Undo or a message from the user, and it is an ordinary reply again.
 */
// Keep in sync with teammates/now.rs plan_ready. Places carry just the result.
const planReady = (t: Waiting): boolean =>
  t.attention?.kind === "reply" && (t.planReady || (!!t.cardWrite?.before && !!t.cardWrite.uuid && t.session?.pendingProposalId === t.cardWrite.uuid));

/**
 * A card in Planning or In Progress that waits for the user while it works or queues (a message to send): it shows the
 * chip and the button it would have in Need me. A stalled run has buttons of its own (StallActions).
 */
export const waitsWhereItWorks = (t: Waiting, column: string): boolean =>
  (column === "planning" || column === "in_progress") && !!t.attention && t.attention.kind !== "stalled";

/** The kind chip in a Need me card's bottom line, its one status ("Review", "Stopped", "Questions", "Failed"…). */
export function needKind(t: Waiting): { text: string; tone: "check" | "plan" | "stop" | "ask" } {
  const kind = t.attention?.kind;
  if (kind === "share") return { text: t.attention!.label, tone: "ask" };
  if (kind === "failed") return { text: "Failed", tone: "stop" };
  if (kind === "stalled") return { text: "Stalled", tone: "stop" };
  if (kind === "limit") return { text: "Limit", tone: "stop" };
  if (kind === "blocked") return { text: "Blocked", tone: "stop" };
  // The user stopped its run: nothing is ready to check. In Done an old outcome says nothing.
  if (t.outcome === "stopped" && t.status !== "done" && (!kind || kind === "review")) return { text: "Stopped", tone: "stop" };
  if (kind === "review" || (t.status === "review" && !kind)) return { text: "Review", tone: "check" };
  const tone = t.status === "planning" || t.planReady ? "plan" : "ask";
  if (kind === "huddle") return { text: "Huddle", tone };
  if (kind === "proposal") return { text: "Proposal", tone };
  if (planReady(t)) return { text: "Plan ready", tone };
  const button = kind === "questions" ? attentionGoal(t.attention)?.button : undefined;
  if (button === CHECK) return { text: t.attention!.label.startsWith("Send") ? "Send?" : t.attention!.label.startsWith("Check") ? "Sent?" : "Not sent", tone };
  // Something else than a form asks (keys, a sign-in, a question in words): the button or the line above says what.
  return { text: button === "Answer questions" ? "Questions" : "Your turn", tone };
}

/**
 * While a message to send is what the ticket asks about: the one its line names, and Check leads to (Chat.tsx). A waiting
 * one, then one that failed, then one with its yes (`first_line` in `send_cards.rs`: change both).
 */
export function namedCard<C extends Pick<SendCard, "state">>(t: Waiting & { sendCards?: C[] }): C | null {
  if (t.attention?.kind !== "questions" || attentionGoal(t.attention)?.button !== CHECK) return null;
  for (const state of ["waiting", "failed", "approved"]) {
    const c = t.sendCards?.find((x) => x.state === state);
    if (c) return c;
  }
  return null;
}

/** A message waits for the user's Send: "To Mei Ling on WhatsApp: Hi Mei Ling, …" for the card's one line. */
export function messageLine(t: Waiting & { sendCards?: Pick<SendCard, "state" | "to" | "where" | "text">[] }): string | null {
  const c = namedCard(t);
  // Only the start shows on the card's one line.
  return c ? `To ${c.to} on ${c.where}: ${c.text.slice(0, 200).replace(/\s+/g, " ")}` : null;
}

/** Shorter words than the open ticket's button, so the button fits beside the teammate and the status. */
const SHORT: Record<string, string> = {
  "Answer questions": "Answer", "See what went wrong": "See why", "See what is needed": "See why",
  "Review proposal": "Review", "Review proposed teammate": "Review", "Review proposed squad": "Review",
  "Review proposed automation": "Review", "Confirm deleting a schedule": "Review", "Review a suggestion for your alerts": "Review",
};

/**
 * The card's one button: Mark done for work that is ready to check (a row click opens it), else what attentionGoal()
 * says the ticket needs ("Answer", "See why"), See plan for a plan that is ready (it opens the ticket, nothing starts
 * from the board), else Open. A failed run's card says why itself: Open.
 */
export function needAction(t: Waiting): { label: string; done: boolean } {
  if (t.attention?.kind === "share") return { label: "Open", done: false };
  if (t.attention?.kind === "review" || (t.status === "review" && !t.attention)) return { label: "Mark done", done: true };
  if (runFailed(t)) return { label: "Open", done: false };
  const goal = attentionGoal(t.attention);
  if (goal) return { label: SHORT[goal.button] ?? goal.button, done: false };
  if (planReady(t)) return { label: "See plan", done: false };
  return { label: t.attention?.kind === "reply" ? "Reply" : "Open", done: false };
}
