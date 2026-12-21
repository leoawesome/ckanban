// Which chat bubble shows a message the user just sent (kept DOM-free so the root typecheck and tests can import it).

/** A sent message not yet in the session file. steer: sent while Claude was working. */
/** seen: a queued message Claude has taken, kept until the session file shows it ("Seen by Claude" under it).
 *  sent: the board took it (the send call returned) and kept no queued copy of it. */
export interface Pending { text: string; steer: boolean; seen?: boolean; sent?: boolean }

/** Claude has the message: it read it from the queue, or the board took it while a run goes (that run got it before it
 *  started thinking). "Sending…" shows only until then; the bubble then says "Seen by Claude". */
export const handedOver = (p: Pending, running: boolean) => !!p.seen || (!!p.sent && running);
/** The fields used here of api.ts's QueuedMessage. */
interface Queued { text: string; state: "queued" | "unsent" | "held"; peer?: boolean; from?: unknown; automation?: unknown; outside?: unknown; boardResume?: boolean }
/** The fields used here of api.ts's SessionEntry. */
interface Entry { role: "user" | "assistant"; text: string; at: string }

// Image links reach the session as local file paths, so compare by file name.
export const norm = (s: string) => s.trim().replace(/\S*\/attachments\/([0-9a-f]{32}\.\w+)/g, "$1");

/** The message that started Claude's reply, held by the board until Claude reads it: its plain bubble already shows it. */
export const heldByReply = (q: Queued, pending: Pending[]) => q.state === "queued" && pending.some((p) => !p.steer && p.text === q.text);

/** Stop came before Claude read the reply's message: the board keeps it unsent, and that bubble replaces the plain one. */
export const unsentNow = (pending: Pending[], queued: Queued[]) =>
  pending.filter((p) => !p.steer && queued.some((q) => !q.peer && !q.automation && !q.outside && !q.boardResume && q.state === "unsent" && q.text === p.text));

/**
 * The session already shows a message the board still holds (Claude's echo comes later, or at the end of its turn):
 * its timeline bubble shows it. Only entries from when it was queued on count, so an older message with the same text doesn't.
 */
export const inSession = (q: Queued & { at: string }, entries: Entry[]) =>
  q.state === "queued" && entries.some((e) => e.role === "user" && Date.parse(e.at) >= Date.parse(q.at) && norm(e.text) === norm(q.text));

/**
 * A message of the user's shows below the saved conversation and Claude is still to answer it: a plain bubble of the
 * reply it started, one being sent, or one the board holds for Claude's next step (not one Stop left unsent).
 */
export const userAfterSaved = (pending: Pending[], queued: (Queued & { at: string })[], entries: Entry[]) =>
  pending.length > 0 || queued.some((q) => !q.peer && !q.from && !q.automation && !q.outside && !q.boardResume && q.state === "queued" && !inSession(q, entries));

/**
 * Where Claude's live progress shows while it works: the turn's one steps line, or the working row. stepsLive "step":
 * the newest block is a group of steps, so the line names the step it is on; "wait": between steps (a reply or a card
 * came after them), the same line says what the run does or that Claude is thinking (turnSteps: the turn has steps,
 * merged into one line at its end). The steps are live only while nothing the user sent shows below them: a newer
 * message means those steps belong to an earlier (maybe stopped) reply, so the working row shows under that message
 * instead, until Claude's new steps or text appear. A stalled run shows the working row (amber, with what to do) only.
 */
export function liveProgress(o: { running: boolean; streaming: boolean; lastBlock?: string; turnSteps?: boolean; userAfter: boolean; waitingOn: boolean; stalled: boolean }) {
  const busy = o.running && !o.streaming && !o.userAfter && !o.stalled;
  const stepsLive: "step" | "wait" | false = !busy ? false : o.lastBlock === "tools" ? "step" : o.turnSteps && !o.waitingOn ? "wait" : false;
  return { stepsLive, workingRow: o.running && !o.streaming && !o.waitingOn && !stepsLive };
}
