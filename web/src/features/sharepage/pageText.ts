// The words and small rules of the shared ticket's page. Pure: no React, no api.
import type { ShareEndedWhy, ShareMessage } from "../../lib/api/types/share";
import { nameList } from "../share/shareText";

const SECRET = /^#([A-Za-z0-9_-]{43})$/;
/** The link's secret: what stands after "#". */
export const secretOf = (hash: string): string | null => SECRET.exec(hash)?.[1] ?? null;

export const NAME_MAX = 40;
/** What is wrong with a name, or null. */
export const nameProblem = (name: string, owner: string): string | null => (name.trim() ? null : `Type your name, so ${owner} knows who is asking.`);

/** Why the page shows no ticket any more. owner: their name, when the board may still say it. */
export function endedText(why: ShareEndedWhy | null | undefined, owner: string | null): { title: string; text: string } {
  const who = owner ?? "the person who shared it";
  const Who = owner ?? "The person who shared it";
  switch (why) {
    case "done": return { title: "This ticket is finished", text: `${Who} marked it done, so this link has closed. If something is still missing, ask ${who} for a new link.` };
    case "left": return { title: "You left this ticket", text: `Open the link again to come back. ${Who} lets you in once more.` };
    case "removed": return { title: "You are no longer on this ticket", text: `${Who} ended your access. If you still need it, ask ${who} for a new link.` };
    case "quiet": return { title: "This link has closed", text: `Nobody opened this ticket for 7 days, so sharing ended by itself. Ask ${who} for a new link.` };
    case "deleted": return { title: "This ticket is gone", text: `${Who} deleted it, so there is nothing more to see here.` };
    case "stopped": return { title: "This link has closed", text: `${Who} stopped sharing the ticket. If you still need it, ask ${who} for a new link.` };
    default: return { title: "This link has closed", text: `Ask ${who} for a new link.` };
  }
}

type Ticketish = { status: string; running?: unknown; attention?: { kind: string; label: string } | null; outcome?: string | null };
export type StateTone = "running" | "blocked" | "failed" | "ok" | "stopped";
const COLUMN: Record<string, string> = { backlog: "Backlog", planning: "Planning", ready: "Ready", in_progress: "In progress", review: "Review", done: "Done" };
export const columnName = (status: string) => COLUMN[status] ?? status;

/** What the ticket does now, on its badge. */
export function stateNow(t: Ticketish): { text: string; tone: StateTone } {
  if (t.running) return { text: "Running", tone: "running" };
  if (t.status === "done") return { text: "Done", tone: "ok" };
  if (t.outcome === "failed") return { text: "Stopped with an error", tone: "failed" };
  if (t.outcome === "limit") return { text: "Paused", tone: "blocked" };
  if (t.attention?.kind === "question" || t.outcome === "needs_input") return { text: "Has a question", tone: "blocked" };
  if (t.outcome === "blocked") return { text: "Blocked", tone: "blocked" };
  if (t.status === "review") return { text: "Ready for review", tone: "ok" };
  return { text: columnName(t.status), tone: "stopped" };
}

/** A task's state in the Tasks list. */
export function taskState(t: Ticketish): { text: string; tone: StateTone } {
  if (t.status === "done") return { text: "Done", tone: "ok" };
  if (t.running) return { text: "Working", tone: "running" };
  if (t.status === "backlog" || t.status === "planning") return { text: "Waiting", tone: "stopped" };
  if (t.status === "ready" || (t.status === "in_progress" && !t.outcome)) return { text: "Working", tone: "running" };
  return stateNow(t);
}
export const KIND: Record<string, string> = { explore: "Research", design: "Design", build: "Build", test: "Test", review: "Review", fix: "Fix", group: "Group", round: "Round" };
/** Its kind in a word; a step the owner does names them. */
export const kindName = (kind: string | null | undefined, owner: string) => (kind === "with_you" ? `With ${owner}` : KIND[kind ?? ""] ?? "Task");

/** Under the reader's own message: where it is now. ok: it reached the AI, by the owner's Send or by itself after a check: the page isn't told which. */
export function noteFor(m: ShareMessage, owner: string, ai: string, clock: (iso: string) => string): { text: string; ok?: boolean; waits?: boolean } {
  switch (m.state) {
    case "sent":
    case "counting": return { text: m.sentText ? `${owner} changed it and passed it on to ${ai}` : `Sent to ${ai}`, ok: true };
    case "skipped": return { text: `${owner} didn't pass it on` };
    case "direct": return { text: `Only for ${m.to === "owner" ? owner : m.toName ?? "one person"}` };
    default: {
      const said = m.remindedAt ? `, reminded at ${clock(m.remindedAt)}` : m.alertedAt ? `, alerted at ${clock(m.alertedAt)}` : m.alertsAt ? `. The alert comes at ${clock(m.alertsAt)}` : "";
      return { text: `Waiting for ${owner}${said}`, waits: true };
    }
  }
}

/** What happens to what the reader writes, in the hello box. */
export const passesOn = (auto: boolean, owner: string, ai: string) => (auto ? `your messages go to ${ai} after a check` : `${owner} passes your messages on to ${ai}`);

/** The hello box's last words: a newcomer might wait for an alert that never comes. */
export const NO_ALERTS = "Nothing alerts you here: open the link again to see the answer.";

const are = (names: readonly string[]) => (names.length === 1 ? "is" : "are");
export const keysSaved = (names: readonly string[], owner: string, ai: string) => `${nameList(names)} ${are(names)} saved on ${owner}'s computer. ${ai} is carrying on.`;
export const keyTaken = (name: string, owner: string) => `${owner} already has a key called ${name}. Only ${owner} can change it.`;
export const keyRefused = (name: string, ai: string, owner: string) => `${ai} needs ${name}. ${owner} has to do this.`;

/** A card in the chat that only the owner can answer, in one line. */
export function ownerDecides(card: string, ai: string, owner: string): string {
  switch (card) {
    case "keys": return `${ai} needs a key or password. ${owner} has to do this.`;
    case "connect": return `${ai} needs a sign-in to a service. ${owner} has to do this.`;
    case "proposal": return `${ai} wrote a proposal for this ticket. ${owner} decides on it.`;
    case "huddle": return `${ai} suggests a huddle with other AI teammates. ${owner} decides on it.`;
    case "branch": return `${ai} suggests a second ticket for part of this. ${owner} decides on it.`;
    default: return `${ai} asks ${owner} to decide something on the board.`;
  }
}

const STORED = /!?\[([^\]\n]*)\]\((\/api\/attachments\/[A-Za-z0-9][A-Za-z0-9._-]*)(?:\?[^)\s]*)?\)/g;
/** The message box's text cut into the words and the files that went up with it, each with the name it had. */
export function splitFiles(draft: string): { text: string; files: string[] } {
  const files: string[] = [];
  const text = draft.replace(STORED, (all, name: string, href: string) => {
    files.push(all.startsWith("!") ? href : `${href}?name=${encodeURIComponent(name)}`);
    return "";
  });
  return { text: files.length ? text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim() : text.trim(), files };
}

export const titleOf = (ticket: string | null, unread: number) => `${ticket && unread ? `(${unread}) ` : ""}${ticket ?? "ckanban"}`;
