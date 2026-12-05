/**
 * The "Start anyway?" box's words and buttons, and the line the daemon's questions wait in (kept DOM-free for tests;
 * ParallelConfirm.tsx shows them). Types are structural so the test doesn't load the API client.
 */

export type ConfirmAnswer = "anyway" | "close" | null;
export interface Question {
  kind: string;
  message: string;
  huddleState?: "working" | "quiet" | "closeRequested";
  huddleWhy?: "active" | "finding" | "tag";
  handInWaiting?: boolean;
}

export interface BoxButton { label: string; answer: ConfirmAnswer }
export interface Box {
  title: string;
  text: string;
  /** Muted line under the text. */
  note?: string;
  /** The main button (it takes the focus, so Enter picks it) and the second one. */
  primary: BoxButton;
  secondary: BoxButton;
}

const NOT_NOW: BoxButton = { label: "Not now", answer: null };
const ANYWAY: BoxButton = { label: "Start anyway", answer: "anyway" };

/**
 * By the huddle's state: a quiet huddle offers to close it and start; a working one (or one with a hand-in waiting for
 * the user, which closing would drop) keeps "Not now" as the main button, since the user never interrupts a huddle by
 * accident. A huddle that asked to close never gets here unless a hand-in waits: the server closes it and starts.
 */
export function startBox(q: Question): Box {
  if (q.kind !== "huddle-open") {
    return {
      title: "Start the huddle anyway?", text: q.message,
      note: "The huddle and the run would work on the same thing at the same time. Usually it's better to let the run finish first.",
      primary: ANYWAY, secondary: NOT_NOW,
    };
  }
  if (q.handInWaiting) {
    return {
      title: "A hand-in is waiting for you",
      text: "This ticket's huddle has a change waiting for your decision. Look at it in the Huddle tab first: closing the huddle would drop it.",
      note: "Not now changes nothing.",
      primary: NOT_NOW, secondary: ANYWAY,
    };
  }
  if (q.huddleState === "quiet" || q.huddleState === "closeRequested") {
    return {
      title: "The huddle looks finished",
      text: "This ticket's huddle has nothing open. Close it and start the work?",
      primary: { label: "Close huddle & start", answer: "close" }, secondary: NOT_NOW,
    };
  }
  // Worded by what really holds it (huddleWhy): nobody may be working when only a finding or a tag is open.
  const held = q.huddleWhy === "finding"
    ? { title: "The huddle has an open finding", text: "This ticket's huddle has a finding nobody has dealt with yet. Look at it in the Huddle tab, or start now and leave the huddle open." }
    : q.huddleWhy === "tag"
      ? { title: "The huddle waits for an answer", text: "Someone in this ticket's huddle was asked something and hasn't answered yet. Starting now leaves the huddle open." }
      : { title: "The huddle is still working", text: "This ticket's huddle is still working on it. Starting now means both work on the same thing." };
  return { ...held, note: "Not now changes nothing.", primary: NOT_NOW, secondary: ANYWAY };
}

/**
 * The daemon's questions, one box at a time: a second question waits until the first is answered, so neither caller
 * gets an answer the user never gave (a second box used to count as Cancel for the first).
 */
export function questionLine<Q>() {
  const waiting: { id: number; q: Q; resolve: (a: ConfirmAnswer) => void }[] = [];
  let seq = 0;
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((fn) => fn());
  return {
    ask(q: Q): Promise<ConfirmAnswer> {
      return new Promise((resolve) => { waiting.push({ id: ++seq, q, resolve }); if (waiting.length === 1) changed(); });
    },
    /** The question on screen now, with an id of its own (null: none). The same object until it is answered. */
    current: (): { id: number; q: Q } | null => waiting[0] ?? null,
    answer(a: ConfirmAnswer) {
      const first = waiting.shift();
      if (!first) return;
      first.resolve(a);
      changed();
    },
    /** Every waiting question gets Not now (the box went away). */
    clear() {
      while (waiting.length) waiting.shift()!.resolve(null);
      changed();
    },
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
  };
}
