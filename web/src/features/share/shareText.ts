// The words about people in a shared ticket. Pure: no React, no api.
import type { ShareMessage, ShareView } from "../../lib/api/types/share";
import { splitPhotos } from "../../lib/attachText";

const MIN = 60_000;

/** The board's own words for what went wrong, as a sentence. */
export const asSentence = (m: string): string => (m ? m[0].toUpperCase() + m.slice(1) + (/[.!?…]$/.test(m) ? "" : ".") : m);

/** "Maya", "Maya and Jonas", "Maya, Jonas and Sam". */
export function nameList(names: readonly string[]): string {
  if (names.length < 2) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** What the toast says after an answer to somebody who asked to come in. */
export const joinSaid = (name: string, a: "let-in" | "not-now"): [string, { tone: "ok" }?] =>
  a === "let-in" ? [`${name} is in`, { tone: "ok" }] : [`${name} isn't in. They can ask again.`];

/** After Remove. asked: the board asked about newcomers already; else it does from now on. */
export const removedText = (name: string, asked: boolean) =>
  asked ? `${name} can't open this ticket any more` : `${name} is out. Newcomers now wait until you let them in.`;

/** Where there is little room: past two people, their number. */
export const shortList = (names: readonly string[]) => (names.length > 2 ? `${names.length} people` : nameList(names));

/** How long ago, in words that also say how long something lasts: "now", "20 min", "2h", "2 days". */
export function howLong(iso: string, now = Date.now()): string {
  const m = Math.max(0, Math.floor((now - Date.parse(iso)) / MIN)) || 0;
  if (m < 1) return "now";
  if (m < 60) return `${m} min`;
  if (m < 24 * 60) return `${Math.floor(m / 60)}h`;
  const d = Math.floor(m / (24 * 60));
  return `${d} ${d === 1 ? "day" : "days"}`;
}

export function lastHere(p: { here: boolean; lastAt: string | null; since?: string }, now = Date.now()): string {
  if (p.here) return "Here now";
  const at = p.lastAt ?? p.since;
  const long = at ? howLong(at, now) : null;
  return !long ? "Not here now" : long === "now" ? "Last here just now" : `Last here ${long} ago`;
}

type Named = Pick<ShareView, "people">;
const names = (s: Named) => s.people.map((p) => p.name);
export const peopleOf = (shares: readonly Named[]) => [...new Set(shares.flatMap(names))];

/** The bar's line. here: the ticket is the one on screen. */
export function barText(shares: readonly Pick<ShareView, "people" | "quiet">[], here: boolean, phone: boolean): string {
  const who = shortList(peopleOf(shares));
  if (shares.length > 1) {
    return phone ? `${shares.length} tickets shared` : `You're sharing ${shares.length} tickets${who ? ` with ${who}` : ""}`;
  }
  const s = shares[0];
  if (!s.people.length) return phone ? "Link is open, nobody in yet" : `The link to ${here ? "this" : "a"} ticket is open. Nobody is in yet.`;
  if (s.quiet) return phone ? `Still sharing with ${who}?` : `Nobody has opened your shared ticket since yesterday. Do you still need ${who} in it?`;
  return phone ? `Shared with ${who}` : `You're sharing ${here ? "this ticket" : "a ticket"} with ${who}`;
}

export const loses = (n: number) => (n > 1 ? "lose" : "loses");
export const stopText = (who: readonly string[]) =>
  `${who.length ? `${nameList(who)} ${loses(who.length)} access at once and the link` : "The link"} stops working. The chat stays as it is.`;
export const stoppedText = (who: readonly string[]) => (who.length ? `Sharing stopped. ${nameList(who)} can't open it any more.` : "Sharing stopped");
export const finishText = (who: readonly string[]) => `Sharing ends too: ${nameList(who)} ${loses(who.length)} access and the link stops working.`;

/** The clock's time of day, as the page's language writes it ("14:02"). */
export const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** What makes "@Ann…" another word ("@Annette", "@ann-2") or a file ("@src/app.ts"), as the server reads it (`starts_with_name`). */
const GOES_ON = /^(?:[\p{L}\p{N}_/\\-]|\.[\p{L}\p{N}])/u;

/** Whether a typed message goes to a person (or the owner) and to no AI: it starts with "@" and their name. */
export function addressee<P extends { name: string }>(text: string, people: readonly P[]): P | null {
  const t = text.trimStart();
  if (!t.startsWith("@")) return null;
  const rest = t.slice(1).toLowerCase();
  // The longest name first: "@Ann Lee" is not Ann.
  return [...people].sort((a, b) => b.name.length - a.name.length)
    .find((p) => rest.startsWith(p.name.toLowerCase()) && !GOES_ON.test(rest.slice(p.name.length))) ?? null;
}

/** Whether a message waits for the user: one that is still being checked doesn't yet. */
export const needsOwner = (m: Pick<ShareMessage, "state" | "check">) => m.state === "waiting" && m.check?.state !== "checking";
/** Why a checked message waits, or null: it wasn't checked. */
export const whyWaits = (m: Pick<ShareMessage, "state" | "check">): string | null =>
  m.state === "waiting" && m.check?.state === "ask" ? `Waits for you${m.check.why ? `: ${m.check.why}` : ""}` : null;
/** What the owner decided and what the person wants, when their waiting message would change it. */
export const changes = (m: Pick<ShareMessage, "state" | "check">): { decided: string; wants: string } | null =>
  m.state === "waiting" && m.check?.state === "ask" && m.check.decided && m.check.wants ? { decided: m.check.decided, wants: m.check.wants } : null;
/** The switch's line. ai: who they work with, "@pip". */
export const autoText = (name: string, on: boolean, ai: string) => (on ? `${name} works with ${ai} directly. Only risky messages, and changes to what you decided, wait for you.` : `You send each of ${name}'s messages yourself.`);

/** The button that passes waiting messages on. */
export const sendWords = (n: number, ai: string) => (n < 2 ? `Send to ${ai}` : n === 2 ? `Send both to ${ai}` : `Send all ${n} to ${ai}`);

export const CHANGE_TITLE = "Change what you decided?";
export const CHANGE_YES = "Yes, change it";
/** The same button for these messages: a single one that changes a decision asks that. */
export const sendLabel = (messages: readonly Pick<ShareMessage, "state" | "check">[], ai: string) =>
  messages.length === 1 && changes(messages[0]) ? CHANGE_YES : sendWords(messages.length, ai);

/** Longest text a card or a banner sends on from there: anything longer isn't all in view, so it opens the ticket. */
const IN_VIEW = 280;
type Waits = { name: string; text: string; files: readonly string[]; form?: string | null };
/** The waiting messages a card or banner can show in full and send with one tap; null: read them in the ticket first. */
export function sendableHere<M extends Waits>(waiting: readonly M[]): M[] | null {
  if (!waiting.length || waiting.length > 2) return null;
  return waiting.every((m) => m.text.length <= IN_VIEW && m.text.split("\n").length <= 6 && !m.files.length && !splitPhotos(m.text).photos.length) ? [...waiting] : null;
}
/** What the files of a message are called where they don't show. */
export const filesText = (n: number) => (n ? `${n} ${n === 1 ? "file" : "files"}` : "");
