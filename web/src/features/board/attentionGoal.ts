import type { DrawerTab } from "../../app/keynav";

/**
 * Where "Your turn" leads in the ticket panel: the tab to open, what to scroll to and highlight there (the first
 * selector that matches; its newest match), and the main button's words.
 */
export interface AttentionGoal {
  button: string;
  tab: DrawerTab;
  targets: string[];
  /**
   * "ask": before the targets, look for Claude's latest reply that asks the user something (pickAsk), then the
   * feature status's saved "Waiting on you" line; the targets are the last fallback.
   */
  find?: "ask";
  /** A key box or a connect box waits in the chat: the chat takes the user there, also when it isn't loaded yet (Chat.tsx). */
  box?: BoxKind;
  /** A main ticket's task that failed or asks: the button opens that task. */
  task?: string;
}

/** The box an AI asked for keys or a service with, named as the chat entry's field that holds it. */
export type BoxKind = "keys" | "connect";
/** Each kind's open box in the chat; the newest is the one that counts. */
export const OPEN_BOX: Record<BoxKind, string> = { keys: ".keys-box:not(.done):not(.connect-box)", connect: ".connect-box:not(.done)" };

/** The card each proposal's label (data/src/index/attention.rs `card_waiting`) asks about. */
const PROPOSED: Record<string, string> = {
  "Review proposal": ".ticket-proposal",
  "Review proposed teammate": ".teammate-card",
  "Review proposed squad": ".squad-card",
  "Review proposed automation": ".auto-card",
  "Confirm deleting a schedule": ".sched-delete-card",
  "Review a suggestion for your alerts": ".helper-rule-card",
};
/** Still open; messages to send and snippet offers look like a proposal, but the ticket doesn't wait for them here. */
const waitingCard = (card: string) => `${card}:not(.applied):not(.done):not(.send-card):not(.snippet-offer)`;

/** The labels of a question asked in words, with no form: today's, and the one an older server sent. */
export const ASKED_IN_WORDS = new Set(["Needs your answer", "Answer Claude"]);
/** The button for such a question. */
export const REPLY = "Reply";

/** The button for a message that waits for the user's Send: the words are too long to approve on the board. */
export const CHECK = "Check" as const;
/** The labels of a message's card (data/src/tickets/send_cards.rs `waiting_label`). */
const MESSAGE_LABEL = /^(Send (to .+|\d+ messages)\?|A message was not sent|Check if a message went out)$/s;

interface FailedRun { outcome?: string | null; error?: string | null; recovery?: string | null }
/** Its last run failed and says why, with no banner of its own (a recovery, a corrupt file). */
export const failedRun = (t: FailedRun): boolean =>
  t.outcome === "failed" && !!t.error?.trim() && !t.recovery && !t.error.startsWith("corrupt");
/** It waits on the user for that (data/src/index/routes.rs `ask_of`), not for a main ticket's failed task (`step`). */
export const runFailed = (t: FailedRun & { attention?: { kind: string; label: string; step?: string } | null }): boolean =>
  failedRun(t) && t.attention?.kind === "failed" && t.attention.label === "Run failed" && !t.attention.step;

/** The thing to do for a ticket that waits on the user, or null when there is nothing to lead to. own: runFailed. */
export function attentionGoal(att: { kind: string; label: string; stepId?: string } | null | undefined, own = false): AttentionGoal | null {
  const goal = att ? goalOf(att, own) : null;
  return goal && att!.stepId && goal.tab === "chat" ? { ...goal, task: att!.stepId } : goal;
}

