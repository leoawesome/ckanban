// Words and order for visitors (@codex, @teammate: "guests" in the code and the API): the @ picker's rows, a visitor's lines, and who the message box talks to.
// Pure, so the rules are tested (guestText.test.ts); GuestTurn.tsx and useGuests.tsx draw them.
import type { DeskOption } from "../../lib/api/types/desk";
import type { GuestFile, GuestOptions, GuestTurn } from "../../lib/api/types/guests";
import { firstSentence } from "../team/teammateText";

/** The AIs the picker lists first, in this order. */
export const GUEST_AIS = ["codex", "gemini", "grok", "claude"] as const;
const AI_NAMES: Record<string, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini", grok: "Grok" };
export const aiName = (ai: string) => AI_NAMES[ai] ?? ai;

/** One row of the @ picker. `off`: why it can't be picked now (null: it can). */
export type GuestRow = {
  handle: string;
  kind: "ai" | "teammate";
  /** The AI it runs on, for the face (an AI's own look) or the teammate's badge. */
  ai: string;
  sub: string;
  off: string | null;
  /** Already answered on this ticket. */
  joined: boolean;
};

/** "Codex GPT-6.1 Sol" → "GPT-6.1 Sol"; a label that is only the name gives "". */
export function modelOnly(label: string | null | undefined, ai: string): string {
  const l = (label ?? "").trim();
  const n = aiName(ai);
  return l.toLowerCase().startsWith(n.toLowerCase()) ? l.slice(n.length).trim() : l;
}

/** "Gemini is not signed in" → "not signed in"; "Grok is at its limit till 16:00" → "at its limit till 16:00". */
export function shortWhy(why: string | null | undefined, ai: string): string {
  const w = (why ?? "").trim().replace(/\.$/, "");
  if (!w) return "can't run now";
  const n = aiName(ai);
  // In a few words: at its limit (till when), not signed in, else what the server says.
  if (w === `${n} isn't signed in`) return "not signed in";
  if (w === `${n} isn't installed`) return "not installed";
  return w.startsWith(`${n} is `) ? w.slice(n.length + 4) : w.startsWith(`${n} `) ? w.slice(n.length + 1) : w;
}

/** Handles matching the typed `@query`: those that start with it first, then those that contain it. */
function matching<T extends { handle: string }>(list: T[], q: string): T[] {
  const s = q.toLowerCase();
  return [...list.filter((x) => x.handle.startsWith(s)), ...list.filter((x) => !x.handle.startsWith(s) && x.handle.includes(s))];
}

/**
 * The picker's guest rows for `@query`: the AIs first (Codex, Gemini, Grok, Claude), then the teammates (their AI,
 * model and the first sentence of what they do). Whoever sits at the desk isn't in it (the server leaves them out). One that can't run stays in
 * the list, greyed, with the short reason ("not signed in", "at its limit till 16:00").
 */
export function guestRows(o: GuestOptions | null, query: string): { ais: GuestRow[]; teammates: GuestRow[] } {
  if (!o) return { ais: [], teammates: [] };
  const joined = new Set((o.guests ?? []).map((g) => g.key));
  const order = (id: string) => { const i = GUEST_AIS.indexOf(id as (typeof GUEST_AIS)[number]); return i < 0 ? GUEST_AIS.length : i; };
  const ais = [...o.ais].sort((a, b) => order(a.id) - order(b.id)).map((a): GuestRow => {
    const model = modelOnly(a.modelLabel, a.id);
    const sub = a.canRun
      ? [a.name, model, "ready"].filter(Boolean).join(" · ")
      : `${a.name} · ${shortWhy(a.why, a.id)}`;
    return { handle: a.handle, kind: "ai", ai: a.id, sub, off: a.canRun ? null : shortWhy(a.why, a.id), joined: joined.has(a.handle) };
  });
  const teammates = o.teammates.map((t): GuestRow => {
    const model = modelOnly(t.modelLabel, t.ai);
    const about = t.about ? firstSentence(t.about) : "";
    const sub = t.canRun
      ? [t.aiName, model, about].filter(Boolean).join(" · ")
      : `${t.aiName} · ${shortWhy(t.why, t.ai)}`;
    return { handle: t.handle, kind: "teammate", ai: t.ai, sub, off: t.canRun ? null : shortWhy(t.why, t.ai), joined: joined.has(t.handle) };
  });
  return { ais: matching(ais, query), teammates: matching(teammates, query) };
}

/**
 * The one line saying visitors only read on this ticket, in plain words (never "main ticket"):
 * "Visitors only read here, since this ticket is in Planning." Null when they may change files.
 */
