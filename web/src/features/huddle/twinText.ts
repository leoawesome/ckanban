// Twin reviewers ("Second opinion"): which AI the seat sheet offers first for "Also ask <AI>", the rest greyed with
// why, the "twin of @x" note, and the "Both found" / "Only @x" parts of a summary. Plain helpers, no React, so tests
// can import them. The rules are the server's (contracts/api.md "Huddles: twin reviewers"); this file only words them.
import { AI_NAMES, isProviderId, type ProviderId } from "../../lib/models";

/** The fields used here, as GET /teammate-gallery `ais` has them (TeamAi). */
export interface TwinAiLike { id: ProviderId; name?: string; canRun: boolean; ready?: boolean; why: string | null; atLimit?: boolean; resetAt?: string | null }
/** A seat's `twin` as the huddle view gives it. */
export interface SeatTwin { of: string | null; can: boolean; why: string | null; seated: string[] }
export interface TwinSeatLike {
  handle: string; kind: string; provider?: ProviderId | null; twinOf?: string | null; twin?: SeatTwin | null;
  ai?: { saved: { provider: ProviderId } } | null;
}

export interface TwinOption { id: ProviderId; name: string; can: boolean; why: string | null }
export interface TwinChoices {
  /** The AI "Also ask <AI>" names: the first other AI that can run and has no twin here yet. Null: none can. */
  first: TwinOption | null;
  /** The other AIs for "Another AI…", in the gallery's order (`first` left out), greyed with `why` when they can't. */
  rest: TwinOption[];
  /** Every other AI: what "Also ask another AI…" lists once a twin sits here (the "Also ask <AI>" button is gone then,
   * so `first` must be in the list). */
  all: TwinOption[];
  /** Twins of this seat already at the table (their handles). */
  added: string[];
}

const hhmm = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
const aiName = (id: string) => (isProviderId(id) ? AI_NAMES[id] : id);

/** Why an AI can't run, in a few words: "at its limit till 16:00", "not signed in", else the server's words. */
export function cantRunWhy(ai: TwinAiLike, clock: (iso: string) => string = hhmm): string {
  if (ai.atLimit) return ai.resetAt ? `at its limit till ${clock(ai.resetAt)}` : "at its limit";
  const why = ai.why?.trim();
  if (!why) return "can't run now";
  if (/not signed in|isn't signed in|sign in/i.test(why)) return "not signed in";
  if (/not installed|isn't installed/i.test(why)) return "not installed";
  return why.replace(/\.$/, "");
}

/**
 * What the seat sheet offers for a twin; null when this seat can't have one (@main, a ticket's session, a person, a
 * twin, a one-off seat: the server's `twin.can`) or the huddle is closed. Every other AI than the seat's own is listed;
 * one a twin of this seat already runs on is greyed "already at the table", and so is Claude once this huddle's Claude
 * budget is spent (`claudeSpent`).
 */
export function twinChoices(p: TwinSeatLike, ais: TwinAiLike[] | null, all: TwinSeatLike[], clock?: (iso: string) => string, claudeSpent = false): TwinChoices | null {
  const t = p.twin;
  if (p.kind !== "agent" || !t || t.of || !t.can || p.twinOf) return null;
  const own = p.ai?.saved.provider ?? p.provider ?? "claude";
  const seated = new Set(t.seated);
  const options: TwinOption[] = (ais ?? []).filter((a) => a.id !== own).map((a) => {
    const name = a.name || aiName(a.id);
    if (seated.has(a.id)) return { id: a.id, name, can: false, why: "already at the table" };
    if (a.id === "claude" && claudeSpent) return { id: a.id, name, can: false, why: "this huddle's Claude budget is spent" };
    return a.canRun ? { id: a.id, name, can: true, why: null } : { id: a.id, name, can: false, why: cantRunWhy(a, clock) };
  });
  const first = options.find((o) => o.can) ?? null;
  const added = all.filter((x) => x.twinOf === p.handle).map((x) => x.handle);
  return { first, rest: options.filter((o) => o !== first), all: options, added };
}

/** The small line on a twin's seat, list row or editor: "twin of @reviewer". */
export const twinNote = (twinOf: string | null | undefined): string | null => (twinOf ? `twin of @${twinOf}` : null);

/** The sheet's line under "Also ask <AI>". */
export function twinHint(handle: string, ai: ProviderId): string {
  const plan = ai === "claude" ? "It counts in this huddle's budget." : `Runs on your ${aiName(ai)} plan, not dollars.`;
  return `Adds @${handle}-${ai}: same prompt, on ${aiName(ai)}. Saved on your Team and reused next time. ${plan}`;
}

/** A part of a summary: plain Markdown, or one of the twin headings with its body. */
export type SummaryPart =
  | { kind: "md"; text: string }
  | { kind: "both"; who: [string, string]; text: string }
  | { kind: "only"; who: [string]; text: string };

const BOTH = /^###\s+Both found:\s*@([a-z0-9][a-z0-9_-]*)\s+and\s+@([a-z0-9][a-z0-9_-]*)\s*$/i;
const ONLY = /^###\s+Only\s+@([a-z0-9][a-z0-9_-]*)\s*$/i;
const HEADING = /^#{1,3}\s/;

/**
 * Splits a summary at the server's fixed headings (`### Both found: @a and @b`, `### Only @a`). A part runs until the
 * next heading of level 1-3. Null when the summary has none of them: it shows exactly as before.
 */
export function bothFoundParts(md: string): SummaryPart[] | null {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  if (!lines.some((l) => BOTH.test(l) || ONLY.test(l))) return null;
  const parts: SummaryPart[] = [];
  let cur: SummaryPart = { kind: "md", text: "" };
  const flush = () => {
    const text = cur.text.replace(/^\n+|\s+$/g, "");
    if (text || cur.kind !== "md") parts.push({ ...cur, text } as SummaryPart);
  };
  // A fenced block never starts a part (a heading inside ``` is code).
  let fenced = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const b = !fenced && line.match(BOTH);
    const o = !fenced && !b && line.match(ONLY);
    if (b || o || (!fenced && HEADING.test(line) && cur.kind !== "md")) {
      flush();
      cur = b ? { kind: "both", who: [b[1].toLowerCase(), b[2].toLowerCase()], text: "" }
        : o ? { kind: "only", who: [o[1].toLowerCase()], text: "" }
        : { kind: "md", text: `${line}\n` };
      continue;
    }
    cur.text += `${line}\n`;
  }
  flush();
  return parts.some((p) => p.kind !== "md") ? parts : null;
}

/** An empty part ("None.", "-", nothing): shown as one muted "None". */
export const isNone = (text: string): boolean => /^(none\.?|-|—|nothing\.?)?$/i.test(text.trim());

/** The chip on a part: "Both found", "Only @reviewer-codex". */
export const partLabel = (p: Exclude<SummaryPart, { kind: "md" }>): string => (p.kind === "both" ? "Both found" : `Only @${p.who[0]}`);

/** The AI a handle's twin suffix names ("reviewer-codex" -> codex), for a face where the huddle isn't loaded. */
export function aiFromTwinHandle(handle: string): ProviderId | null {
  const m = handle.match(/-([a-z]+)(?:-\d+)?$/);
  return m && isProviderId(m[1]) ? m[1] : null;
}