function goalOf(att: { kind: string; label: string }, own: boolean): AttentionGoal | null {
  switch (att.kind) {
    case "questions":
      // ASKED_IN_WORDS: it asked in words, with no form left to answer (also when the user typed instead of
      // answering one): the message box, unless a form is open after all.
      if (ASKED_IN_WORDS.has(att.label)) return { button: REPLY, tab: "chat", targets: [".qcard:not(.answered)", ".composer"] };
      // A key box or a connect box waits in the chat: its own words, and the box itself (the newest open one).
      if (att.label === "Connect a service") return { button: "Connect a service", tab: "chat", targets: [OPEN_BOX.connect, ".reply-text"], box: "connect" };
      if (att.label === "Add keys") return { button: "Add keys", tab: "chat", targets: [OPEN_BOX.keys, ".reply-text"], box: "keys" };
      if (MESSAGE_LABEL.test(att.label)) return { button: CHECK, tab: "chat", targets: [".send-card:not(.done)", ".reply-text"] };
      return { button: "Answer questions", tab: "chat", targets: [".qcard:not(.answered)", ".task-card", ".reply-text"] };
    case "proposal":
      return { button: att.label, tab: "chat", targets: [waitingCard(PROPOSED[att.label] ?? ".proposal"), waitingCard(".proposal"), ".reply-text"] };
    case "blocked":
      if (att.label === "Plan stuck") return { button: "Open plan", tab: "family", targets: [".plan-waiting", ".plan-reason", ".plan-panel"] };
      return { button: "See what is needed", tab: "chat", targets: [".reply-text", ".conv-msg"], find: "ask" };
    case "failed":
      // The chat's red line says why. Not its buttons: jumping there must not leave the keyboard on Try again.
      if (own) return { button: "See what went wrong", tab: "chat", targets: [".error-why"] };
      return { button: "See what went wrong", tab: "chat", targets: [".reply-text", ".conv-msg"] };
    case "huddle":
      return { button: "Open huddle", tab: "huddle", targets: [".huddle-close-ask", ".for-you", ".hd-banner"] };
    case "share":
      // Someone the ticket is shared with waits: their newest message that isn't passed on, with its buttons.
      return { button: "See the message", tab: "chat", targets: [".person-acts", ".person-turn"] };
    default:
      return null;
  }
}

/** "Open plan": the one button on the board and in the Inbox that opens the ticket on its Tasks tab. */
export const opensTasks = (att: { kind: string; label: string } | null | undefined): boolean => attentionGoal(att)?.tab === "family";

/** Phrases that ask the user to act even without a question mark ("Let me know which one", "Please confirm"). */
const ASK_WORDS = /\b(let me know|please (confirm|choose|pick|reply|approve|decide|answer|check|tell me|send|share)|tell me (which|whether|if|what)|(say|reply) (yes|go|with)|your call|i need (you|your)|do you want|would you like|which (one|option) do you)\b/i;

/**
 * Whether one of Claude's replies asks the user something: a sentence ending in "?" (not inside quotes or code), a
 * bold line that asks, or an ask phrase such as "let me know". text: the reply's words without code blocks; bold: the
 * text of its bold parts. A status note ("the fix is waiting for your go-ahead.") doesn't count.
 */
export function asksUser(text: string, bold: string[] = []): boolean {
  // Quoted words are examples, not questions to the user: 'it would ask "is that your size?"'.
  const plain = text.replace(/`[^`]*`/g, " ").replace(/"[^"\n]*"|“[^”\n]*”|«[^»\n]*»/g, " ");
  if (/\?(?=[\s)\]*_]*(\s|$))/.test(plain)) return true;
  if (bold.some((b) => /\?\s*$/.test(b.trim()) || ASK_WORDS.test(b))) return true;
  return ASK_WORDS.test(plain);
}

/** How many of Claude's newest replies pickAsk looks at, so a long chat stays fast. */
export const ASK_LOOKBACK = 15;

/**
 * The chat item "See what is needed" lands on: the newest of Claude's replies that asks the user something, among
 * the replies since the user's last message (an earlier question was already answered) and at most the newest
 * ASK_LOOKBACK of them. items: the chat in order, newest last. -1 when none asks.
 */
export function pickAsk(items: ({ user: true } | { text: string; bold?: string[] })[], lookback = ASK_LOOKBACK): number {
  let seen = 0;
  for (let i = items.length - 1; i >= 0 && seen < lookback; i--) {
    const it = items[i];
    if ("user" in it) return -1;
    seen++;
    if (asksUser(it.text, it.bold)) return i;
  }
  return -1;
}
