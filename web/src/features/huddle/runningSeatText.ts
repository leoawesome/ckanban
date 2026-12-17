// What each seat of a running huddle shows: the AI it runs on now against its saved one, one status line, whether it
// needs a look (fallen back, waiting or paused, new from the gallery, waiting on you), the bylines that name an AI and
// the AI notes in the chat. Plain helpers, no React, so tests can import them. The rules behind `ai` are the server's
// (contracts/api.md "Huddles: a helper's AI"); this file only words them.
import type { ProviderInfo } from "../../lib/api/types/providers";
import { AI_NAMES, isProviderId, type ProviderId } from "../../lib/models";
import { aiModelLabel, defaultAiModel } from "../../lib/aiModels";

// The fields used here, as the API's HuddleParticipant and SeatAi (lib/api/types/huddle.ts) have them. Kept structural so
// the root type check of this file's test doesn't pull in the browser-only API client.
export interface SeatChoice { provider: ProviderId; model: string | null; effort: string | null; account?: string | null }
/** A Claude account as GET /api/claude-signin/accounts names it ("default" is "A"). */
export interface AccountLike { id: string; name: string }
export interface SeatAiLike {
  saved: SeatChoice & { picked: boolean; from: "teammate" | "gallery" };
  now: SeatChoice;
  state: "saved" | "fallback" | "waiting" | "paused";
  until: string | null;
  reason: string | null;
  line: string | null;
  onPlan: boolean;
  newFromGallery: boolean;
  /** Paused only because the whole meeting waits for everyone to have credit. */
  meeting?: boolean;
}
export interface SeatPerson {
  handle: string; kind: string; status: string; mode: string; preset?: string | null;
  statusReason?: string | null; lastActivity?: string | null; error?: string | null;
  ai?: SeatAiLike | null; provider?: ProviderId | null;
  /** The Claude account its current or last run used. */
  account?: string | null;
}
type P = SeatPerson;
type HuddleMessage = { seq: number; from: string; kind: string; text: string; provider?: string; model?: string | null };

export const aiName = (id: string | null | undefined): string => (id && isProviderId(id) ? AI_NAMES[id] : id || "Claude");

/** The AI a seat runs on now: its `ai.now`, else its conversation's AI; null when unknown (@main, an invited ticket). */
export const seatAi = (p: Pick<P, "ai" | "provider">): ProviderId | null => p.ai?.now.provider ?? p.provider ?? null;

/** A model's name ("Opus", "GPT-6.3 Astra"); null model: the AI's default as /api/providers lists it, else null. */
export function modelLabel(provider: ProviderId, model: string | null, providers: ProviderInfo[] | null): string | null {
  const info = providers?.find((x) => x.id === provider) ?? null;
  const id = model ?? (provider === "claude" ? null : defaultAiModel(info));
  return id ? aiModelLabel(provider, id, info) : null;
}

/** Account words show only with two or more Claude accounts: "account B" ("default" is A). */
export function accountWord(id: string | null | undefined, accounts: AccountLike[] | null | undefined): string | null {
  if (!id || !accounts || accounts.length < 2) return null;
  return `account ${accounts.find((a) => a.id === id)?.name ?? id}`;
}

/** "Codex · GPT-6.3 Astra · high", "Claude · account B · Opus · high" (`short`: without the effort; the account only
 *  on Claude and with two or more accounts). */
export function choiceText(v: SeatChoice, providers: ProviderInfo[] | null, short = false, accounts?: AccountLike[] | null): string {
  const account = v.provider === "claude" ? accountWord(v.account, accounts) : null;
  return [aiName(v.provider), account, modelLabel(v.provider, v.model, providers), short ? null : v.effort].filter(Boolean).join(" · ");
}

/** What a seat runs on now with the account it really used: its run's (`account`), else before its first run the
 *  teammate's pick. A seat moved to another account shows the one it moved to. */
export function nowChoice(p: Pick<P, "ai" | "account">): SeatChoice | null {
  const ai = p.ai;
  if (!ai) return null;
  const account = ai.now.provider !== "claude" ? null : ai.now.account ?? p.account ?? (ai.state === "saved" ? ai.saved.account ?? null : null);
  return { ...ai.now, account };
}

