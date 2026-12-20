// Need me (the Review tile): what kind of wait each card is, and its one button. Pure: no React, no api.ts.
import { attentionGoal } from "./attentionGoal";

interface Waiting { status: string; attention?: { kind: string; label: string } | null; capHit?: unknown }

/** The small kind chip under a Need me card's title ("Review", "Planning", "Failed"…). */
export function needKind(t: Waiting): { text: string; tone: "check" | "plan" | "stop" | "ask" } {
  const kind = t.attention?.kind;
  if (kind === "failed") return { text: "Failed", tone: "stop" };
  if (kind === "stalled") return { text: "Stalled", tone: "stop" };
  if (kind === "limit") return { text: "Limit", tone: "stop" };
  if (kind === "blocked") return { text: "Blocked", tone: "stop" };
  if (t.status === "planning") return { text: "Planning", tone: "plan" };
  if (kind === "review" || (t.status === "review" && !kind)) return { text: "Review", tone: "check" };
  if (kind === "huddle") return { text: "Huddle", tone: "ask" };
  if (kind === "proposal") return { text: "Proposal", tone: "ask" };
  return { text: kind === "questions" || kind === "reply" ? "Question" : "Your turn", tone: "ask" };
}

/**
 * The card's one button: Mark done for work that is ready to check (a row click opens it), else what attentionGoal()
 * says the ticket needs ("Answer questions", "See what went wrong"), else Open.
 */
export function needAction(t: Waiting): { label: string; done: boolean } {
  if (t.attention?.kind === "review" || (t.status === "review" && !t.attention)) return { label: "Mark done", done: true };
  const goal = attentionGoal(t.attention, t);
  if (goal) return { label: goal.button, done: false };
  return { label: t.attention?.kind === "reply" ? "Reply" : "Open", done: false };
}