export function readOnlyLine(readOnly: boolean | undefined, why: string | null | undefined): string | null {
  if (!readOnly) return null;
  const w = (why ?? "").trim();
  const col = /^read only in (.+)$/i.exec(w);
  if (col) return `Visitors only read here, since this ticket is in ${col[1]}.`;
  const here = /^read only here: (.+)$/i.exec(w);
  if (here) return `Visitors only read here: ${here[1]}.`;
  // An older server's words for a ticket that plans its tasks.
  if (/main ticket/i.test(w) || !w) return "Visitors only read here: this ticket plans the work, and its tasks change the files.";
  return `Visitors only read here: ${w}.`;
}

/** A key that changes only when a turn is added or its state moves: the guest turns are fetched again then. */
export function guestTurnsKey(turns: readonly GuestTurn[] | undefined): string {
  return (turns ?? []).map((t) => `${t.id}:${t.status}:${t.endedAt ?? ""}:${t.notePending ? 1 : 0}:${t.hasAnswer ? 1 : 0}`).join(",");
}

/** The guest's name on its message: the AI's ("Codex"), or the teammate's. */
export function guestName(t: Pick<GuestTurn, "kind" | "ai" | "teammate" | "key">): string {
  return t.kind === "teammate" ? t.teammate || t.key : aiName(t.ai);
}

/** The short line while it waits or works: the server's own words, else a plain default. */
export function workingWords(t: GuestTurn): string {
  if (t.statusLine) return t.statusLine;
  if (t.status === "held") return `${guestName(t)} is at its usage limit: the message waits until it is back.`;
  return t.status === "queued" ? `Waits for ${guestName(t)} to finish its answer, then goes next.` : `${guestName(t)} is answering.`;
}

/** File chips under the answer: the first `max` paths, then "and N more" (counting the ones the server left out). */
export function fileChips(files: readonly GuestFile[] | null | undefined, more = 0, max = 3): { shown: GuestFile[]; more: number; total: number } {
  const list = files ?? [];
  return { shown: list.slice(0, max), more: Math.max(0, list.length - max) + more, total: list.length + more };
}

/** A path as its folder part and its file name: a long chip cuts the folder and keeps the name. */
export function pathParts(path: string): { dir: string; name: string } {
  const i = path.replace(/\/+$/, "").lastIndexOf("/");
  return { dir: path.slice(0, i + 1), name: path.slice(i + 1) };
}

/** The sentence of the server's line that says `what`. A sentence ends at a "." before a space or the end, so a name with
 *  a dot ("dr.who") stays whole. */
const sentence = (t: GuestTurn, what: RegExp): string | undefined => (t.statusLine ?? "").split(/(?<=\.)\s+/).find((s) => what.test(s))?.trim();

/** Files the ticket's AI had changed in its turn and that changed again during the guest's, at most three named. */
function bothNote(t: GuestTurn, ticketAi: string): string | null {
  const both = (t.files ?? []).filter((f) => f.both).map((f) => f.path);
  if (!both.length) return null;
  // The server names the one who worked then; somebody else may sit at the desk by now.
  const said = sentence(t, /check that no change was lost/);
  if (said) return said;
  const more = both.length > 3 ? ` and ${both.length - 3} more` : "";
  return `${ticketAi} had also changed ${both.slice(0, 3).join(", ")}${more} in its turn: check that no change was lost.`;
}

/**
 * Where a finished turn's answer is: "shown" (we have it), "loading", "failed" (it has one that couldn't be loaded), or
 * "none" (it gave none). `got`: the answers were loaded; `err`: the last try failed.
 */
export function answerState(t: GuestTurn, got: boolean, err: boolean): "shown" | "loading" | "failed" | "none" {
  if (t.answer) return "shown";
  if (!t.hasAnswer) return "none";
  return got || err ? "failed" : "loading";
}

/**
 * The small grey lines under a finished (or failed, or cut) guest answer, in order: only one guest was asked, it only
 * read here, it saved to version history, it failed or was cut by a restart (the server's words), a file the ticket's AI
 * had changed too. Nothing is said twice: a failed turn's own line already has the last two.
 */