/** A fallback inside Claude: moved to another Claude account (same AI), not to another AI. */
export const accountMoved = (ai: SeatAiLike | null | undefined): boolean =>
  !!ai && ai.state === "fallback" && ai.saved.provider === "claude" && ai.now.provider === "claude";

/** Waiting for the teammate's picked Claude account to come back (the server's reason names the account). */
export const accountWait = (ai: SeatAiLike | null | undefined): boolean =>
  !!ai && ai.state === "waiting" && ai.saved.provider === "claude" && !!ai.saved.account && /\baccount\b/i.test(ai.reason ?? "");

/** The seat's line under its face: "Claude · account B · Opus" (@main: "Claude · account A"); null when unknown. */
export function seatChoiceText(p: Pick<P, "ai" | "account" | "provider">, providers: ProviderInfo[] | null, accounts?: AccountLike[] | null, short = true): string | null {
  const now = nowChoice(p);
  if (now) return choiceText(now, providers, short, accounts);
  // @main has no AI of its own in the list; an account there means the host ticket's last run was on Claude.
  const ai = seatAi(p) ?? (p.account ? "claude" : null);
  if (!ai) return null;
  const account = ai === "claude" ? accountWord(p.account, accounts) : null;
  return [aiName(ai), account].filter(Boolean).join(" · ");
}

/** Why a seat needs a look; null when nothing does. */
export type SeatFlag = "fallback" | "waiting" | "paused" | "new" | "you";

export interface SeatView {
  handle: string;
  flag: SeatFlag | null;
  /** One status line under the seat ("waiting on you", "asleep till called"), and its colour. */
  status: string;
  tone: "ok" | "warn" | "q" | "muted" | "err" | "";
  /** The phone strip's shorter word ("till 14:20", "on Claude"). */
  short: string;
  /** A corner tag on the face: "new", "limit". */
  tag: { kind: "new" | "warn"; label: string } | null;
}

/** HH:MM in the browser's time (the server writes the same clock into its notes). */
export const hhmm = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

/** The seat's state in one line. `waitingOnYou`: it tagged @you since the user last looked. */
export function seatView(p: P, o: { closed: boolean; waitingOnYou: boolean; clock?: (iso: string) => string; accounts?: AccountLike[] | null }): SeatView {
  const clock = o.clock ?? hhmm;
  const ai = p.ai ?? null;
  const base = { handle: p.handle, tag: null } as const;
  if (o.closed) return { ...base, flag: null, status: p.status === "done" ? "done" : "left", tone: "muted", short: "left" };
  if (ai?.meeting) {
    const at = ai.until ? `starts ${clock(ai.until)}` : "not started yet";
    return { ...base, flag: null, status: at, tone: "muted", short: at };
  }
  if (ai && (ai.state === "waiting" || ai.state === "paused")) {
    const till = ai.until ? clock(ai.until) : null;
    const waitsFor = (accountWait(ai) && accountWord(ai.saved.account, o.accounts)) || aiName(ai.saved.provider);
    const status = ai.state === "waiting" ? (till ? `waits for ${waitsFor} till ${till}` : `waits for ${waitsFor}`) : till ? `waits till ${till}` : "paused";
    return { ...base, flag: ai.state, status, tone: "warn", short: till ? `till ${till}` : "paused", tag: { kind: "warn", label: "limit" } };
  }
  const fallback = ai?.state === "fallback";
  const flag: SeatFlag | null = fallback ? "fallback" : o.waitingOnYou ? "you" : ai?.newFromGallery ? "new" : null;
  const tag = fallback ? { kind: "warn" as const, label: "limit" } : ai?.newFromGallery ? { kind: "new" as const, label: "new" } : null;
  // The strip's word is short: a move to another Claude account says only its name ("on A"); the sheet says the rest.
  const movedTo = accountMoved(ai) ? accountWord(nowChoice(p)?.account, o.accounts)?.replace(/^account /, "") : null;
  const fbShort = fallback ? `on ${movedTo || aiName(ai!.now.provider)}` : null;
  if (o.waitingOnYou) return { handle: p.handle, flag, status: "waiting on you", tone: "q", short: "for you", tag };
  switch (p.status) {
    case "working": {
      const what = clip(p.lastActivity) ?? "thinking…";
      return { handle: p.handle, flag, status: what, tone: "", short: fbShort ?? (p.lastActivity ? "working" : "thinking"), tag };
    }
    case "blocked": return { handle: p.handle, flag, status: clip(p.statusReason) ?? "waiting", tone: "q", short: fbShort ?? "waiting", tag };
    case "done": return { handle: p.handle, flag, status: "done", tone: "ok", short: fbShort ?? "done", tag };
    case "failed": return { handle: p.handle, flag, status: "failed", tone: "err", short: "failed", tag };
    case "stopped": return { handle: p.handle, flag, status: clip(p.statusReason) ?? "stopped", tone: "muted", short: "stopped", tag };
    default: {
      const watching = p.mode === "monitor";
      return { handle: p.handle, flag, status: watching ? "watching" : "asleep till called", tone: "muted", short: fbShort ?? (watching ? "watching" : "asleep"), tag };
    }
  }
}

