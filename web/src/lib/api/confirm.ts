// The daemon's "Start anyway?" questions (409 + confirm) and the resend after the answer; kept DOM-free for tests.

/**
 * A question the daemon wants the user to answer before it goes on (e.g. a run and a huddle on the same ticket).
 * "huddle-open" carries the huddle's state (rust/board/crates/data/src/tickets/huddle_gate.rs): working, quiet (nothing open, but
 * not closed), or closeRequested (asked to close; it reaches the UI only while a hand-in waits for a decision).
 */
export interface ServerConfirm {
  kind: string;
  message: string;
  huddleId?: string;
  huddleState?: "working" | "quiet" | "closeRequested";
  /** Why a working huddle holds the start: a helper works (active), only an open finding, or only an unanswered tag. */
  huddleWhy?: "active" | "finding" | "tag";
  handInWaiting?: boolean;
}
/** The user's answer: "anyway" starts alongside, "close" closes the huddle then starts, null is Not now (nothing changes). */
export type ConfirmAnswer = "anyway" | "close" | null;
/** The user answered a ServerConfirm with Not now: nothing changed. Callers treat it as a quiet cancel (no error text). */
export class NotStarted extends Error {
  constructor() { super("Not started."); }
}
/** The question in a 409 body, or null when the body isn't one. */
export function serverConfirmOf(data: unknown): ServerConfirm | null {
  const d = (data ?? {}) as Record<string, unknown>;
  if (typeof d.confirm !== "string") return null;
  const state = d.huddleState;
  return {
    kind: d.confirm,
    message: typeof d.error === "string" ? d.error : "",
    ...(typeof d.huddleId === "string" ? { huddleId: d.huddleId } : {}),
    ...(state === "working" || state === "quiet" || state === "closeRequested" ? { huddleState: state } : {}),
    ...(d.huddleWhy === "active" || d.huddleWhy === "finding" || d.huddleWhy === "tag" ? { huddleWhy: d.huddleWhy } : {}),
    ...(typeof d.handInWaiting === "boolean" ? { handInWaiting: d.handInWaiting } : {}),
  };
}

/** The request body resent after the user's answer (null: nothing is resent). */
export function resendBody(body: object, answer: ConfirmAnswer): object | null {
  if (answer === "close") return { ...body, closeHuddle: true };
  if (answer === "anyway") return { ...body, confirmParallel: true };
  return null;
}

/**
 * A 409 body that asks a question: ask the user, then resend with the answer, or throw NotStarted on Not now.
 * null: the body asks nothing (the caller reports the error as usual).
 */
export async function askAndResend<T>(data: unknown, body: object, ask: (q: ServerConfirm) => Promise<ConfirmAnswer>,
  resend: (body: object) => Promise<T>): Promise<{ value: T } | null> {
  const q = serverConfirmOf(data);
  if (!q) return null;
  const again = resendBody(body, await ask(q));
  if (!again) throw new NotStarted();
  return { value: await resend(again) };
}