export function turnNotes(t: GuestTurn, ticketAi = "The ticket's AI"): string[] {
  const out: string[] = [];
  if (t.notice) out.push(t.notice);
  if (t.status === "failed" || t.status === "cut") {
    if (t.statusLine) out.push(t.statusLine);
    else out.push(t.status === "cut" ? "The board restarted before this answer came. Ask again if you still need it." : `${guestName(t)} didn't answer.`);
  }
  const ro = readOnlyLine(t.readOnly, t.readOnlyWhy);
  if (ro && t.status !== "queued" && t.status !== "working") out.push(ro.replace(/^Visitors only read here/, `${guestName(t)} only read here`));
  const said = out.join(" ");
  const both = bothNote(t, ticketAi);
  if (both && !said.includes("check that no change was lost")) out.push(both);
  if (t.savedToHistory && !/version history/i.test(said)) out.push(savedNote(t, ticketAi));
  return out;
}

/**
 * Who saved to version history during the turn, as the server says it: its own sentence when it has one, else the
 * guest alone, or "the guest or the ticket's AI" when both were working.
 */
function savedNote(t: GuestTurn, ticketAi: string): string {
  const m = sentence(t, /version history/i);
  if (m) return m;
  const who = guestName(t);
  return t.bothWorked
    ? `Version history changed while ${who} worked (${who} or ${ticketAi} saved to it); the board did not undo it.`
    : `${who} saved to version history; the board did not undo it.`;
}

/** The line under a finished answer: whether the ticket's AI has it yet. Null when there is nothing to pass on. */
export function noteLine(t: GuestTurn, ticketAi: string): string | null {
  if (t.status !== "done" && !t.files?.length && !t.savedToHistory) return null;
  const changed = !!(t.files?.length || t.moreFiles);
  // A turn that failed before it answered can still have changed files.
  if (!t.hasAnswer && t.status !== "done") {
    const it = changed ? `${guestName(t)}'s change` : "this";
    if (t.notePending) return `${ticketAi} hears about ${it} with your next message.`;
    return t.noteAt ? `${ticketAi} heard about ${it} with your message.` : null;
  }
  const what = changed ? "answer and change" : "answer";
  if (t.notePending) return `${ticketAi} gets ${guestName(t)}'s ${what} with your next message.`;
  if (t.noteAt) return `${ticketAi} got ${guestName(t)}'s ${what} with your message.`;
  return null;
}

/** Someone a message can name: the handle, and the AI whose own teammate it is (its id finds it too, also renamed). */
export type Reach = { who: string; ai?: string | null };

/**
 * Who gets the message: the first in `known` (whoever sits here included) that it names, anywhere, as the server reads
 * it (`parse_mentions` in guest.rs): not in code, a quoted line, an email or `@scope/pkg`, and never in a `/` command.
 * Null: it names nobody, so it goes to whoever sits at the desk.
 */
export function aimedAt(draft: string, known: readonly Reach[]): string | null {
  if (draft.trimStart().startsWith("/")) return null;
  let fence = false;
  for (const line of draft.split("\n")) {
    const l = line.trimStart();
    if (l.startsWith("```") || l.startsWith("~~~")) { fence = !fence; continue; }
    if (fence || l.startsWith(">")) continue;
    for (const m of line.replace(/(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/g, " ").matchAll(/(?<![\p{L}\p{N}_@./-])@([a-z0-9][a-z0-9_-]*)(?![/@])/giu)) {
      const name = m[1].toLowerCase().replace(/[-_]+$/, "");
      const hit = known.find((k) => k.who.toLowerCase() === name) ?? known.find((k) => k.ai === name);
      if (hit) return hit.who;
    }
  }
  return null;
}

/** Show the wait for this draft only. A guest mention leaves the owner in place. */
export function draftWait(draft: string, owner: string, ownerRest: string | null | undefined, options: readonly Pick<DeskOption, "who" | "canWork" | "restsTill">[], callers: readonly Reach[]) {
  if (!draft.trim()) return null;
  const asked = aimedAt(draft, callers);
  if (!asked || asked === owner) return ownerRest ? { who: owner, at: ownerRest } : null;
  const guest = options.find((o) => o.who === asked);
  return guest?.restsTill && !guest.canWork ? { who: asked, at: guest.restsTill } : null;
}

/** The message box turned to `handle`: `@handle ` in front, in place of a known one it started with. For whoever `sits`
 *  here no @ is needed, unless the text still names somebody else: the first name decides. */
export function aim(draft: string, handle: string, sits: string, known: readonly Reach[]): string {
  const lead = /^\s*@[\w-]+(?![\w./@-])\s*/.exec(draft)?.[0];
  const rest = lead && aimedAt(lead, known) ? draft.slice(lead.length) : draft;
  return handle === sits && (aimedAt(rest, known) ?? sits) === sits ? rest : `@${handle} ${rest}`;
}