/** The first line of a status, cut to a seat's width (the full text is in the title). */
function clip(s: string | null | undefined, max = 36): string | null {
  const line = s?.split("\n")[0].trim();
  if (!line) return null;
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** Seats that need a look first (in that order: waiting on you, paused, waiting, fallen back, new), then the rest. */
export function lookFirst<T extends { flag: SeatFlag | null }>(seats: T[]): T[] {
  const rank: Record<SeatFlag, number> = { you: 0, paused: 1, waiting: 2, fallback: 3, new: 4 };
  return seats.map((s, i) => ({ s, i })).sort((a, b) => (a.s.flag ? rank[a.s.flag] : 9) - (b.s.flag ? rank[b.s.flag] : 9) || a.i - b.i).map((x) => x.s);
}

/** The face sheet's words: the Saved and Now rows (one "Runs on" row when they match) and why. */
export function sheetText(p: P, providers: ProviderInfo[] | null, clock: (iso: string) => string = hhmm, accounts?: AccountLike[] | null): {
  rows: [string, string][]; why: string | null; tone: "warn" | "info" | null; plan: string | null;
} {
  const ai = p.ai;
  if (!ai) {
    const now = seatChoiceText(p, providers, accounts);
    return { rows: now ? [["Runs on", now]] : [], why: null, tone: null, plan: null };
  }
  const saved = choiceText(ai.saved, providers, false, accounts);
  const now = choiceText(nowChoice(p) ?? ai.now, providers, false, accounts);
  const savedAi = aiName(ai.saved.provider);
  const who = `@${p.handle}`;
  const plan = ai.onPlan ? `On your ${aiName(ai.now.provider)} plan: it adds nothing to the huddle's budget.` : null;
  const till = ai.until ? clock(ai.until) : null;
  const reason = ai.reason ?? `${savedAi} can't run now`;
  const savedAcct = accountWord(ai.saved.account, accounts);
  const nowAcct = accountWord(nowChoice(p)?.account, accounts);
  if (accountMoved(ai) && savedAcct && nowAcct) {
    return { rows: [["Saved", saved], ["Now", now]], tone: "warn", plan,
      why: `${ai.reason ?? `Claude's ${savedAcct} can't run now`}, so ${who} is on ${nowAcct} for the rest of this huddle. Its next huddle starts on ${savedAcct} again.` };
  }
  if (accountWait(ai) && savedAcct) {
    return { rows: [["Saved", saved], ["Waits", till ? `till ${till}` : "until it can run"]], tone: "warn", plan: null,
      why: `${reason}. You picked ${savedAcct} for ${who}, so it waits${till ? ` till ${till}` : ""}. If nothing else is going on meanwhile, it carries on with another account.` };
  }
  if (ai.meeting) return { rows: [["Runs on", saved]], why: ai.line, tone: "info", plan: null };
  if (ai.state === "fallback") {
    return { rows: [["Saved", saved], ["Now", now]], tone: "warn", plan,
      why: `${reason}, so ${who} is on ${aiName(ai.now.provider)} for the rest of this huddle. Its next huddle starts on ${savedAi} again.` };
  }
  if (ai.state === "waiting") {
    return { rows: [["Saved", saved], ["Waits", till ? `till ${till}` : "until it can run"]], tone: "warn", plan: null,
      why: `${reason}. You picked ${savedAi} for ${who}, so it waits${till ? ` till ${till}` : ""}. If nothing else is going on meanwhile, it carries on with another AI.` };
  }
  if (ai.state === "paused") {
    return { rows: [["Saved", saved], ["Waits", till ? `till ${till}` : "until an AI can run"]], tone: "warn", plan: null,
      why: `${reason}, and no other AI can run, so ${who} waits${till ? ` till ${till}` : ""} and then picks up by itself. Messages to it wait for it.` };
  }
  const from = ai.saved.from === "gallery" ? "the gallery's pick" : ai.saved.picked ? "picked by you" : "its teammate's default";
  // A teammate on "any account" runs on whichever: the account it got isn't a change from what was saved.
  const anyAccount = !ai.saved.account && choiceText(ai.saved, providers) === choiceText({ ...ai.now, account: null }, providers);
  const rows: [string, string][] = saved === now || anyAccount ? [["Runs on", now], ["Chosen", from]] : [["Saved", saved], ["Now", now]];
  if (ai.newFromGallery) {
    return { rows, tone: "info", plan, why: `Added from the gallery for this huddle, on ${aiName(ai.now.provider)}. It's on your team now (this board).` };
  }
  return { rows, why: null, tone: null, plan };
}

/** "5 on Claude · 3 on Codex": helpers per AI they run on now, Claude first; null when every one is on Claude. */
export function aiSplit(ps: P[]): { claude: number; others: [ProviderId, number][] } | null {
  const n = new Map<ProviderId, number>();
  for (const p of ps) {
    if (p.kind === "human") continue;
    const ai = seatAi(p) ?? "claude";
    n.set(ai, (n.get(ai) ?? 0) + 1);
  }
  const others = [...n].filter(([k]) => k !== "claude");
  return others.length ? { claude: n.get("claude") ?? 0, others } : null;
}

/**
 * Bylines that name an AI: a message from a seat written while it ran on another AI than its saved one ("on Claude
 * Opus"). Each helper message carries the AI and model its run was on (`provider`, `model`, saved by the server), so
 * this holds on any page of the feed; messages without them (older ones, @main's, yours) get no byline.
 */
export function aiBylines(messages: Pick<HuddleMessage, "seq" | "from" | "kind" | "provider" | "model">[], ps: P[], providers: ProviderInfo[] | null): Map<number, string> {
  const out = new Map<number, string>();
  const saved = new Map(ps.map((p) => [p.handle, p.ai?.saved.provider ?? null]));
  for (const m of messages) {
    if (m.kind === "system" || !m.provider || !isProviderId(m.provider)) continue;
    const own = saved.get(m.from);
    if (!own || own === m.provider) continue;
    out.set(m.seq, `on ${choiceText({ provider: m.provider, model: m.model ?? null, effort: null }, providers, true).replace(" · ", " ")}`);
  }
  return out;
}

/**
 * A system line about a seat's AI: limit and pause notes (warn), "can run again" (ok), the gallery line (info), with
 * the handles it is about (their faces sit at its start). null: an ordinary system line.
 */
export function aiNote(text: string, handles: string[]): { tone: "warn" | "ok" | "info"; who: string[] } | null {
  const known = new Set(handles);
  const tagged = [...text.matchAll(/@([a-z0-9][a-z0-9_-]*)/gi)].map((m) => m[1].toLowerCase()).filter((h) => known.has(h) && h !== "you" && h !== "all");
  const uniq = [...new Set(tagged)];
  if (/from the gallery/i.test(text) && /^Added /.test(text)) return { tone: "info", who: uniq.filter((h) => h !== "main") };
  if (/can run again/i.test(text)) return { tone: "ok", who: uniq.slice(0, 1) };
  if (/hit its usage limit|for the rest of this huddle|Waiting for it until|no other AI can run|is paused|It reads this at|no longer lists the model|reached the \$/i.test(text)) return { tone: "warn", who: uniq.slice(0, 1) };
  return null;
}
