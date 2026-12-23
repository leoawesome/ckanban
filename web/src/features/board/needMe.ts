// Need me (the Review tile): what kind of wait each card is, and its one button. Pure: no React, no api.ts.
import { attentionGoal } from "./attentionGoal";

interface Waiting { status: string; attention?: { kind: string; label: string } | null; }

/** The kind chip in a Need me card's bottom line, its one status ("Review", "Questions", "Failed"…). */
export function needKind(t: Waiting): { text: string; tone: "check" | "plan" | "stop" | "ask" } {
  const kind = t.attention?.kind;
  if (kind === "failed") return { text: "Failed", tone: "stop" };
  if (kind === "stalled") return { text: "Stalled", tone: "stop" };
  if (kind === "limit") return { text: "Limit", tone: "stop" };
  if (kind === "blocked") return { text: "Blocked", tone: "stop" };
  if (kind === "review" || (t.status === "review" && !kind)) return { text: "Review", tone: "check" };
  const tone = t.status === "planning" ? "plan" : "ask";
  if (kind === "huddle") return { text: "Huddle", tone };
  if (kind === "proposal") return { text: "Proposal", tone };
  // Something else than a form asks (keys, a sign-in, a question in words): the button or the line above says what.
  return { text: kind === "questions" && attentionGoal(t.attention)?.button === "Answer questions" ? "Questions" : "Your turn", tone };
}

/** Shorter words than the open ticket's button, so the button fits beside the teammate and the status. */
const SHORT: Record<string, string> = { "Answer questions": "Answer", "See what went wrong": "See why", "See what is needed": "See why" };

/**
 * The card's one button: Mark done for work that is ready to check (a row click opens it), else what attentionGoal()
 * says the ticket needs ("Answer", "See why"), else Open.
 */
export function needAction(t: Waiting): { label: string; done: boolean } {
  if (t.attention?.kind === "review" || (t.status === "review" && !t.attention)) return { label: "Mark done", done: true };
  const goal = attentionGoal(t.attention);
  if (goal) return { label: SHORT[goal.button] ?? goal.button, done: false };
  return { label: t.attention?.kind === "reply" ? "Reply" : "Open", done: false };
}
